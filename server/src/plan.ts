import type { Entry } from './filebrowser.js';

// Peak levels written next to each track file.
export const LEVELS = [
    // ~43 points/s at 44.1 kHz; ~0.6 MB for a 2 h track
    { suffix: '.peaks.dat', samplesPerPixel: 1024 },
    // whole-session overview; ~40 KB for a 2 h track
    { suffix: '.peaks-overview.dat', samplesPerPixel: 16384 },
] as const;

export type Level = typeof LEVELS[number];

// The L-12 names project folders YYMMDD_HHMMSS; anything else (older/, nagrania/, ...) is skipped.
const REHEARSAL_FOLDER = /^\d{6}_\d{6}$/;
const TRACK_FILE = /^TRACK\d+(?:_\d+)?\.(m4a|wav|mp3|flac|ogg|aac)$/i;

export function isRehearsalFolder(name: string): boolean {
    return REHEARSAL_FOLDER.test(name);
}

export function peakFileName(track: string, level: Level): string {
    return track.replace(/\.[^.]+$/, '') + level.suffix;
}

export type TrackJob = {
    track: string,
    size: number,
    missing: Level[],
};

export type FolderPlan =
    | { kind: 'unsettled', newestModified: string } // files still changing (upload in progress?)
    | { kind: 'done' }
    | { kind: 'work', jobs: TrackJob[] };

// Decides what to compute for one folder. A folder is only processed once
// nothing in it has changed for `settleMs`, so half-uploaded sessions are left alone.
export function planFolder(entries: Entry[], now: Date, settleMs: number): FolderPlan {
    const files = entries.filter(e => !e.isDir);
    const newest = files.reduce((acc, f) => Math.max(acc, Date.parse(f.modified) || 0), 0);
    if (newest > now.getTime() - settleMs)
        return { kind: 'unsettled', newestModified: new Date(newest).toISOString() };

    const names = new Set(files.map(f => f.name));
    const jobs: TrackJob[] = [];
    for (const f of files) {
        if (!TRACK_FILE.test(f.name) || f.size === 0)
            continue;
        const missing = LEVELS.filter(l => !names.has(peakFileName(f.name, l)));
        if (missing.length > 0)
            jobs.push({ track: f.name, size: f.size, missing });
    }
    jobs.sort((a, b) => a.track.localeCompare(b.track));
    return jobs.length > 0 ? { kind: 'work', jobs } : { kind: 'done' };
}

// Newest sessions first, so a fresh upload doesn't wait behind the backfill.
export function rehearsalFoldersNewestFirst(root: Entry[]): string[] {
    return root.filter(e => e.isDir && isRehearsalFolder(e.name)).map(e => e.name).sort().reverse();
}
