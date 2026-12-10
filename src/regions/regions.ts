// Song regions of a session: the worker's guesses (source 'auto', unconfirmed
// until an editor touches them) and regions editors made or reviewed.

import type { SessionRegion, Song } from '../../backend/src/api/types';

// Length of a region added at the playhead, before the editor sets its end.
export const NEW_REGION_SECONDS = 180;

export function regionLabel(r: SessionRegion): string {
    return r.songTitle ?? 'Unlabelled';
}

// "128 BPM", or null when the worker hasn't measured one
export function formatBpm(bpm: number | null): string | null {
    return bpm === null || !Number.isFinite(bpm) || bpm <= 0 ? null : `${Math.round(bpm)} BPM`;
}

// a worker's guess nobody has looked at yet
export function isUnreviewed(r: SessionRegion): boolean {
    return r.confirmedAt === null;
}

// The region playing at `time` (start inclusive, end exclusive); the later
// one wins where regions overlap.
export function regionAt(regions: SessionRegion[], time: number): SessionRegion | null {
    let found: SessionRegion | null = null;
    for (const r of regions)
        if (r.startSeconds <= time && time < r.endSeconds && (!found || r.startSeconds >= found.startSeconds))
            found = r;
    return found;
}

// API order: by start, then id
export function sortRegions(regions: SessionRegion[]): SessionRegion[] {
    return [...regions].sort((a, b) => a.startSeconds - b.startSeconds || a.id - b.id);
}

// Replace (or add) one region, keeping API order.
export function upsertRegion(regions: SessionRegion[], region: SessionRegion): SessionRegion[] {
    return sortRegions([...regions.filter(r => r.id !== region.id), region]);
}

// Bounds of a region added at the playhead: NEW_REGION_SECONDS long, cut
// short by the next region or the session end. Null if there's no room, or
// the playhead is inside a region (split that instead).
export function newRegionBounds(
    regions: SessionRegion[], time: number, projectLength: number,
): { startSeconds: number, endSeconds: number } | null {
    if (regionAt(regions, time))
        return null;
    const start = Math.max(0, time);
    let end = Math.min(start + NEW_REGION_SECONDS, projectLength);
    for (const r of regions)
        if (r.startSeconds > start && r.startSeconds < end)
            end = r.startSeconds;
    return end - start >= 1 ? { startSeconds: round(start), endSeconds: round(end) } : null;
}

// Whether `time` splits the region into two parts of at least a second each.
export function canSplit(r: SessionRegion, time: number): boolean {
    return time - r.startSeconds >= 1 && r.endSeconds - time >= 1;
}

// A region starting within this long after another ends can be merged into it;
// further apart, it's not the same song.
export const MERGE_REACH_SECONDS = 120;

// The region right after `r` (starting at or after its end, within
// MERGE_REACH_SECONDS), to merge into it; null if there's none.
export function nextRegion(regions: SessionRegion[], r: SessionRegion): SessionRegion | null {
    let best: SessionRegion | null = null;
    for (const x of regions)
        if (x.id !== r.id && x.startSeconds >= r.endSeconds - 1 && x.startSeconds <= r.endSeconds + MERGE_REACH_SECONDS
            && (!best || x.startSeconds < best.startSeconds))
            best = x;
    return best;
}

// The song with this title (case and surrounding spaces ignored), if any.
export function findSong<S extends Pick<Song, 'title'>>(songs: S[], title: string): S | undefined {
    const key = title.trim().toLocaleLowerCase();
    return songs.find(s => s.title.trim().toLocaleLowerCase() === key);
}

function round(seconds: number): number {
    return Math.round(seconds * 10) / 10;
}
