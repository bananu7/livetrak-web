// Song suggestions in words: what the analysis makes of a region nobody has
// labelled (SessionRegion.suggestion). "Sounds like X" means the audio is
// harmonically that song, not that it is a take of it: the band talking a part
// through, one guitar trying the riff or a jam on its chords score the same.
// So a suggestion is never shown as a fact, and what else is known about the
// region (the drums, how many instruments play) is put in words next to it.

import type {
    GroupTake, NameGroupInput, NameGroupResult, RegionSuggestion, SessionRegion, Song, SuggestionEvidence,
} from '../../backend/src/api/types';
import { findSong } from '../regions/regions';
import { formatClock, formatDay, sessionName } from '../songs/songs';

// Below this share of the region with drums, it is "mostly no drums".
export const DRUMS_MOSTLY = 0.5;
// Below this, "no drums".
export const DRUMS_ANY = 0.05;

export type EvidenceWords = {
    // reasons to doubt that this is a take, shown first and loud: "mostly no drums", "one instrument"
    warnings: string[],
    // the measurements behind them: "drums in 63% of it", "4 of 6 instruments playing"
    details: string[],
};

export function evidenceWords(e: SuggestionEvidence): EvidenceWords {
    const warnings: string[] = [];
    const details: string[] = [];
    if (e.drumsShare !== null) {
        const percent = Math.round(Math.min(1, Math.max(0, e.drumsShare)) * 100);
        if (e.drumsShare < DRUMS_ANY)
            warnings.push('no drums');
        else if (e.drumsShare < DRUMS_MOSTLY)
            warnings.push('mostly no drums');
        details.push(`drums in ${percent}% of it`);
    }
    if (e.pitchedActive !== null && e.pitchedTotal !== null && e.pitchedTotal > 0) {
        if (e.pitchedActive <= 0)
            warnings.push('no instrument playing');
        else if (e.pitchedActive === 1 && e.pitchedTotal > 1)
            warnings.push('one instrument');
        else if (e.pitchedActive * 2 < e.pitchedTotal)
            warnings.push('few instruments');
        details.push(`${e.pitchedActive} of ${e.pitchedTotal} ${e.pitchedTotal === 1 ? 'instrument' : 'instruments'} playing`);
    }
    return { warnings, details };
}

// "Playing: Guitar, Bass. Quiet: Vocal." for the evidence's tooltip; null without tracks
export function tracksHint(e: SuggestionEvidence): string | null {
    const names = (active: boolean) => e.tracks.filter(t => t.active === active).map(t => t.name ?? t.file);
    const parts = [
        names(true).length > 0 ? `Playing: ${names(true).join(', ')}.` : null,
        names(false).length > 0 ? `Quiet: ${names(false).join(', ')}.` : null,
    ].filter((p): p is string => p !== null);
    return parts.length > 0 ? parts.join(' ') : null;
}

// The score as measured, for a tooltip. Not a percentage: it runs 0.93..1 in practice.
export function scoreHint(s: Pick<RegionSuggestion, 'confidence' | 'minConfidence'>): string | null {
    return s.confidence === null ? null
        : `Similarity ${s.confidence.toFixed(3)}; a song is suggested from ${s.minConfidence.toFixed(3)} up.`;
}

export const STALE_HINT = 'The edges of this region were moved since the suggestion was made. A new one is on its way.';

// The suggestion to show for a region: one that says something. Null for a
// region with a confirmed song, one the analysis hasn't looked at, and "no match".
export function shownSuggestion(r: SessionRegion): RegionSuggestion | null {
    const s = r.suggestion;
    if (!s || r.confirmedAt !== null && r.songId !== null)
        return null;
    if (s.state === 'known')
        return s.songId !== null && s.songTitle !== null ? s : null;
    return s.state === 'repeats-unnamed' && s.groupId !== null && s.groupTakes.length > 0 ? s : null;
}

// "Repeats in 2 other takes, not named yet"
export function repeatsSentence(others: number): string {
    return `Repeats in ${others} other ${others === 1 ? 'take' : 'takes'}, not named yet`;
}

// A region's line in the session's song list: its label, or what it sounds like.
export function listTitle(r: SessionRegion): string {
    const s = shownSuggestion(r);
    if (r.songTitle !== null)
        return r.songTitle;
    return s?.state === 'known' ? `Sounds like ${s.songTitle}` : 'Unlabelled';
}

// The small mark in the song list: "?" for a region that sounds like a known
// song, "×3" for one of three unnamed takes that sound alike.
export function suggestionMarker(r: SessionRegion): { kind: 'known' | 'repeats', label: string, hint: string } | null {
    const s = shownSuggestion(r);
    if (!s)
        return null;
    if (s.state === 'known')
        return { kind: 'known', label: '?', hint: `Suggested: sounds like ${s.songTitle}. Not confirmed.` };
    return { kind: 'repeats', label: `×${s.groupTakes.length + 1}`, hint: `${repeatsSentence(s.groupTakes.length)}.` };
}

// The songs for the title field's list: the suggested one and its runners-up
// first (best first), then the rest in the order given.
export function pickerSongs<S extends Pick<Song, 'id'>>(songs: S[], s: RegionSuggestion | null): S[] {
    if (!s)
        return songs;
    const first = [s.songId, ...s.runnersUp.map(r => r.songId)]
        .flatMap(id => songs.filter(song => song.id === id));
    return [...first, ...songs.filter(song => !first.includes(song))];
}

// The one track to preview a region with: the loudest of the pitched tracks
// that play in it (or of all of them, if none does). Null without tracks.
export function previewTrack(e: SuggestionEvidence): { file: string, name: string | null } | null {
    const level = (t: { levelDb: number | null }) => t.levelDb ?? -Infinity;
    const loudest = (tracks: SuggestionEvidence['tracks']) =>
        tracks.reduce<SuggestionEvidence['tracks'][number] | null>((best, t) => !best || level(t) > level(best) ? t : best, null);
    const pick = loudest(e.tracks.filter(t => t.active)) ?? loudest(e.tracks);
    return pick && { file: pick.file, name: pick.name };
}

// "2026-01-02", or the session's name when it has no date
export function takeDay(t: Pick<GroupTake, 'recordedAt' | 'sessionTitle' | 'sessionFolder'>): string {
    return formatDay(t.recordedAt) ?? sessionName(t);
}

// "2026-01-02 at 0:50", for a link to a take
export function takeLinkText(t: Pick<GroupTake, 'recordedAt' | 'sessionTitle' | 'sessionFolder' | 'startSeconds'>): string {
    return `${takeDay(t)} at ${formatClock(t.startSeconds)}`;
}

// What "Name N takes" sends: the song of that title if the page knows one,
// else a new title; `regionIds` only when some of the group's takes are left
// out. Null when there is nothing to send (no title, or no take ticked).
export function nameGroupInput(
    title: string, songs: Pick<Song, 'id' | 'title'>[], ticked: number[], all: number[],
): NameGroupInput | null {
    const wanted = title.trim();
    const regionIds = all.filter(id => ticked.includes(id));
    if (wanted === '' || regionIds.length === 0)
        return null;
    const song = findSong(songs, wanted);
    return {
        ...(song ? { songId: song.id } : { title: wanted }),
        ...(regionIds.length < all.length ? { regionIds } : {}),
    };
}

// "Name 3 takes", "Add 3 takes to the song"
export function nameGroupButton(title: string, songs: Pick<Song, 'title'>[], ticked: number): string {
    const takes = `${ticked} ${ticked === 1 ? 'take' : 'takes'}`;
    return title.trim() !== '' && findSong(songs, title) ? `Label ${takes}` : `Name ${takes}`;
}

// A session's regions after a group was named: the ones it labelled carry the
// song, confirmed just now by `userId`, and no suggestion. Their take type
// isn't known here (the server works it out); the next read brings it.
export function withNamed(regions: SessionRegion[], named: NameGroupResult, userId: string, now: string): SessionRegion[] {
    return regions.map(r => !named.regionIds.includes(r.id) ? r : {
        ...r, songId: named.song.id, songTitle: named.song.title, confirmedBy: userId, confirmedAt: now, suggestion: null,
    });
}

// "Looks right" was refused (409: the suggestion is another song by now; 404:
// the region is gone or has a confirmed song). `fresh` is the region as the
// server has it now, undefined if it is gone. Done means it carries that song,
// confirmed: an earlier click that timed out here did get through, or someone
// else accepted it. Otherwise a short line on what changed.
export function acceptOutcome(fresh: SessionRegion | undefined, songId: number): { done: true } | { done: false, message: string } {
    if (!fresh)
        return { done: false, message: 'This region is gone: it was marked not a song, or deleted, meanwhile.' };
    if (fresh.confirmedAt !== null && fresh.songId !== null) {
        return fresh.songId === songId ? { done: true }
            : { done: false, message: `Someone labelled this "${fresh.songTitle}" meanwhile.` };
    }
    const s = shownSuggestion(fresh);
    if (s?.state === 'known' && s.songId !== songId)
        return { done: false, message: `The suggestion changed to "${s.songTitle}" meanwhile. Have a listen before accepting it.` };
    if (s?.state === 'known')
        return { done: false, message: 'The server refused, but the suggestion is still there. Try again.' };
    return { done: false, message: 'The suggestion was withdrawn meanwhile: the analysis no longer hears that song here.' };
}
