// Serving files from session folders: the name whitelist, path containment,
// and HTTP range / conditional handling for streaming audio to <audio> elements.

import { type FileHandle, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

// Only these names are ever served. Recorder files are upper case; the case-
// insensitive match costs nothing since names can't contain separators anyway.
const SERVABLE: readonly RegExp[] = [
    /^TRACK\d{1,3}(?:_\d{1,3})?\.(?:m4a|wav|mp3|flac|ogg|aac)$/i,
    /^TRACK\d{1,3}(?:_\d{1,3})?\.peaks(?:-overview)?\.dat$/i,
    /^PRJDATA\.ZDT$/i,
];

export function isServableName(name: string): boolean {
    return SERVABLE.some(re => re.test(name));
}

const CONTENT_TYPES: Record<string, string> = {
    m4a: 'audio/mp4',
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    aac: 'audio/aac',
};

export function contentType(name: string): string {
    const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
    return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

// True if `child` is `parent` itself or below it. Both must be real paths.
function isInside(parent: string, child: string): boolean {
    const rel = relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

async function realpathOrNull(path: string): Promise<string | null> {
    try {
        return await realpath(path);
    } catch {
        return null;
    }
}

// The real path of a session's folder, or null if it is missing or (through
// a bad `folder` value or a symlink) lies outside the session root.
export async function resolveSessionFolder(sessionRoot: string, folder: string): Promise<string | null> {
    const root = await realpathOrNull(sessionRoot);
    if (!root || folder === '' || isAbsolute(folder))
        return null;
    const dir = await realpathOrNull(join(root, folder));
    if (!dir || dir === root || !isInside(root, dir))
        return null;
    return dir;
}

// The real path of a servable file in a (resolved) session folder, or null.
// Symlinks are followed, but the target must stay inside the folder.
export async function resolveFileInFolder(folderPath: string, name: string): Promise<string | null> {
    if (!isServableName(name))
        return null;
    const path = await realpathOrNull(join(folderPath, name));
    if (!path || path === folderPath || !isInside(folderPath, path))
        return null;
    return path;
}

// Servable regular files in a resolved session folder, by name.
export async function listServableFiles(folderPath: string): Promise<{ name: string, size: number }[]> {
    let names: string[];
    try {
        names = await readdir(folderPath);
    } catch {
        return [];
    }
    const files: { name: string, size: number }[] = [];
    for (const name of names.filter(isServableName).sort()) {
        const path = await resolveFileInFolder(folderPath, name);
        if (!path)
            continue;
        const handle = await open(path, 'r').catch(() => null);
        if (!handle)
            continue;
        try {
            const st = await handle.stat();
            if (st.isFile())
                files.push({ name, size: st.size });
        } finally {
            await handle.close();
        }
    }
    return files;
}

// --- Range parsing (RFC 9110 §14) ---------------------------------------------

export type ByteRange = { start: number, end: number }; // inclusive

// More ranges than this and the header is ignored: nobody legitimate sends them.
const MAX_RANGES = 50;

// null: no usable Range header, serve the whole file. 'unsatisfiable': 416.
// Several ranges are coalesced into one span from the lowest start to the
// highest end, served as a single-part 206: it holds every byte asked for,
// and media elements only ever ask for one range anyway (no multipart/byteranges).
export function parseRange(header: string, size: number): ByteRange | 'unsatisfiable' | null {
    const m = /^\s*bytes\s*=(.*)$/i.exec(header);
    if (!m)
        return null; // unknown unit: ignore (§14.2)
    const parts = m[1].split(',').map(p => p.trim()).filter(p => p !== '');
    if (parts.length === 0 || parts.length > MAX_RANGES)
        return null;

    let start = Infinity;
    let end = -1;
    for (const part of parts) {
        const r = /^(\d*)-(\d*)$/.exec(part);
        if (!r || (r[1] === '' && r[2] === ''))
            return null; // invalid syntax: ignore the whole header
        if (r[1] === '') {
            // suffix: the last n bytes
            const n = Number(r[2]);
            if (n === 0 || size === 0)
                continue;
            start = Math.min(start, Math.max(0, size - n));
            end = size - 1;
            continue;
        }
        const first = Number(r[1]);
        const last = r[2] === '' ? Infinity : Number(r[2]);
        if (last < first)
            return null;
        if (first >= size)
            continue;
        start = Math.min(start, first);
        end = Math.max(end, Math.min(last, size - 1));
    }
    return end < 0 ? 'unsatisfiable' : { start, end };
}

// --- Validators --------------------------------------------------------------------

type FileInfo = { size: number, mtimeMs: number };

// Strong: the files never change in place, and a replaced file gets a new mtime.
export function etagFor(st: FileInfo): string {
    return `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
}

function opaque(tag: string): string {
    return tag.trim().replace(/^W\//, '');
}

// If-None-Match uses weak comparison (§13.1.2).
function noneMatchHits(header: string, etag: string): boolean {
    return header.split(',').some(t => t.trim() === '*' || opaque(t) === etag);
}

function seconds(ms: number): number {
    return Math.floor(ms / 1000);
}

// If-Range: an entity tag must match strongly; a date must equal Last-Modified.
function ifRangeHolds(header: string, etag: string, mtimeMs: number): boolean {
    const value = header.trim();
    if (value.startsWith('"'))
        return value === etag;
    if (value.startsWith('W/'))
        return false;
    const date = Date.parse(value);
    return !Number.isNaN(date) && seconds(date) === seconds(mtimeMs);
}

// --- Serving -----------------------------------------------------------------------

// Files are immutable, but the responses depend on who's signed in: browsers may
// cache them, shared caches may not.
export const FILE_CACHE_CONTROL = 'private, max-age=604800';

const CHUNK = 256 * 1024;

// The most bytes in one answer to an <audio> element's range request
// (STREAM_RANGE_BYTES; the session route applies it to ?stream=1 requests).
//
// Why there is a limit: a media element asks for `bytes=n-`, reads until it has
// buffered enough, and then leaves the rest of the response unread until it
// plays on. Over HTTP/2 every unread byte is held against the connection's
// flow-control window, which all requests to the site share. With ten tracks
// of whole-file responses that window sat at 0 from play to pause, and a small
// API answer's body waited 8 to 15 s behind them. A response of at most one
// slice can never hold more than a slice.
//
// Why 256 KiB, from what Chrome does (measured, and in its net log):
// - Its connection window is 15 MiB (it sends WINDOW_UPDATE 15663105 on top of
//   the initial 65535; 6 MiB per stream), and it returns credit only once half
//   of that is consumed. So the server sees anything from 15 down to 7.5 MiB
//   while the page reads everything, and 7.5 MiB is what unread audio may use.
// - A session has up to 16 tracks or so, each element with one slice unread at
//   worst: 16 x 256 KiB = 4 MiB, about half of the 7.5 (24 tracks: 6 MiB).
//   512 KiB would be 8 MiB, too much.
// - Smaller costs requests, each with its session lookup: the tracks are 7 to
//   16 kB/s of audio, so a slice lasts 16 to 37 s (at most 4 requests a minute
//   per playing track), and filling an element's read-ahead after a far seek
//   takes about ten. 128 KiB doubles both for room that isn't needed.
// Measured with 16 tracks, the window never went below 7.5 MiB at 128, 256 or
// 512 KiB (Chrome drains a slice this small before it stops reading), so the
// size is set by the worst case above, not by a difference seen between them.
// 0 turns the limit off.
export const DEFAULT_STREAM_RANGE_BYTES = 256 * 1024;

// A ReadableStream over [start, end] of an open file. Reads happen in pull(),
// i.e. only when the consumer wants more, so a slow client never makes us
// buffer. The handle is closed at the end, on error, or when the client goes away.
function rangeStream(handle: FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
    let pos = start;
    let closed = false;
    const close = async () => {
        if (closed)
            return;
        closed = true;
        await handle.close().catch(() => {});
    };
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const want = Math.min(CHUNK, end + 1 - pos);
                if (want <= 0) {
                    await close();
                    controller.close();
                    return;
                }
                const buf = new Uint8Array(want);
                const { bytesRead } = await handle.read(buf, 0, want, pos);
                if (bytesRead === 0) {
                    // truncated under us; Content-Length was a promise we can't keep
                    await close();
                    controller.error(new Error('file shorter than expected'));
                    return;
                }
                pos += bytesRead;
                controller.enqueue(bytesRead === want ? buf : buf.subarray(0, bytesRead));
            } catch (err) {
                await close();
                controller.error(err);
            }
        },
        async cancel() {
            await close();
        },
    }, { highWaterMark: 1 });
}

export type ServeOptions = {
    // A 206 carries at most this many bytes: a range that asks for more (an
    // open-ended one, say) gets its first part, and Content-Range says which.
    // Unset or 0: ranges are served as asked. See DEFAULT_STREAM_RANGE_BYTES.
    maxRangeBytes?: number,
};

// Responds to GET or HEAD for a file whose real path was checked by the caller.
export async function serveFile(req: Request, path: string, name: string, options: ServeOptions = {}): Promise<Response> {
    let handle: FileHandle;
    try {
        handle = await open(path, 'r');
    } catch {
        return Response.json({ error: 'not found' }, { status: 404 });
    }
    let handedOff = false;
    try {
        const st = await handle.stat();
        if (!st.isFile())
            return Response.json({ error: 'not found' }, { status: 404 });

        const etag = etagFor(st);
        const lastModified = new Date(st.mtimeMs).toUTCString();
        const headers = new Headers({
            'accept-ranges': 'bytes',
            'cache-control': FILE_CACHE_CONTROL,
            'etag': etag,
            'last-modified': lastModified,
            'x-content-type-options': 'nosniff',
        });

        // Conditional GET: If-None-Match wins over If-Modified-Since (§13.2.2).
        const inm = req.headers.get('if-none-match');
        const ims = req.headers.get('if-modified-since');
        const notModified = inm !== null
            ? noneMatchHits(inm, etag)
            : ims !== null && !Number.isNaN(Date.parse(ims)) && seconds(st.mtimeMs) <= seconds(Date.parse(ims));
        if (notModified)
            return new Response(null, { status: 304, headers });

        headers.set('content-type', contentType(name));

        const rangeHeader = req.headers.get('range');
        const ifRange = req.headers.get('if-range');
        const range = rangeHeader !== null && (ifRange === null || ifRangeHolds(ifRange, etag, st.mtimeMs))
            ? parseRange(rangeHeader, st.size)
            : null;

        if (range === 'unsatisfiable') {
            headers.set('content-range', `bytes */${st.size}`);
            headers.delete('content-type');
            return new Response(null, { status: 416, headers });
        }

        const start = range ? range.start : 0;
        // Only a range is ever shortened (§15.3.7 lets a 206 hold less than was
        // asked for; the client reads Content-Range and asks for the rest). A
        // request without one gets the whole file, as a 200 has to.
        const cap = range && options.maxRangeBytes ? options.maxRangeBytes : Infinity;
        const end = range ? Math.min(range.end, start + cap - 1) : st.size - 1;
        const length = end - start + 1;
        headers.set('content-length', String(Math.max(0, length)));
        if (range)
            headers.set('content-range', `bytes ${start}-${end}/${st.size}`);
        const status = range ? 206 : 200;

        if (req.method === 'HEAD' || length <= 0)
            return new Response(null, { status, headers });

        handedOff = true;
        return new Response(rangeStream(handle, start, end), { status, headers });
    } finally {
        if (!handedOff)
            await handle.close().catch(() => {});
    }
}
