// Song attachments (sheet music, tabs, charts): what the song page checks
// before uploading, and how it words things. The backend checks everything
// again (backend/src/songFiles.ts); this only saves a pointless upload.

import type { SongAttachment, SongAttachmentKind } from '../../backend/src/api/types';
import { type Me, hasRole } from '../api';

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

// keep in step with FILE_TYPES in backend/src/songFiles.ts
export const ACCEPTED_EXTENSIONS = [
    'pdf', 'png', 'jpg', 'jpeg', 'gp', 'gpx', 'gp5', 'gp4', 'musicxml', 'xml', 'mxl', 'mid', 'midi',
    'txt', 'crd', 'cho', 'chopro', 'chordpro', 'tab',
] as const;

// for <input type="file" accept>
export const ACCEPT = ACCEPTED_EXTENSIONS.map(e => `.${e}`).join(',');

export function extensionOf(filename: string): string {
    const dot = filename.lastIndexOf('.');
    return dot <= 0 ? '' : filename.slice(dot + 1).toLowerCase();
}

// Why this file can't be uploaded, or null if it can be tried.
export function uploadProblem(file: { name: string, size: number }): string | null {
    const ext = extensionOf(file.name);
    if (!(ACCEPTED_EXTENSIONS as readonly string[]).includes(ext))
        return ext === '' ? 'it has no file extension' : `.${ext} files aren't accepted`;
    if (file.size === 0)
        return 'it is empty';
    if (file.size > MAX_ATTACHMENT_BYTES)
        return `it is larger than ${formatBytes(MAX_ATTACHMENT_BYTES)}`;
    return null;
}

export function formatBytes(n: number): string {
    if (n >= 1024 ** 2)
        return `${(n / 1024 ** 2).toFixed(n >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
    if (n >= 1024)
        return `${Math.round(n / 1024)} kB`;
    return `${n} B`;
}

const KIND_NAMES: Record<SongAttachmentKind, string> = {
    'pdf': 'PDF',
    'image': 'image',
    'guitar-pro': 'Guitar Pro',
    'musicxml': 'MusicXML',
    'midi': 'MIDI',
    'text': 'text',
};

export function kindName(kind: SongAttachmentKind): string {
    return KIND_NAMES[kind];
}

// The uploader (while still an editor) or an admin; the backend enforces it.
export function canEditAttachment(me: Me, a: Pick<SongAttachment, 'uploadedBy'>): boolean {
    return hasRole(me, 'admin') || (hasRole(me, 'editor') && a.uploadedBy === me.id);
}

// The name without its extension, and the extension with its dot: renaming
// edits the first and keeps the second (the backend refuses a changed one).
export function splitFilename(filename: string): { stem: string, ext: string } {
    const dot = filename.lastIndexOf('.');
    return dot <= 0 ? { stem: filename, ext: '' } : { stem: filename.slice(0, dot), ext: filename.slice(dot) };
}

// Upload progress as a whole percentage; 100 only once everything was sent.
export function percent(sent: number, total: number): number {
    if (total <= 0)
        return 0;
    return Math.min(100, Math.max(0, Math.floor(sent / total * 100)));
}

// Oldest first, as the backend lists them; a new or changed one replaces its
// old self in place or goes last.
export function upsertAttachment(list: SongAttachment[], a: SongAttachment): SongAttachment[] {
    return list.some(x => x.id === a.id) ? list.map(x => x.id === a.id ? a : x) : [...list, a];
}
