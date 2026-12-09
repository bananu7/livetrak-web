// Track file naming and track list rules, copied from the player
// (src/tracks/trackList.ts) so both sides agree on them. Keep in sync by hand:
// the backend is a separate package and doesn't import from the player.

export type TrackMeta = { url: string, name: string };

// The L-12 names its project folders YYMMDD_HHMMSS.
const REHEARSAL_FOLDER = /^\d{6}_\d{6}$/;

// TRACK01.m4a, TRACK09_10.m4a (stereo pair), ... in any audio container.
// Peak files (TRACK01.peaks.dat) don't match.
const TRACK_FILE = /^TRACK(\d+)(?:_(\d+))?\.(m4a|wav|mp3|flac|ogg|aac)$/i;

export function isRehearsalFolder(name: string): boolean {
    return REHEARSAL_FOLDER.test(name);
}

// Track files in a folder, in channel order.
export function trackFiles(files: string[]): string[] {
    return files
        .filter(f => TRACK_FILE.test(f))
        .sort((a, b) => trackNumber(a) - trackNumber(b) || a.localeCompare(b));
}

function trackNumber(file: string): number {
    const m = TRACK_FILE.exec(file);
    return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
}

// First recorder channel of a track file (9 for TRACK09_10.m4a), or null.
// Not in the player; same regex.
export function trackChannel(file: string): number | null {
    const m = TRACK_FILE.exec(file);
    return m ? parseInt(m[1], 10) : null;
}

// The L-12 records its stereo channels (9/10, 11/12) as one stereo file, TRACK09_10 etc.
export function isStereoTrackFile(file: string): boolean {
    const m = TRACK_FILE.exec(file);
    return !!m && m[2] !== undefined;
}

// "TRACK01.m4a" -> "1", "TRACK09_10.m4a" -> "9/10"; anything else -> base name.
export function defaultTrackName(file: string): string {
    const m = TRACK_FILE.exec(file);
    if (!m)
        return file.replace(/\.[^.]+$/, '');
    const first = parseInt(m[1], 10);
    return m[2] ? `${first}/${parseInt(m[2], 10)}` : `${first}`;
}

// The player's proposeTrackList without the editor flags: with a template, its
// order and names are kept for files that exist here; template entries whose
// file is missing are dropped, and files the template doesn't mention are
// appended (in channel order) with generated names.
export function proposeTrackList(files: string[], template: TrackMeta[] | null): TrackMeta[] {
    const present = trackFiles(files);
    const presentSet = new Set(present);

    const rows: TrackMeta[] = [];
    const used = new Set<string>();

    for (const t of template ?? []) {
        if (!presentSet.has(t.url) || used.has(t.url))
            continue;
        used.add(t.url);
        rows.push({ url: t.url, name: t.name });
    }

    for (const f of present) {
        if (used.has(f))
            continue;
        rows.push({ url: f, name: defaultTrackName(f) });
    }

    return rows;
}

// Validates parsed tracks.json content; returns null if it isn't a track list.
export function parseTrackList(data: unknown): TrackMeta[] | null {
    if (!Array.isArray(data))
        return null;
    const list: TrackMeta[] = [];
    for (const item of data) {
        if (typeof item !== 'object' || item === null)
            return null;
        const { url, name } = item as Record<string, unknown>;
        if (typeof url !== 'string' || typeof name !== 'string')
            return null;
        list.push({ url, name });
    }
    return list;
}
