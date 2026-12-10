// MusicBrainz recording search: candidates for an editor to pick a song's
// original recording from. https://musicbrainz.org/doc/MusicBrainz_API/Search

import type { MetadataCandidate } from '../api/types.js';
import { getJson, type Outbound, UpstreamError } from './outbound.js';

const SEARCH_LIMIT = 25;
export const MAX_CANDIDATES = 12;

// Inside a quoted Lucene phrase only the quote and the backslash are special.
function phrase(value: string): string {
    return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

export function searchUrl(title: string, artist: string | null): URL {
    const url = new URL('https://musicbrainz.org/ws/2/recording');
    url.searchParams.set('query', artist
        ? `recording:${phrase(title)} AND artist:${phrase(artist)}`
        : `recording:${phrase(title)}`);
    url.searchParams.set('fmt', 'json');
    url.searchParams.set('limit', String(SEARCH_LIMIT));
    return url;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
const uuid = (v: unknown): string | null => typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null;

function yearOf(date: unknown): number | null {
    const m = typeof date === 'string' ? /^(\d{4})/.exec(date) : null;
    const year = m ? Number(m[1]) : NaN;
    return year >= 1000 && year <= 2100 ? year : null;
}

// "Simon & Garfunkel", "Queen & David Bowie": the credited names with their join phrases
function artistCredit(credit: unknown): string | null {
    if (!Array.isArray(credit))
        return null;
    let out = '';
    for (const c of credit) {
        if (!isObject(c))
            continue;
        const name = text(c.name) ?? (isObject(c.artist) ? text(c.artist.name) : null);
        if (name)
            out += name + (typeof c.joinphrase === 'string' ? c.joinphrase : '');
    }
    return text(out);
}

type Release = { id: string, title: string, date: string, official: boolean, compilation: boolean };

function releaseOf(v: unknown): Release | null {
    if (!isObject(v))
        return null;
    const id = uuid(v.id);
    const title = text(v.title);
    if (!id || !title)
        return null;
    const group = isObject(v['release-group']) ? v['release-group'] : {};
    const secondary = Array.isArray(group['secondary-types']) ? group['secondary-types'] : [];
    return {
        id, title,
        date: typeof v.date === 'string' ? v.date : '',
        official: v.status === 'Official',
        compilation: secondary.includes('Compilation') || secondary.includes('Live'),
    };
}

// The release to show for a recording: official before bootleg, the album or
// single before compilations and live records, then the earliest (undated last).
function bestRelease(releases: unknown): Release | null {
    if (!Array.isArray(releases))
        return null;
    const rank = (r: Release) => (r.official ? 0 : 2) + (r.compilation ? 1 : 0);
    const date = (r: Release) => r.date === '' ? '9999' : r.date;
    return releases.map(releaseOf).filter((r): r is Release => r !== null)
        .sort((a, b) => rank(a) - rank(b) || date(a).localeCompare(date(b)) || a.id.localeCompare(b.id))[0] ?? null;
}

// The candidates in a search response, best first: by MusicBrainz's score,
// then recordings with an official release, then the oldest. Recordings that
// would look the same to the editor (same title, artist, release) are listed once.
export function parseRecordings(json: unknown): MetadataCandidate[] {
    if (!isObject(json) || !Array.isArray(json.recordings))
        throw new UpstreamError('bad-response', 'musicbrainz.org sent an unexpected answer');
    const found: (MetadataCandidate & { official: boolean })[] = [];
    const seen = new Set<string>();
    for (const r of json.recordings) {
        if (!isObject(r))
            continue;
        const recordingId = uuid(r.id);
        const title = text(r.title);
        const artist = artistCredit(r['artist-credit']);
        if (!recordingId || !title || !artist)
            continue;
        const release = bestRelease(r.releases);
        const key = [title, artist, release?.title ?? ''].join('\u0000').toLowerCase();
        if (seen.has(key))
            continue;
        seen.add(key);
        found.push({
            recordingId, title, artist,
            releaseId: release?.id ?? null,
            release: release?.title ?? null,
            year: yearOf(r['first-release-date']) ?? yearOf(release?.date),
            score: typeof r.score === 'number' && Number.isFinite(r.score) ? Math.max(0, Math.min(100, Math.round(r.score))) : 0,
            official: release?.official ?? false,
        });
    }
    return found
        .sort((a, b) => b.score - a.score
            || Number(b.official) - Number(a.official)
            || (a.year ?? 9999) - (b.year ?? 9999))
        .slice(0, MAX_CANDIDATES)
        .map(({ official: _official, ...c }) => c);
}

export async function searchRecordings(out: Outbound, title: string, artist: string | null): Promise<MetadataCandidate[]> {
    const json = await getJson(out, searchUrl(title, artist));
    if (json === null)
        throw new UpstreamError('bad-response', 'musicbrainz.org answered 404');
    return parseRecordings(json);
}
