// Track list handling: which audio files of a folder become mixer channels,
// in what order, and under what names. Persisted as `tracks.json` in the
// rehearsal folder:
//
//   [ { "url": "TRACK01.m4a", "name": "OHL" }, ... ]
//
// `url` is a file name relative to the folder.

export type TrackMeta = { url: string, name: string };

// A row in the track list editor. Excluded rows are kept so they can be
// re-enabled, but are left out of the saved list.
export type TrackRow = TrackMeta & {
    included: boolean,
    // true if the name came from a template (previous rehearsal / saved list)
    // rather than being generated from the file name
    fromTemplate: boolean,
};

// The L-12 names its project folders YYMMDD_HHMMSS.
const REHEARSAL_FOLDER = /^\d{6}_\d{6}$/;

// TRACK01.m4a, TRACK09_10.m4a (stereo pair), ... in any audio container.
const TRACK_FILE = /^TRACK(\d+)(?:_(\d+))?\.(m4a|wav|mp3|flac|ogg|aac)$/i;

export function isRehearsalFolder(name: string): boolean {
    return REHEARSAL_FOLDER.test(name);
}

// The closest rehearsal folder recorded before `current`, or null.
// Folder names sort chronologically, so this is a string comparison.
export function findPreviousRehearsal(folders: string[], current: string): string | null {
    if (!isRehearsalFolder(current))
        return null;
    const earlier = folders
        .filter(f => isRehearsalFolder(f) && f < current)
        .sort();
    return earlier.length > 0 ? earlier[earlier.length - 1] : null;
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

// Builds editor rows for the files actually present in a folder.
//
// With a template, its order and names are kept for files that exist here;
// template entries whose file is missing are dropped, and files the template
// doesn't mention are appended (in channel order) with generated names.
// Without a template, every track file gets a generated name.
export function proposeTrackList(files: string[], template: TrackMeta[] | null): TrackRow[] {
    const present = trackFiles(files);
    const presentSet = new Set(present);

    const rows: TrackRow[] = [];
    const used = new Set<string>();

    for (const t of template ?? []) {
        if (!presentSet.has(t.url) || used.has(t.url))
            continue;
        used.add(t.url);
        rows.push({ url: t.url, name: t.name, included: true, fromTemplate: true });
    }

    for (const f of present) {
        if (used.has(f))
            continue;
        rows.push({ url: f, name: defaultTrackName(f), included: true, fromTemplate: false });
    }

    return rows;
}

// Rows for re-editing the list currently in use: its entries as they are,
// followed by the folder's other track files, unticked.
export function rowsForEditing(files: string[], current: TrackMeta[]): TrackRow[] {
    const rows: TrackRow[] = current.map(t => ({ ...t, included: true, fromTemplate: true }));
    const listed = new Set(current.map(t => t.url));
    for (const f of trackFiles(files)) {
        if (!listed.has(f))
            rows.push({ url: f, name: defaultTrackName(f), included: false, fromTemplate: false });
    }
    return rows;
}

export function rowsToTrackList(rows: TrackRow[]): TrackMeta[] {
    return rows
        .filter(r => r.included)
        .map(r => ({ url: r.url, name: r.name.trim() || defaultTrackName(r.url) }));
}

// Same layout as the hand-written tracks.json files: one entry per line.
export function toTracksJson(list: TrackMeta[]): string {
    const lines = list.map(t =>
        `    { "url": ${JSON.stringify(t.url)}, "name": ${JSON.stringify(t.name)} }`);
    return `[\n${lines.join(',\n')}\n]\n`;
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
