// Song attachments (sheet music, tabs, charts): which files are accepted, how
// they are named on disk and in downloads, and reading one from a multipart
// upload. The site is on the open internet, so the rules are strict:
//
// - Only the types below are accepted, by extension AND by content. Anything a
//   browser could run on our origin (HTML, SVG, scripts) has no entry.
// - The stored MIME type comes from this table, never from the browser.
// - Files are stored under a random name in SONG_FILES_DIR; the user's file
//   name is only ever a database value and a Content-Disposition parameter.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import type { SongAttachmentKind } from './api/types.js';
import type { Database } from './db/schema.js';

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
// room for the multipart boundaries and the label / instrument fields
const MAX_BODY_OVERHEAD = 64 * 1024;
export const MAX_FILENAME_LENGTH = 200;

// SONG_FILES_DIR's default: inside the upload staging directory. That is the
// one place on the volume the deployment hands to the backend's user (the
// volume's root belongs to root, so a sibling directory can't be made), and so
// it needs no deployment change. The staging cleanup only removes entries
// named by a batch id, all digits (upload/batches.ts), never this one.
export function defaultSongFilesDir(uploadDir: string): string {
    return join(uploadDir, 'song-files');
}

// SONG_COVERS_DIR's default, in the same place for the same reason.
export function defaultSongCoversDir(uploadDir: string): string {
    return join(uploadDir, 'song-covers');
}

// --- accepted types ---------------------------------------------------------------

export type FileType = {
    kind: SongAttachmentKind,
    mime: string,
    extensions: readonly string[],
    // may be shown in the page (an <iframe> / <img>), under the inline route's CSP
    inline: boolean,
    // does the content look like this type?
    matches: (bytes: Uint8Array) => boolean,
};

function startsWith(bytes: Uint8Array, magic: readonly number[] | string, offset = 0): boolean {
    const m = typeof magic === 'string' ? [...magic].map(ch => ch.charCodeAt(0)) : magic;
    if (bytes.length < offset + m.length)
        return false;
    return m.every((b, i) => bytes[offset + i] === b);
}

const ZIP = [0x50, 0x4b, 0x03, 0x04];

// The text, if the bytes are UTF-8 without NULs or other control characters
// (tab, line breaks and form feed are fine). Rules out binaries passed off as text.
function plainText(bytes: Uint8Array): string | null {
    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
    // eslint-disable-next-line no-control-regex
    return /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text) ? null : text;
}

function isMusicXml(bytes: Uint8Array): boolean {
    // the root element is near the top, after the XML declaration and doctype
    const head = plainText(bytes.subarray(0, 64 * 1024).slice());
    const text = head ?? plainText(bytes);
    if (text === null)
        return false;
    const body = text.replace(/^\ufeff/, '').trimStart();
    return body.startsWith('<') && /<score-(?:partwise|timewise)[\s>]/.test(text);
}

export const FILE_TYPES: readonly FileType[] = [
    { kind: 'pdf', mime: 'application/pdf', extensions: ['pdf'], inline: true, matches: b => startsWith(b, '%PDF-') },
    {
        kind: 'image', mime: 'image/png', extensions: ['png'], inline: true,
        matches: b => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    },
    { kind: 'image', mime: 'image/jpeg', extensions: ['jpg', 'jpeg'], inline: true, matches: b => startsWith(b, [0xff, 0xd8, 0xff]) },
    // Guitar Pro 7+: a zip archive
    { kind: 'guitar-pro', mime: 'application/x-guitar-pro', extensions: ['gp'], inline: false, matches: b => startsWith(b, ZIP) },
    // Guitar Pro 6: a BCFZ (compressed) or BCFS container
    {
        kind: 'guitar-pro', mime: 'application/x-guitar-pro', extensions: ['gpx'], inline: false,
        matches: b => startsWith(b, 'BCFZ') || startsWith(b, 'BCFS'),
    },
    // Guitar Pro 4/5: a length byte, then the version string
    {
        kind: 'guitar-pro', mime: 'application/x-guitar-pro', extensions: ['gp5', 'gp4'], inline: false,
        matches: b => startsWith(b, 'FICHIER GUITAR PRO', 1),
    },
    { kind: 'musicxml', mime: 'application/vnd.recordare.musicxml+xml', extensions: ['musicxml', 'xml'], inline: false, matches: isMusicXml },
    // compressed MusicXML: a zip archive
    { kind: 'musicxml', mime: 'application/vnd.recordare.musicxml', extensions: ['mxl'], inline: false, matches: b => startsWith(b, ZIP) },
    { kind: 'midi', mime: 'audio/midi', extensions: ['mid', 'midi'], inline: false, matches: b => startsWith(b, 'MThd') },
    // Chord sheets. Whatever the text says (HTML included), it is only ever
    // served as text/plain with nosniff, as a download.
    {
        kind: 'text', mime: 'text/plain; charset=utf-8', extensions: ['txt', 'crd', 'cho', 'chopro', 'chordpro', 'tab'], inline: false,
        matches: b => plainText(b) !== null,
    },
];

export const ACCEPTED_EXTENSIONS: readonly string[] = FILE_TYPES.flatMap(t => t.extensions);

export function extensionOf(filename: string): string {
    const dot = filename.lastIndexOf('.');
    return dot <= 0 ? '' : filename.slice(dot + 1).toLowerCase();
}

export function typeForExtension(ext: string): FileType | null {
    return FILE_TYPES.find(t => t.extensions.includes(ext.toLowerCase())) ?? null;
}

export function typeForMime(mime: string): FileType | null {
    return FILE_TYPES.find(t => t.mime === mime) ?? null;
}

export type TypeCheck = { ok: true, type: FileType } | { ok: false, error: string };

// The file's type, from its (sanitised) name and its content; both must agree.
export function checkFileType(filename: string, bytes: Uint8Array): TypeCheck {
    const ext = extensionOf(filename);
    const type = typeForExtension(ext);
    if (!type)
        return { ok: false, error: `.${ext || '?'} files aren't accepted (allowed: ${ACCEPTED_EXTENSIONS.map(e => `.${e}`).join(' ')})` };
    if (!type.matches(bytes))
        return { ok: false, error: `the file's content doesn't look like a .${ext} file` };
    return { ok: true, type };
}

// --- names ----------------------------------------------------------------------------

// The name a file is shown and downloaded as, from whatever the browser sent:
// the last path component, without control or text-direction characters. Null
// if nothing usable is left.
export function sanitizeFilename(raw: string): string | null {
    let name = raw.normalize('NFC');
    name = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
    // eslint-disable-next-line no-control-regex
    name = name.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
    name = name.replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
    if (name.length > MAX_FILENAME_LENGTH) {
        const ext = extensionOf(name);
        const stem = name.slice(0, name.length - ext.length - 1);
        name = `${stem.slice(0, MAX_FILENAME_LENGTH - ext.length - 1).trimEnd()}.${ext}`;
    }
    return name === '' || extensionOf(name) === '' ? null : name;
}

// Content-Disposition with the file name in both forms (RFC 6266): a plain
// ASCII fallback, and the real name percent-encoded as UTF-8.
export function contentDisposition(disposition: 'attachment' | 'inline', filename: string): string {
    const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%]/g, '_');
    const encoded = encodeURIComponent(filename).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const STORED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function newStoredName(): string {
    return randomUUID();
}

// Where a stored file lives; null for anything that isn't one of our random
// names (so a bad database value can never point outside the directory).
export function storedPath(dir: string, storedName: string): string | null {
    return STORED_NAME.test(storedName) ? join(dir, storedName) : null;
}

// --- storage ------------------------------------------------------------------------

// Written under a temporary name and renamed, so a crash never leaves half a file
// under a name the database knows.
export async function storeFile(dir: string, storedName: string, bytes: Uint8Array): Promise<void> {
    const path = storedPath(dir, storedName);
    if (!path)
        throw new Error('bad stored name');
    await mkdir(dir, { recursive: true });
    const tmp = `${path}.part`;
    const fh = await open(tmp, 'wx', 0o640);
    try {
        await fh.writeFile(bytes);
        await fh.datasync();
    } finally {
        await fh.close();
    }
    await rename(tmp, path);
}

export async function removeStoredFile(dir: string, storedName: string): Promise<void> {
    const path = storedPath(dir, storedName);
    if (path)
        await rm(path, { force: true });
}

const ORPHAN_AGE_MS = 3600_000;

// Deletes files no attachment row points at: those of deleted songs (the rows
// cascade, the files can't), and leftovers of interrupted uploads. Only files
// older than an hour, so an upload in progress is never touched. Returns how many.
export async function cleanupOrphanSongFiles(db: Kysely<Database>, dir: string, now = Date.now()): Promise<number> {
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return 0;
    }
    const known = new Set((await db.selectFrom('songAttachments').select('storedName').execute()).map(r => r.storedName));
    let removed = 0;
    for (const name of names) {
        const stored = name.replace(/\.part$/, '');
        if (!STORED_NAME.test(stored) || (known.has(stored) && name === stored))
            continue;
        const path = join(dir, name);
        const st = await stat(path).catch(() => null);
        if (!st || !st.isFile() || now - st.mtimeMs < ORPHAN_AGE_MS)
            continue;
        await rm(path, { force: true });
        removed++;
    }
    return removed;
}

// --- reading an upload ----------------------------------------------------------------

export type UploadedFile = {
    // as the browser sent it; sanitise before use
    filename: string,
    bytes: Uint8Array,
    label: string | undefined,
    instrument: string | undefined,
};

export type UploadResult =
    | { ok: true, file: UploadedFile }
    | { ok: false, status: 400 | 413 | 415, error: string };

class TooLarge extends Error {}

// Passes the body through, failing as soon as more than `max` bytes have
// arrived: an oversized upload is cut off mid-stream, never buffered.
function limitBytes(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
    let seen = 0;
    return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            seen += chunk.byteLength;
            if (seen > max)
                controller.error(new TooLarge());
            else
                controller.enqueue(chunk);
        },
    }));
}

const tooLarge = (max: number): UploadResult =>
    ({ ok: false, status: 413, error: `the file is larger than ${Math.floor(max / (1024 * 1024))} MB` });

// One file from a multipart/form-data request: field `file`, plus optional
// text fields `label` and `instrument`. The whole body is held in memory (at
// most `maxBytes` plus a little), which is fine for sheet music and tabs.
export async function readUpload(req: Request, maxBytes = MAX_ATTACHMENT_BYTES): Promise<UploadResult> {
    const contentType = req.headers.get('content-type') ?? '';
    if (!/^multipart\/form-data\s*;/i.test(contentType))
        return { ok: false, status: 415, error: 'expected multipart/form-data' };
    const maxBody = maxBytes + MAX_BODY_OVERHEAD;
    const declared = req.headers.get('content-length');
    if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBody)
        return tooLarge(maxBytes);
    if (!req.body)
        return { ok: false, status: 400, error: 'empty request' };

    let form: FormData;
    try {
        form = await new Request('http://upload.invalid/', {
            method: 'POST',
            headers: { 'content-type': contentType },
            body: limitBytes(req.body, maxBody),
            duplex: 'half',
        } as RequestInit & { duplex: 'half' }).formData();
    } catch (e) {
        // the limiter's error may arrive wrapped by the parser
        const cause = e instanceof Error ? e.cause : undefined;
        if (e instanceof TooLarge || cause instanceof TooLarge)
            return tooLarge(maxBytes);
        return { ok: false, status: 400, error: 'the upload could not be read' };
    }

    const file = form.get('file');
    if (file === null || typeof file === 'string')
        return { ok: false, status: 400, error: 'file: missing' };
    if (file.size === 0)
        return { ok: false, status: 400, error: 'the file is empty' };
    if (file.size > maxBytes)
        return tooLarge(maxBytes);
    const text = (key: string): string | undefined => {
        const v = form.get(key);
        return typeof v === 'string' ? v : undefined;
    };
    return {
        ok: true,
        file: {
            filename: file.name,
            bytes: new Uint8Array(await file.arrayBuffer()),
            label: text('label'),
            instrument: text('instrument'),
        },
    };
}
