// Pure parts of the player's layout logic: dragging song edges, the
// timeline's view following the playhead, and the Notes tab's order.

import type { SessionNote, SessionRegion } from '../../backend/src/api/types';
import { TimelineView, clamp, inView, songView } from '../components/timelineMath';
import { regionAt } from '../regions/regions';

// A song can't be dragged shorter than this.
export const MIN_SONG_SECONDS = 10;

export type Edge = 'start' | 'end';
export type Bounds = { startSeconds: number, endSeconds: number };

// How far each edge of `r` may move: up to the neighbouring songs (or the
// session's ends), keeping the song at least MIN_SONG_SECONDS long.
export function edgeLimits(regions: SessionRegion[], r: SessionRegion, projectLength: number): { minStart: number, maxEnd: number } {
    let minStart = 0;
    let maxEnd = Math.max(projectLength, r.endSeconds);
    for (const x of regions) {
        if (x.id === r.id)
            continue;
        if (x.endSeconds <= r.startSeconds)
            minStart = Math.max(minStart, x.endSeconds);
        if (x.startSeconds >= r.endSeconds)
            maxEnd = Math.min(maxEnd, x.startSeconds);
    }
    return { minStart, maxEnd };
}

// The song's bounds with one edge dragged to `time`, kept within the limits
// and rounded to a tenth of a second like the rest of the region edits.
export function dragEdge(bounds: Bounds, edge: Edge, time: number, limits: { minStart: number, maxEnd: number }): Bounds {
    const t = Math.round(time * 10) / 10;
    if (edge === 'start') {
        const hi = Math.max(limits.minStart, bounds.endSeconds - MIN_SONG_SECONDS);
        return { startSeconds: clamp(t, limits.minStart, hi), endSeconds: bounds.endSeconds };
    }
    const lo = Math.min(limits.maxEnd, bounds.startSeconds + MIN_SONG_SECONDS);
    return { startSeconds: bounds.startSeconds, endSeconds: clamp(t, lo, limits.maxEnd) };
}

// While editing, the view leaves more room around the song than the song view
// does, so an edge can be dragged outwards to where the music starts.
export function editView(r: Bounds, projectLength: number): TimelineView {
    const padding = Math.max(20, (r.endSeconds - r.startSeconds) * 0.15);
    return songView(r, projectLength, padding);
}

export type ViewFollow = { kind: 'keep' } | { kind: 'select', regionId: number } | { kind: 'whole' };

// In the song view, a playhead that leaves the song takes the view along: to
// the song it's in now, or out to the whole session between songs.
export function followPlayhead(view: TimelineView | undefined, time: number, regions: SessionRegion[]): ViewFollow {
    if (!view || inView(time, view))
        return { kind: 'keep' };
    const r = regionAt(regions, time);
    return r ? { kind: 'select', regionId: r.id } : { kind: 'whole' };
}

// Where the playhead is, for a message that is about that place
export type PlayheadSpot = { time: number, playing: boolean, regionId: number | null };

// Whether a message about where the playhead was ("the playhead is inside
// Paranoid") is out of date: the playhead is in another song or gap now, or
// it was put somewhere else while stopped. Playing on inside the same song
// keeps it, or it would be gone before anyone read it.
export function playheadLeft(was: PlayheadSpot, now: PlayheadSpot): boolean {
    if (now.regionId !== was.regionId)
        return true;
    return !was.playing && !now.playing && now.time !== was.time;
}

export type NotesItem =
    | { kind: 'note', key: string, time: number | null, note: SessionNote, region: SessionRegion | null }
    | { kind: 'marker', key: string, time: number, index: number };

// The Notes tab: notes on the whole session first, then notes and recorder
// markers in time order. A note on a song sits at the song's start.
export function notesList(notes: SessionNote[], markers: number[], regions: SessionRegion[]): NotesItem[] {
    const items: { at: number, item: NotesItem }[] = [];
    for (const n of notes) {
        const region = n.regionId !== null ? regions.find(r => r.id === n.regionId) ?? null : null;
        const time = n.atSeconds ?? region?.startSeconds ?? null;
        items.push({ at: time ?? -Infinity, item: { kind: 'note', key: `n${n.id}`, time, note: n, region } });
    }
    markers.forEach((m, i) => items.push({ at: m, item: { kind: 'marker', key: `m${i}`, time: m, index: i + 1 } }));
    // stable: at equal times notes keep their order and come before markers
    return items
        .map((x, i) => ({ ...x, i }))
        .sort((a, b) => a.at - b.at || (a.item.kind === b.item.kind ? a.i - b.i : a.item.kind === 'note' ? -1 : 1))
        .map(x => x.item);
}

// What a new note attaches to.
export type NoteTarget = 'time' | 'song' | 'session';

export function noteInput(target: NoteTarget, time: number, playing: SessionRegion | null): { atSeconds: number | null, regionId: number | null } {
    if (target === 'time')
        return { atSeconds: Math.round(time * 10) / 10, regionId: null };
    if (target === 'song' && playing)
        return { atSeconds: null, regionId: playing.id };
    return { atSeconds: null, regionId: null };
}

// "15 Nov" (or "15 Nov 2025" in another year), in the browser's time zone
export function shortDate(iso: string, now: Date = new Date()): string {
    const d = new Date(iso);
    const opts: Intl.DateTimeFormatOptions = d.getFullYear() === now.getFullYear()
        ? { day: 'numeric', month: 'short' }
        : { day: 'numeric', month: 'short', year: 'numeric' };
    return d.toLocaleDateString('en-GB', opts);
}
