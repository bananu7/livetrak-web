// The metadata fields of POST /api/songs and PATCH /api/songs/:id: absent =
// leave as it is, null = clear. The cover isn't among them: it only changes
// through /api/songs/:id/cover.

import { normalizeSpotifyUrl, normalizeYoutubeUrl } from '../metadata/links.js';
import type { Fields } from './input.js';

export const SONG_METADATA_FIELDS = [
    'artist', 'release', 'year', 'mbRecordingId', 'mbReleaseId', 'spotifyUrl', 'youtubeUrl', 'originalBpm',
];

// the range the original BPM is kept in (the same as the column's check)
export const ORIGINAL_BPM_MIN = 20, ORIGINAL_BPM_MAX = 400;

export type SongMetadataValues = {
    artist?: string | null,
    release?: string | null,
    year?: number | null,
    mbRecordingId?: string | null,
    mbReleaseId?: string | null,
    spotifyUrl?: string | null,
    youtubeUrl?: string | null,
    originalBpm?: number | null,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only the fields the body has; problems are recorded on `f`.
export function songMetadataFields(f: Fields): SongMetadataValues {
    const out: SongMetadataValues = {};

    for (const key of ['artist', 'release'] as const) {
        const v = f.nullableString(key, 300);
        if (v !== undefined)
            out[key] = v;
    }

    if (f.has('year')) {
        const v = f.raw('year');
        if (v === null)
            out.year = null;
        else if (typeof v === 'number' && Number.isInteger(v) && v >= 1000 && v <= 2100)
            out.year = v;
        else
            f.errors.push('year: expected a year, 1000..2100, or null');
    }

    if (f.has('originalBpm')) {
        const v = f.raw('originalBpm');
        if (v === null)
            out.originalBpm = null;
        else if (typeof v === 'number' && v >= ORIGINAL_BPM_MIN && v <= ORIGINAL_BPM_MAX)
            out.originalBpm = Math.round(v * 100) / 100;
        else
            f.errors.push(`originalBpm: expected a tempo in BPM, ${ORIGINAL_BPM_MIN}..${ORIGINAL_BPM_MAX}, or null`);
    }

    for (const key of ['mbRecordingId', 'mbReleaseId'] as const) {
        if (!f.has(key))
            continue;
        const v = f.raw(key);
        if (v === null)
            out[key] = null;
        else if (typeof v === 'string' && UUID.test(v))
            out[key] = v.toLowerCase();
        else
            f.errors.push(`${key}: expected a MusicBrainz id (UUID) or null`);
    }

    const links = [
        ['spotifyUrl', normalizeSpotifyUrl, 'a Spotify track or album link (https://open.spotify.com/track/…)'],
        ['youtubeUrl', normalizeYoutubeUrl, 'a YouTube video link (https://www.youtube.com/watch?v=…)'],
    ] as const;
    for (const [key, normalize, what] of links) {
        if (!f.has(key))
            continue;
        const v = f.raw(key);
        const url = typeof v === 'string' && v.length <= 500 ? normalize(v) : null;
        if (v === null || (typeof v === 'string' && v.trim() === ''))
            out[key] = null;
        else if (url !== null)
            out[key] = url;
        else
            f.errors.push(`${key}: expected ${what}, or null`);
    }

    return out;
}
