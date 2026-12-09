// Uploading a session folder: batch endpoints plus a small tus 1.0.0 server
// (core protocol + creation + termination) for the files. See README.md
// "Uploads" for the client protocol and src/upload/batches.ts for the flow.
//
// tus is implemented here rather than with @tus/server because we need only a
// small subset, every request must go through our session auth and batch
// ownership checks, and a declared file has a fixed size and a fixed staging
// path, which leaves no state for a tus store to keep: the offset of an
// upload is the size of its staged file.

import { open } from 'node:fs/promises';
import type { Context } from 'hono';
import { sql } from 'kysely';
import type { Upload } from '../db/schema.js';
import { type AppDeps, type AppEnv, type AppType, currentUser, requireRole, type RouteModule } from '../http.js';
import {
    abortBatch, batchProgress, createBatch, finishBatch, MAX_FILE_SIZE, parseDeclaration,
    stagedFile, stagedSize, UploadError,
} from '../upload/batches.js';

const TUS_VERSION = '1.0.0';
const TUS_PATH = '/api/uploads/tus';

function tusUrl(fileId: number): string {
    return `${TUS_PATH}/${fileId}`;
}

function fail(c: Context<AppEnv>, e: unknown) {
    if (e instanceof UploadError)
        return c.json({ error: e.message, ...(e.details ?? {}) }, e.status);
    throw e;
}

// Upload-Metadata: comma-separated "key base64value" pairs.
function parseMetadata(header: string | undefined): Map<string, string> {
    const out = new Map<string, string>();
    for (const pair of (header ?? '').split(',')) {
        const [key, value] = pair.trim().split(' ');
        if (key)
            out.set(key, value ? Buffer.from(value, 'base64').toString('utf8') : '');
    }
    return out;
}

function parseByteCount(header: string | undefined): number | null {
    if (header === undefined || !/^\d+$/.test(header))
        return null;
    const n = Number(header);
    return Number.isSafeInteger(n) ? n : null;
}

export const uploadRoutes: RouteModule = (app: AppType, deps: AppDeps) => {
    const { db, sessionRoot, uploadDir } = deps;
    const dirs = { sessionRoot, uploadDir };
    // Single backend pod: in-process locks are enough. One writer per file,
    // one finish/abort per batch at a time.
    const writing = new Set<number>();
    const settling = new Set<number>();

    const editor = requireRole('editor');

    // The batch if it exists and belongs to the current user. Others' batches are 404.
    async function ownUpload(c: Context<AppEnv>, id: number): Promise<Upload | null> {
        const row = await db.selectFrom('uploads').selectAll()
            .where('id', '=', id)
            .where('createdBy', '=', currentUser(c).id)
            .executeTakeFirst();
        return row ?? null;
    }

    async function withUploadUrls(upload: Upload) {
        const progress = await batchProgress(db, uploadDir, upload);
        return { ...progress, files: progress.files.map(f => ({ ...f, uploadUrl: tusUrl(f.id) })) };
    }

    // --- batches ---------------------------------------------------------------

    app.post('/api/uploads', editor, async c => {
        let body: unknown;
        try {
            body = await c.req.json();
        } catch {
            return c.json({ error: 'expected a JSON body' }, 400);
        }
        try {
            const upload = await createBatch(db, dirs, currentUser(c).id, parseDeclaration(body));
            return c.json(await withUploadUrls(upload), 201);
        } catch (e) {
            return fail(c, e);
        }
    });

    // the current user's open batches, so the UI can offer to resume them
    app.get('/api/uploads', editor, async c => {
        const rows = await db.selectFrom('uploads').selectAll()
            .where('createdBy', '=', currentUser(c).id)
            .where('status', '=', 'open')
            .orderBy('createdAt', 'desc')
            .execute();
        const uploads = [];
        for (const u of rows)
            uploads.push(await withUploadUrls(u));
        return c.json({ uploads });
    });

    app.get('/api/uploads/:id{[0-9]+}', editor, async c => {
        const upload = await ownUpload(c, Number(c.req.param('id')));
        if (!upload)
            return c.json({ error: 'no such upload' }, 404);
        return c.json(await withUploadUrls(upload));
    });

    // Finish and abort for one batch never overlap; a second request meanwhile gets 409.
    async function settle(c: Context<AppEnv>, action: (u: Upload) => Promise<Response>): Promise<Response> {
        const id = Number(c.req.param('id'));
        if (settling.has(id))
            return c.json({ error: 'upload is being finished or aborted' }, 409);
        settling.add(id);
        try {
            const upload = await ownUpload(c, id);
            if (!upload)
                return c.json({ error: 'no such upload' }, 404);
            return await action(upload);
        } catch (e) {
            return fail(c, e);
        } finally {
            settling.delete(id);
        }
    }

    app.post('/api/uploads/:id{[0-9]+}/finish', editor, c => settle(c, async upload => {
        const sessionId = await finishBatch(db, dirs, upload);
        return c.json({ sessionId });
    }));

    app.delete('/api/uploads/:id{[0-9]+}', editor, c => settle(c, async upload => {
        await abortBatch(db, uploadDir, upload);
        return c.body(null, 204);
    }));

    // --- tus ---------------------------------------------------------------------

    // (`/*` also matches the bare path)
    app.use(`${TUS_PATH}/*`, async (c, next) => {
        await next();
        c.res.headers.set('Tus-Resumable', TUS_VERSION);
    }, editor);

    function checkVersion(c: Context<AppEnv>): Response | null {
        if (c.req.header('Tus-Resumable') !== TUS_VERSION)
            return c.body(null, 412, { 'Tus-Version': TUS_VERSION });
        return null;
    }

    app.options(TUS_PATH, c => c.body(null, 204, {
        'Tus-Version': TUS_VERSION,
        'Tus-Extension': 'creation,termination',
        'Tus-Max-Size': String(MAX_FILE_SIZE),
    }));

    // The declared file a tus request addresses, if the current user may write it.
    async function ownFile(c: Context<AppEnv>, fileId: number) {
        const row = await db.selectFrom('uploadFiles as f')
            .innerJoin('uploads as u', 'u.id', 'f.uploadId')
            .selectAll('u')
            .select(['f.id as fileId', 'f.name as fileName', 'f.size as fileSize'])
            .where('f.id', '=', fileId)
            .where('u.createdBy', '=', currentUser(c).id)
            .executeTakeFirst();
        if (!row)
            return null;
        const { fileId: id, fileName: name, fileSize, ...upload } = row;
        return { id, name, size: Number(fileSize), upload: upload as Upload };
    }

    // Creation. Metadata names the batch and the file; the file must have been
    // declared with exactly this length. Creating an upload that already
    // exists returns the same URL without discarding what was received: a
    // client that lost its state then resumes via 409 + HEAD.
    app.post(TUS_PATH, async c => {
        const bad = checkVersion(c);
        if (bad)
            return bad;
        const length = parseByteCount(c.req.header('Upload-Length'));
        if (length === null)
            return c.json({ error: 'Upload-Length required (deferred length is not supported)' }, 400);
        const meta = parseMetadata(c.req.header('Upload-Metadata'));
        const batch = parseByteCount(meta.get('batch'));
        const name = meta.get('filename');
        if (batch === null || !name)
            return c.json({ error: 'Upload-Metadata must carry batch and filename' }, 400);

        const upload = await ownUpload(c, batch);
        if (!upload)
            return c.json({ error: 'no such upload' }, 404);
        if (upload.status !== 'open')
            return c.json({ error: `upload is ${upload.status}` }, 409);
        const file = await db.selectFrom('uploadFiles').selectAll()
            .where('uploadId', '=', upload.id).where('name', '=', name).executeTakeFirst();
        if (!file)
            return c.json({ error: `${name} was not declared in this upload` }, 400);
        if (Number(file.size) !== length)
            return c.json({ error: `${name} was declared with ${file.size} bytes, not ${length}` }, 400);
        return c.body(null, 201, { Location: tusUrl(file.id) });
    });

    // HEAD (Hono routes HEAD to the GET handler and drops the body).
    app.get(`${TUS_PATH}/:fileId{[0-9]+}`, async c => {
        const bad = checkVersion(c);
        if (bad)
            return bad;
        const file = await ownFile(c, Number(c.req.param('fileId')));
        if (!file || file.upload.status === 'aborted')
            return c.body(null, 404, { 'Cache-Control': 'no-store' });
        // finished: the file is in the session folder now, and complete
        const offset = file.upload.status === 'finished'
            ? file.size
            : await stagedSize(stagedFile(uploadDir, file.upload, file.name));
        return c.body(null, 200, {
            'Upload-Offset': String(offset),
            'Upload-Length': String(file.size),
            'Cache-Control': 'no-store',
        });
    });

    app.patch(`${TUS_PATH}/:fileId{[0-9]+}`, async c => {
        const bad = checkVersion(c);
        if (bad)
            return bad;
        if (c.req.header('Content-Type') !== 'application/offset+octet-stream')
            return c.json({ error: 'Content-Type must be application/offset+octet-stream' }, 415);
        const offset = parseByteCount(c.req.header('Upload-Offset'));
        if (offset === null)
            return c.json({ error: 'Upload-Offset required' }, 400);
        const file = await ownFile(c, Number(c.req.param('fileId')));
        if (!file || file.upload.status === 'aborted')
            return c.json({ error: 'no such upload' }, 404);
        if (file.upload.status !== 'open')
            return c.json({ error: `upload is ${file.upload.status}` }, 409);
        // A retry can arrive before the server noticed the previous request
        // died; tus clients retry on 423.
        if (writing.has(file.id))
            return c.json({ error: 'another request is writing this file' }, 423);

        writing.add(file.id);
        const path = stagedFile(uploadDir, file.upload, file.name);
        let position = offset;
        try {
            const current = await stagedSize(path);
            if (offset !== current)
                return c.json({ error: `offset is ${current}` }, 409, { 'Upload-Offset': String(current) });
            const declared = parseByteCount(c.req.header('Content-Length'));
            if (declared !== null && offset + declared > file.size)
                return c.json({ error: 'chunk goes past Upload-Length' }, 400);

            const body = c.req.raw.body;
            if (body) {
                // 'r+' rather than append: writes land at an explicit position,
                // and a staged file deleted by abort is not recreated.
                const fh = await open(path, 'r+');
                try {
                    const reader = body.getReader();
                    for (;;) {
                        let chunk: Awaited<ReturnType<typeof reader.read>>;
                        try {
                            chunk = await reader.read();
                        } catch {
                            // Connection dropped. Keep what arrived; the client
                            // asks for the offset (HEAD) and continues from there.
                            await fh.datasync();
                            return c.json({ error: 'upload interrupted' }, 500, { 'Upload-Offset': String(position) });
                        }
                        if (chunk.done)
                            break;
                        if (position + chunk.value.byteLength > file.size) {
                            await reader.cancel().catch(() => {});
                            await fh.datasync();
                            return c.json({ error: 'chunk goes past Upload-Length' }, 400, { 'Upload-Offset': String(position) });
                        }
                        await fh.write(chunk.value, 0, chunk.value.byteLength, position);
                        position += chunk.value.byteLength;
                    }
                    // report only offsets that survive a crash
                    await fh.datasync();
                } finally {
                    await fh.close();
                }
            }
            return c.body(null, 204, { 'Upload-Offset': String(position) });
        } finally {
            writing.delete(file.id);
            if (position !== offset) {
                await db.updateTable('uploadFiles')
                    .set({ received: position, updatedAt: sql<Date>`now()` })
                    .where('id', '=', file.id)
                    .execute();
                await db.updateTable('uploads')
                    .set({ updatedAt: sql<Date>`now()` })
                    .where('id', '=', file.upload.id)
                    .where('status', '=', 'open')
                    .execute();
            }
        }
    });

    // Termination: discards what was received for this file. The file stays
    // declared in the batch, so it can be uploaded again from offset 0.
    app.delete(`${TUS_PATH}/:fileId{[0-9]+}`, async c => {
        const bad = checkVersion(c);
        if (bad)
            return bad;
        const file = await ownFile(c, Number(c.req.param('fileId')));
        if (!file)
            return c.json({ error: 'no such upload' }, 404);
        if (file.upload.status !== 'open')
            return c.json({ error: `upload is ${file.upload.status}` }, 409);
        if (writing.has(file.id))
            return c.json({ error: 'another request is writing this file' }, 423);
        const fh = await open(stagedFile(uploadDir, file.upload, file.name), 'r+');
        try {
            await fh.truncate(0);
        } finally {
            await fh.close();
        }
        await db.updateTable('uploadFiles').set({ received: 0, updatedAt: sql<Date>`now()` }).where('id', '=', file.id).execute();
        return c.body(null, 204);
    });
};
