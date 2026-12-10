// Song attachments: sheet music, tabs and charts on a song's page.
//
// Listeners list and download; editors upload; the uploader or an admin
// renames, relabels or deletes. What is accepted and how it is stored is in
// src/songFiles.ts. Everything served here is somebody's upload, so every
// response is locked down: the MIME type from our whitelist, nosniff, a CSP
// that allows nothing, and `attachment` unless it is a PDF or image asked for
// through the inline route.

import type { Context } from 'hono';
import type { Kysely } from 'kysely';
import type { ApiError, SongAttachment } from '../api/types.js';
import type { Database } from '../db/schema.js';
import { serveFile } from '../files.js';
import { type AppEnv, currentUser, hasRole, requireRole, type RouteModule } from '../http.js';
import {
    checkFileType, contentDisposition, defaultSongFilesDir, extensionOf, newStoredName, readUpload, removeStoredFile,
    sanitizeFilename, storedPath, storeFile, typeForMime,
} from '../songFiles.js';
import { Fields, jsonObject, parseId } from './input.js';

type Ctx = Context<AppEnv>;

const bad = (c: Ctx, errors: string[] | string) =>
    c.json({ error: 'invalid request', details: Array.isArray(errors) ? errors : [errors] }, 400);
const notFound = (c: Ctx) => c.json({ error: 'not found' } satisfies ApiError, 404);

const MAX_LABEL = 100;

// Nothing in an uploaded file may load or run anything, wherever it ends up displayed.
const CSP_BASE = "default-src 'none'; base-uri 'none'; form-action 'none'";
// Downloads and images: no scripts, no same-origin access even if a browser
// were to render one as a document.
const CSP_SANDBOXED = `${CSP_BASE}; frame-ancestors 'self'; sandbox`;
// PDFs shown inline: browsers' built-in PDF viewers refuse to open a sandboxed
// document, so no `sandbox` here. A PDF is not HTML: with the fixed MIME type
// and nosniff it cannot run script on our origin.
const CSP_INLINE_PDF = `${CSP_BASE}; frame-ancestors 'self'`;

function attachmentQuery(db: Kysely<Database>) {
    return db.selectFrom('songAttachments as a')
        .leftJoin('users as u', 'u.id', 'a.uploadedBy')
        .select([
            'a.id', 'a.songId', 'a.filename', 'a.storedName', 'a.mimeType', 'a.size', 'a.label', 'a.instrument',
            'a.uploadedBy', 'u.name as uploaderName', 'a.createdAt',
        ]);
}

type Row = Awaited<ReturnType<ReturnType<typeof attachmentQuery>['executeTakeFirstOrThrow']>>;

function toAttachment(r: Row): SongAttachment {
    const type = typeForMime(r.mimeType);
    return {
        id: r.id,
        songId: r.songId,
        filename: r.filename,
        mimeType: r.mimeType,
        kind: type?.kind ?? 'text',
        size: Number(r.size),
        label: r.label,
        instrument: r.instrument,
        uploadedBy: r.uploadedBy,
        uploaderName: r.uploaderName,
        createdAt: (r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt)).toISOString(),
        downloadUrl: `/api/song-attachments/${r.id}/file`,
        inlineUrl: type?.inline ? `/api/song-attachments/${r.id}/inline` : null,
    };
}

// "" and whitespace mean "none"
function optionalText(value: string | undefined, key: string, errors: string[]): string | null {
    const v = value?.trim() ?? '';
    if (v.length > MAX_LABEL)
        errors.push(`${key}: at most ${MAX_LABEL} characters`);
    return v === '' ? null : v;
}

export const attachmentRoutes: RouteModule = (app, { db, auth, uploadDir, songFilesDir }) => {
    const dir = songFilesDir ?? defaultSongFilesDir(uploadDir);
    const listener = requireRole('listener');
    const editor = requireRole('editor');

    // Writes must come from our own pages. The session cookie is SameSite=Lax,
    // which already keeps it off cross-site POSTs; this also covers a sibling
    // subdomain, since a multipart POST needs no CORS preflight.
    const publicOrigin = auth.options.baseURL ? new URL(auth.options.baseURL).origin : null;
    const sameOrigin = (c: Ctx) => publicOrigin !== null && c.req.header('origin') === publicOrigin;
    const crossOrigin = (c: Ctx) => c.json({ error: 'cross-origin request refused' } satisfies ApiError, 403);

    app.get('/api/songs/:id/attachments', listener, async c => {
        const songId = parseId(c.req.param('id'));
        if (songId === null)
            return c.json({ error: 'invalid song id' } satisfies ApiError, 400);
        const song = await db.selectFrom('songs').select('id').where('id', '=', songId).executeTakeFirst();
        if (!song)
            return notFound(c);
        const rows = await attachmentQuery(db).where('a.songId', '=', songId).orderBy('a.createdAt').orderBy('a.id').execute();
        return c.json(rows.map(toAttachment));
    });

    app.post('/api/songs/:id/attachments', editor, async c => {
        if (!sameOrigin(c))
            return crossOrigin(c);
        const songId = parseId(c.req.param('id'));
        if (songId === null)
            return bad(c, 'invalid song id');
        // before reading the body: no point taking 50 MB for a song that isn't there
        const song = await db.selectFrom('songs').select('id').where('id', '=', songId).executeTakeFirst();
        if (!song)
            return notFound(c);

        const upload = await readUpload(c.req.raw);
        if (!upload.ok)
            return c.json({ error: upload.error } satisfies ApiError, upload.status);
        const { file } = upload;

        const errors: string[] = [];
        const filename = sanitizeFilename(file.filename);
        if (filename === null)
            errors.push('file: it needs a name with an extension');
        const label = optionalText(file.label, 'label', errors);
        const instrument = optionalText(file.instrument, 'instrument', errors);
        if (filename === null || errors.length > 0)
            return bad(c, errors);
        const checked = checkFileType(filename, file.bytes);
        if (!checked.ok)
            return c.json({ error: checked.error } satisfies ApiError, 415);

        const storedName = newStoredName();
        await storeFile(dir, storedName, file.bytes);
        try {
            const row = await db.insertInto('songAttachments')
                .values({
                    songId, filename, storedName, mimeType: checked.type.mime, size: file.bytes.byteLength,
                    label, instrument, uploadedBy: currentUser(c).id,
                })
                .returning('id')
                .executeTakeFirstOrThrow();
            const created = await attachmentQuery(db).where('a.id', '=', row.id).executeTakeFirstOrThrow();
            return c.json(toAttachment(created), 201);
        } catch (e) {
            // e.g. the song was deleted meanwhile: don't leave the file behind
            await removeStoredFile(dir, storedName).catch(() => {});
            if (typeof e === 'object' && e !== null && (e as { code?: unknown }).code === '23503')
                return notFound(c);
            throw e;
        }
    });

    // The attachment, if the caller may change it: its uploader, or an admin.
    async function editable(c: Ctx): Promise<Row | Response> {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid attachment id');
        const row = await attachmentQuery(db).where('a.id', '=', id).executeTakeFirst();
        if (!row)
            return notFound(c);
        const user = currentUser(c);
        if (row.uploadedBy !== user.id && !hasRole(user, 'admin'))
            return c.json({ error: 'only the uploader or an admin can change this file' } satisfies ApiError, 403);
        return row;
    }

    app.patch('/api/song-attachments/:id', editor, async c => {
        if (!sameOrigin(c))
            return crossOrigin(c);
        const row = await editable(c);
        if (row instanceof Response)
            return row;
        const body = await jsonObject(c);
        if (body === null)
            return bad(c, 'expected a JSON object');
        const f = new Fields(body, ['filename', 'label', 'instrument']);
        const rawName = f.string('filename', { max: MAX_LABEL * 2, optional: true });
        const label = f.nullableString('label', MAX_LABEL);
        const instrument = f.nullableString('instrument', MAX_LABEL);
        let filename: string | undefined;
        if (rawName !== undefined && f.errors.length === 0) {
            const clean = sanitizeFilename(rawName);
            // the type was checked against this extension at upload; it stays
            if (clean === null || extensionOf(clean) !== extensionOf(row.filename))
                f.errors.push(`filename: it must keep the .${extensionOf(row.filename)} extension`);
            else
                filename = clean;
        }
        if (f.errors.length > 0)
            return bad(c, f.errors);

        const set: { filename?: string, label?: string | null, instrument?: string | null } = {};
        if (filename !== undefined)
            set.filename = filename;
        if (label !== undefined)
            set.label = label;
        if (instrument !== undefined)
            set.instrument = instrument;
        if (Object.keys(set).length > 0)
            await db.updateTable('songAttachments').set(set).where('id', '=', row.id).execute();
        const updated = await attachmentQuery(db).where('a.id', '=', row.id).executeTakeFirst();
        return updated ? c.json(toAttachment(updated)) : notFound(c);
    });

    app.delete('/api/song-attachments/:id', editor, async c => {
        if (!sameOrigin(c))
            return crossOrigin(c);
        const row = await editable(c);
        if (row instanceof Response)
            return row;
        await db.deleteFrom('songAttachments').where('id', '=', row.id).execute();
        // the row is gone either way; a file left behind is swept by the orphan cleanup
        await removeStoredFile(dir, row.storedName).catch(() => {});
        return c.body(null, 204);
    });

    async function serve(c: Ctx, inline: boolean): Promise<Response> {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json({ error: 'invalid attachment id' } satisfies ApiError, 400);
        const row = await attachmentQuery(db).where('a.id', '=', id).executeTakeFirst();
        // The type is looked up again, so only a MIME type on today's whitelist
        // is ever sent; an unknown one (a hand-edited row) is not served at all.
        const type = row ? typeForMime(row.mimeType) : null;
        const path = row ? storedPath(dir, row.storedName) : null;
        if (!row || !type || !path || (inline && !type.inline))
            return notFound(c);

        const res = await serveFile(c.req.raw, path, row.storedName);
        if (res.status === 404)
            return res;
        res.headers.set('x-content-type-options', 'nosniff');
        res.headers.set('content-security-policy', inline && type.kind === 'pdf' ? CSP_INLINE_PDF : CSP_SANDBOXED);
        res.headers.set('cross-origin-resource-policy', 'same-origin');
        // the name (in Content-Disposition) can change and the file can be deleted: always revalidate
        res.headers.set('cache-control', 'private, no-cache');
        if (res.status !== 304) {
            res.headers.set('content-type', type.mime);
            res.headers.set('content-disposition', contentDisposition(inline ? 'inline' : 'attachment', row.filename));
        }
        return res;
    }

    app.on(['GET', 'HEAD'], '/api/song-attachments/:id/file', listener, c => serve(c, false));
    // PDFs and images only, for the song page's preview
    app.on(['GET', 'HEAD'], '/api/song-attachments/:id/inline', listener, c => serve(c, true));
};
