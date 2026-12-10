// Formatting and ordering for the song list and song pages.

import type { Song, SongDetail, SongNote, SongTake } from '../../backend/src/api/types';

// A–Z, ignoring case and accents; ties by id so the order is stable
export function sortSongs(songs: Song[]): Song[] {
    return [...songs].sort((a, b) =>
        a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || a.id - b.id);
}

export function takeCountLabel(n: number): string {
    return n === 0 ? 'no takes' : n === 1 ? '1 take' : `${n} takes`;
}

// "2026-12-06" in the browser's time zone; null if undated
export function formatDay(recordedAt: string | null): string | null {
    if (!recordedAt)
        return null;
    const d = new Date(recordedAt);
    if (Number.isNaN(d.getTime()))
        return null;
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "4:05", or "1:02:03" past an hour; whole seconds, rounded down
export function formatClock(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function formatRange(startSeconds: number, endSeconds: number): string {
    return `${formatClock(startSeconds)}–${formatClock(endSeconds)}`;
}

export function formatLength(startSeconds: number, endSeconds: number): string {
    return formatClock(Math.round(endSeconds - startSeconds));
}

// How a take's or note's session is named: its title, else the folder
export function sessionName(s: { sessionTitle: string | null, sessionFolder: string }): string {
    return s.sessionTitle ?? s.sessionFolder;
}

// The take each note falls in, by region id; undefined if the take isn't listed
export function takeOf(song: SongDetail, note: SongNote): SongTake | undefined {
    return song.takes.find(t => t.regionId === note.regionId);
}

// Link into the player: the session, with the playhead at `atSeconds` when
// given (the player's #/session/:id?t= links, src/sessionLink.ts in #99).
export function sessionHref(sessionId: number, atSeconds?: number | null): string {
    if (atSeconds === undefined || atSeconds === null || !Number.isFinite(atSeconds) || atSeconds <= 0)
        return `#/session/${sessionId}`;
    return `#/session/${sessionId}?t=${Math.round(atSeconds * 10) / 10}`;
}
