// Picking what to upload from a folder chosen in the browser: the folder name
// and which of its files the backend accepts (backend/src/upload/batches.ts).

import type { UploadBatch } from '../../backend/src/api/types';

// What we need of a browser File (so tests can pass plain objects).
export type PickedFile = { name: string, size: number, webkitRelativePath?: string };

export type Selection<F extends PickedFile = PickedFile> = {
    // YYMMDD_HHMMSS from the picked folder, or null if it doesn't look like one
    folder: string | null,
    // files to send, with the name to declare (extension lowercased)
    files: { file: F, name: string }[],
    // files left out, with the reason
    ignored: { name: string, reason: string }[],
};

export const FOLDER_RE = /^\d{6}_\d{6}$/;
const TRACK_RE = /^(TRACK\d+(?:_\d+)?)\.(m4a|wav|mp3|flac|ogg|aac)$/i;
const OTHER = new Set(['PRJDATA.ZDT', 'tracks.json']);
export const MAX_FILES = 64;
export const MAX_FILE_SIZE = 4 * 1024 ** 3;

// The recorder writes WAV; the band converts to something smaller. When a
// track is there in several formats, send the smallest kind.
const FORMAT_PREFERENCE = ['m4a', 'aac', 'mp3', 'ogg', 'flac', 'wav'];

export function selectFiles<F extends PickedFile>(picked: F[]): Selection<F> {
    const ignored: Selection['ignored'] = [];
    const tracks = new Map<string, { file: F, name: string, ext: string }>();
    const others: { file: F, name: string }[] = [];

    // the top folder of the picked directory (webkitdirectory gives "folder/name")
    const tops = new Set(picked.map(f => (f.webkitRelativePath ?? '').split('/')[0]).filter(Boolean));
    const top = tops.size === 1 ? [...tops][0] : null;

    for (const f of picked) {
        const path = f.webkitRelativePath ?? f.name;
        const depth = path.split('/').length;
        if (depth > 2) {
            ignored.push({ name: path, reason: 'in a subfolder' });
            continue;
        }
        if (f.size === 0) {
            ignored.push({ name: f.name, reason: 'empty' });
            continue;
        }
        if (f.size > MAX_FILE_SIZE) {
            ignored.push({ name: f.name, reason: 'over 4 GiB' });
            continue;
        }
        const m = TRACK_RE.exec(f.name);
        if (m) {
            const base = m[1].toUpperCase();
            const ext = m[2].toLowerCase();
            const existing = tracks.get(base);
            const entry = { file: f, name: `${base}.${ext}`, ext };
            if (!existing) {
                tracks.set(base, entry);
            } else if (FORMAT_PREFERENCE.indexOf(ext) < FORMAT_PREFERENCE.indexOf(existing.ext)) {
                ignored.push({ name: existing.file.name, reason: `${f.name} is sent instead` });
                tracks.set(base, entry);
            } else {
                ignored.push({ name: f.name, reason: `${existing.file.name} is sent instead` });
            }
            continue;
        }
        if (OTHER.has(f.name)) {
            others.push({ file: f, name: f.name });
            continue;
        }
        ignored.push({ name: f.name, reason: 'not a track or project file' });
    }

    const files = [
        ...[...tracks.values()].sort((a, b) => a.name.localeCompare(b.name)).map(({ file, name }) => ({ file, name })),
        ...others,
    ];
    return { folder: top && FOLDER_RE.test(top) ? top : null, files, ignored };
}

export type UploadPlan<F> = { file: F, name: string, size: number, received: number, uploadUrl: string }[];

// Matches a selection to an open batch for the same folder, to resume it.
// Returns null if the files differ (names or sizes), i.e. it's not the same set.
export function matchBatch<F extends PickedFile>(batch: UploadBatch, selection: Selection<F>): UploadPlan<F> | null {
    if (batch.files.length !== selection.files.length)
        return null;
    const byName = new Map(selection.files.map(s => [s.name, s.file]));
    const plan: UploadPlan<F> = [];
    for (const f of batch.files) {
        const file = byName.get(f.name);
        if (!file || file.size !== f.size)
            return null;
        plan.push({ file, name: f.name, size: f.size, received: f.received, uploadUrl: f.uploadUrl });
    }
    return plan;
}
