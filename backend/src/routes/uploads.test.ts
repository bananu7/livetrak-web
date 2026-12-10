import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../db/schema.js';
import { createTestApp, type TestApp } from '../test/app.js';
import { cleanupStaleUploads, stagingDir } from '../upload/batches.js';

// The importer is phase 2c; here it only has to register the folder.
const importSession = vi.hoisted(() => vi.fn());
vi.mock('../import/session.js', () => ({ importSession }));

const TUS = { 'Tus-Resumable': '1.0.0' };

let t: TestApp;
let folderSeq = 0;
// the track names the mocked importer gives a session (a Kick: it gets analysed)
let importedTrackNames = ['Kick', '9/10'];
// a fresh, valid folder name per test
function nextFolder(): string {
    folderSeq += 1;
    return `261206_${String(100000 + folderSeq)}`;
}

function b64(s: string): string {
    return Buffer.from(s).toString('base64');
}

async function exists(path: string): Promise<boolean> {
    return access(path).then(() => true, () => false);
}

type FileInfo = { id: number, name: string, size: number, received: number, uploadUrl: string };
type Batch = { id: number, folder: string, status: string, sessionId: number | null, files: FileInfo[] };

async function createBatch(folder: string, files: Record<string, Uint8Array>, as: Role = 'editor'): Promise<Batch> {
    const res = await t.request('/api/uploads', {
        method: 'POST', as,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ folder, files: Object.entries(files).map(([name, data]) => ({ name, size: data.length })) }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json() as Promise<Batch>;
}

function fileUrl(batch: Batch, name: string): string {
    return batch.files.find(f => f.name === name)!.uploadUrl;
}

function patch(url: string, offset: number, body: RequestInit['body'], as: Role = 'editor', extra: Record<string, string> = {}) {
    return t.request(url, {
        method: 'PATCH', as,
        headers: { ...TUS, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), ...extra },
        body,
        // needed for a streamed request body
        duplex: 'half',
    } as RequestInit & { as: Role });
}

async function head(url: string, as: Role = 'editor') {
    return t.request(url, { method: 'HEAD', as, headers: TUS });
}

async function uploadWhole(batch: Batch, files: Record<string, Uint8Array>) {
    for (const [name, data] of Object.entries(files)) {
        const res = await patch(fileUrl(batch, name), 0, data);
        expect(res.status).toBe(204);
    }
}

// A body that sends `data` and then fails, like a dropped connection.
function brokenStream(data: Uint8Array): ReadableStream<Uint8Array> {
    let sent = false;
    return new ReadableStream({
        pull(controller) {
            if (!sent) {
                sent = true;
                controller.enqueue(data);
            } else {
                controller.error(new Error('connection reset'));
            }
        },
    });
}

function sessionFiles(): Record<string, Uint8Array> {
    return {
        'TRACK01.m4a': randomBytes(1000),
        'TRACK09_10.m4a': randomBytes(700),
        'PRJDATA.ZDT': randomBytes(50),
    };
}

beforeAll(async () => {
    t = await createTestApp();
});
afterAll(async () => { await t.close(); });

beforeEach(() => {
    importSession.mockReset();
    // registers the folder like the real importer would
    importSession.mockImplementation(async (db: TestApp['db'], root: string, folder: string) => {
        await access(join(root, folder));
        const row = await db.insertInto('sessions').values({ folder, recordedAt: null, title: null })
            .onConflict(oc => oc.column('folder').doUpdateSet({ title: null }))
            .returning('id').executeTakeFirstOrThrow();
        await db.insertInto('tracks').values([
            { sessionId: row.id, file: 'TRACK01.m4a', channel: 1, name: importedTrackNames[0], position: 0 },
            { sessionId: row.id, file: 'TRACK09_10.m4a', channel: 9, channelCount: 2, name: importedTrackNames[1], position: 1 },
        ]).onConflict(oc => oc.doNothing()).execute();
        return { kind: 'created', sessionId: row.id, tracks: 2, markers: 0 };
    });
});

describe('upload flow', () => {
    it('uploads in chunks, resumes after a dropped connection and finishes into the session root', async () => {
        const folder = nextFolder();
        const files = sessionFiles();
        const batch = await createBatch(folder, files);
        expect(batch).toMatchObject({ folder, status: 'open', sessionId: null });
        expect(batch.files.map(f => [f.name, f.size, f.received])).toEqual([
            ['PRJDATA.ZDT', 50, 0], ['TRACK01.m4a', 1000, 0], ['TRACK09_10.m4a', 700, 0],
        ]);

        // tus creation with metadata leads to the declared file's URL
        const created = await t.request('/api/uploads/tus', {
            method: 'POST', as: 'editor',
            headers: { ...TUS, 'Upload-Length': '1000', 'Upload-Metadata': `batch ${b64(String(batch.id))},filename ${b64('TRACK01.m4a')},filetype ${b64('audio/mp4')}` },
        });
        expect(created.status).toBe(201);
        expect(created.headers.get('Tus-Resumable')).toBe('1.0.0');
        const url = created.headers.get('Location')!;
        expect(url).toBe(fileUrl(batch, 'TRACK01.m4a'));

        const data = files['TRACK01.m4a'];
        let res = await patch(url, 0, data.subarray(0, 300));
        expect(res.status).toBe(204);
        expect(res.headers.get('Upload-Offset')).toBe('300');

        // the next chunk is cut off after 200 bytes
        res = await patch(url, 300, brokenStream(data.subarray(300, 500)));
        expect(res.status).toBe(500);

        // HEAD tells the client where to continue
        res = await head(url);
        expect(res.status).toBe(200);
        expect(res.headers.get('Upload-Offset')).toBe('500');
        expect(res.headers.get('Upload-Length')).toBe('1000');
        expect(res.headers.get('Cache-Control')).toBe('no-store');

        // a client that retries at its old offset is told the real one
        res = await patch(url, 300, data.subarray(300));
        expect(res.status).toBe(409);
        expect(res.headers.get('Upload-Offset')).toBe('500');

        // a reopened page sees the progress
        const progress = await (await t.request(`/api/uploads/${batch.id}`, { as: 'editor' })).json() as Batch;
        expect(progress.files.find(f => f.name === 'TRACK01.m4a')!.received).toBe(500);
        // and the batch is offered for resuming
        const list = await (await t.request('/api/uploads', { as: 'editor' })).json() as { uploads: Batch[] };
        expect(list.uploads.map(u => u.id)).toContain(batch.id);

        res = await patch(url, 500, data.subarray(500, 800));
        expect(res.headers.get('Upload-Offset')).toBe('800');
        res = await patch(url, 800, data.subarray(800));
        expect(res.status).toBe(204);
        expect(res.headers.get('Upload-Offset')).toBe('1000');

        // the others in one PATCH each, straight to their URL (no creation request)
        const { 'TRACK01.m4a': _, ...rest } = files;
        await uploadWhole(batch, rest);

        res = await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' });
        expect(res.status, await res.clone().text()).toBe(200);
        const { sessionId } = await res.json() as { sessionId: number };

        // moved into place, byte for byte
        const target = join(t.deps.sessionRoot, folder);
        expect((await readdir(target)).sort()).toEqual(Object.keys(files).sort());
        for (const [name, bytes] of Object.entries(files))
            expect(Buffer.compare(await readFile(join(target, name)), Buffer.from(bytes)), name).toBe(0);
        expect(await exists(stagingDir(t.deps.uploadDir, batch.id))).toBe(false);

        expect(importSession).toHaveBeenCalledTimes(1);
        expect(importSession).toHaveBeenCalledWith(t.db, t.deps.sessionRoot, folder);
        const jobs = await t.db.selectFrom('jobs').selectAll().where('dedupeKey', '=', `analyze-session:${sessionId}`).execute();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({ type: 'analyze-session', payload: { sessionId }, priority: 10, status: 'queued' });

        const row = await t.db.selectFrom('uploads').selectAll().where('id', '=', batch.id).executeTakeFirstOrThrow();
        expect(row).toMatchObject({ status: 'finished', sessionId });
        expect(row.finishedAt).toBeInstanceOf(Date);

        // finishing again answers the same, without importing twice
        res = await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' });
        expect(await res.json()).toEqual({ sessionId });
        expect(importSession).toHaveBeenCalledTimes(1);
        expect(await t.db.selectFrom('jobs').select('id').where('dedupeKey', '=', `analyze-session:${sessionId}`).execute()).toHaveLength(1);

        // a client that kept the URL learns the file is complete; it is no longer writable
        res = await head(url);
        expect(res.headers.get('Upload-Offset')).toBe('1000');
        expect((await patch(url, 1000, new Uint8Array(0))).status).toBe(409);
        // and the batch is no longer offered for resuming
        const after = await (await t.request('/api/uploads', { as: 'editor' })).json() as { uploads: Batch[] };
        expect(after.uploads.map(u => u.id)).not.toContain(batch.id);
    });

    it('does not queue the analysis while no track is named as drums', async () => {
        importedTrackNames = ['1', '9/10'];
        try {
            const folder = nextFolder();
            const files = sessionFiles();
            const batch = await createBatch(folder, files);
            await uploadWhole(batch, files);
            const res = await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' });
            expect(res.status, await res.clone().text()).toBe(200);
            const { sessionId } = await res.json() as { sessionId: number };
            expect(await t.db.selectFrom('jobs').select('id').where('dedupeKey', '=', `analyze-session:${sessionId}`).execute()).toHaveLength(0);
        } finally {
            importedTrackNames = ['Kick', '9/10'];
        }
    });

    it('keeps what arrived when a real connection drops mid-chunk', async () => {
        const batch = await createBatch(nextFolder(), { 'TRACK01.m4a': randomBytes(200_000) });
        const url = batch.files[0].uploadUrl;
        const cookie = await t.cookie('editor');
        const server = serve({ fetch: t.app.fetch, port: 0, hostname: '127.0.0.1' });
        await new Promise(resolve => server.once('listening', resolve));
        const { port } = server.address() as AddressInfo;
        try {
            // announce 200 kB, send 64 kB, then drop the connection
            await new Promise<void>(resolve => {
                const req = httpRequest({
                    host: '127.0.0.1', port, path: url, method: 'PATCH',
                    headers: {
                        ...TUS, cookie, origin: 'http://localhost:8080',
                        'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0', 'Content-Length': '200000',
                    },
                });
                req.on('error', () => resolve());
                req.on('close', () => resolve());
                req.write(randomBytes(65536), () => setTimeout(() => req.destroy(), 100));
            });

            // the server notices shortly after; HEAD then reports the bytes it kept
            let offset = -1;
            for (let i = 0; i < 50; i++) {
                const res = await head(url);
                offset = Number(res.headers.get('Upload-Offset'));
                if (offset === 65536)
                    break;
                await new Promise(r => setTimeout(r, 20));
            }
            expect(offset).toBe(65536);
            // and a resumed PATCH is accepted (the lock was released)
            let res = await patch(url, 65536, randomBytes(1000));
            for (let i = 0; i < 50 && res.status === 423; i++) {
                await new Promise(r => setTimeout(r, 20));
                res = await patch(url, 65536, randomBytes(1000));
            }
            expect(res.status).toBe(204);
            expect(res.headers.get('Upload-Offset')).toBe('66536');
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });

    it('retries a finish whose import failed after the folder was moved', async () => {
        const folder = nextFolder();
        const files = sessionFiles();
        const batch = await createBatch(folder, files);
        await uploadWhole(batch, files);

        const real = importSession.getMockImplementation()!;
        importSession.mockImplementationOnce(async () => { throw new Error('db hiccup'); });
        let res = await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' });
        expect(res.status).toBe(500);
        // moved, but not finished yet
        expect(await exists(join(t.deps.sessionRoot, folder, 'TRACK01.m4a'))).toBe(true);
        expect((await t.db.selectFrom('uploads').select('status').where('id', '=', batch.id).executeTakeFirstOrThrow()).status).toBe('open');

        importSession.mockImplementation(real);
        res = await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' });
        expect(res.status).toBe(200);
        expect(importSession).toHaveBeenCalledTimes(2);
        expect((await t.db.selectFrom('uploads').select('status').where('id', '=', batch.id).executeTakeFirstOrThrow()).status).toBe('finished');
    });

    it('refuses to finish while files are incomplete', async () => {
        const files = sessionFiles();
        const batch = await createBatch(nextFolder(), files);
        await patch(fileUrl(batch, 'TRACK01.m4a'), 0, files['TRACK01.m4a']);
        await patch(fileUrl(batch, 'TRACK09_10.m4a'), 0, files['TRACK09_10.m4a'].subarray(0, 100));

        const res = await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
            error: 'some files are incomplete',
            incomplete: [
                { name: 'PRJDATA.ZDT', size: 50, received: 0 },
                { name: 'TRACK09_10.m4a', size: 700, received: 100 },
            ],
        });
        expect(importSession).not.toHaveBeenCalled();
        expect(await exists(join(t.deps.sessionRoot, batch.folder))).toBe(false);
    });

    it('refuses to finish when the session folder appeared meanwhile', async () => {
        const folder = nextFolder();
        const files = sessionFiles();
        const batch = await createBatch(folder, files);
        await uploadWhole(batch, files);
        // e.g. the same rehearsal copied onto the volume by hand
        await mkdir(join(t.deps.sessionRoot, folder), { recursive: true });
        await writeFile(join(t.deps.sessionRoot, folder, 'TRACK01.m4a'), 'other');

        const res = await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' });
        expect(res.status).toBe(409);
        expect(importSession).not.toHaveBeenCalled();
        // nothing touched: the other folder, and the staged upload (which can still be aborted)
        expect(await readFile(join(t.deps.sessionRoot, folder, 'TRACK01.m4a'), 'utf8')).toBe('other');
        const progress = await (await t.request(`/api/uploads/${batch.id}`, { as: 'editor' })).json() as Batch;
        expect(progress.status).toBe('open');
        expect(progress.files.every(f => f.received === f.size)).toBe(true);
    });

    it('aborts: deletes the staged files and stops accepting writes', async () => {
        const files = sessionFiles();
        const batch = await createBatch(nextFolder(), files);
        await patch(fileUrl(batch, 'TRACK01.m4a'), 0, files['TRACK01.m4a'].subarray(0, 10));
        expect(await exists(stagingDir(t.deps.uploadDir, batch.id))).toBe(true);

        let res = await t.request(`/api/uploads/${batch.id}`, { method: 'DELETE', as: 'editor' });
        expect(res.status).toBe(204);
        expect(await exists(stagingDir(t.deps.uploadDir, batch.id))).toBe(false);
        expect((await head(fileUrl(batch, 'TRACK01.m4a'))).status).toBe(404);
        expect((await patch(fileUrl(batch, 'TRACK01.m4a'), 10, new Uint8Array(5))).status).toBe(404);
        expect((await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' })).status).toBe(409);
        // again: still fine
        res = await t.request(`/api/uploads/${batch.id}`, { method: 'DELETE', as: 'editor' });
        expect(res.status).toBe(204);
        // the folder name is free for a new upload
        await createBatch(batch.folder, files);
    });

    it('cannot abort a finished upload', async () => {
        const files = sessionFiles();
        const batch = await createBatch(nextFolder(), files);
        await uploadWhole(batch, files);
        expect((await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'editor' })).status).toBe(200);
        expect((await t.request(`/api/uploads/${batch.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(409);
        expect(await exists(join(t.deps.sessionRoot, batch.folder, 'TRACK01.m4a'))).toBe(true);
    });

    it('tus termination discards one file so it can be sent again', async () => {
        const files = sessionFiles();
        const batch = await createBatch(nextFolder(), files);
        const url = fileUrl(batch, 'TRACK01.m4a');
        await patch(url, 0, files['TRACK01.m4a'].subarray(0, 400));
        expect((await t.request(url, { method: 'DELETE', as: 'editor', headers: TUS })).status).toBe(204);
        expect((await head(url)).headers.get('Upload-Offset')).toBe('0');
        expect((await patch(url, 0, files['TRACK01.m4a'])).status).toBe(204);
    });

    it('answers tus OPTIONS', async () => {
        const res = await t.request('/api/uploads/tus', { method: 'OPTIONS', as: 'editor' });
        expect(res.status).toBe(204);
        expect(res.headers.get('Tus-Version')).toBe('1.0.0');
        expect(res.headers.get('Tus-Extension')).toBe('creation,termination');
    });
});

describe('upload validation', () => {
    async function declare(body: unknown, as: Role = 'editor') {
        return t.request('/api/uploads', {
            method: 'POST', as,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    }
    const ok = [{ name: 'TRACK01.m4a', size: 10 }];

    it('checks the folder name and that the session does not exist yet', async () => {
        for (const folder of ['261206-104345', '../etc', '261206_10434', '', 42])
            expect((await declare({ folder, files: ok })).status, String(folder)).toBe(400);

        const onDisk = nextFolder();
        await mkdir(join(t.deps.sessionRoot, onDisk), { recursive: true });
        expect((await declare({ folder: onDisk, files: ok })).status).toBe(409);

        const inDb = nextFolder();
        await t.db.insertInto('sessions').values({ folder: inDb, recordedAt: null, title: null }).execute();
        expect((await declare({ folder: inDb, files: ok })).status).toBe(409);

        // one open upload per folder
        const busy = nextFolder();
        expect((await declare({ folder: busy, files: ok })).status).toBe(201);
        expect((await declare({ folder: busy, files: ok }, 'admin')).status).toBe(409);
    });

    it('checks the file list', async () => {
        const bad: unknown[] = [
            [],
            [{ name: '../TRACK01.m4a', size: 10 }],
            [{ name: 'TRACK01.exe', size: 10 }],
            [{ name: 'track01.m4a', size: 10 }],
            [{ name: 'TRACK01.m4a', size: 10 }, { name: 'TRACK01.m4a', size: 10 }],
            [{ name: 'TRACK01.m4a', size: 0 }],
            [{ name: 'TRACK01.m4a', size: 1.5 }],
            [{ name: 'TRACK01.m4a', size: 5 * 1024 ** 3 }],
            [{ name: 'TRACK01.m4a', size: '10' }],
            // nothing to play
            [{ name: 'PRJDATA.ZDT', size: 10 }],
        ];
        for (const files of bad)
            expect((await declare({ folder: nextFolder(), files })).status, JSON.stringify(files)).toBe(400);
        expect((await t.request('/api/uploads', { method: 'POST', as: 'editor', body: 'nope' })).status).toBe(400);

        const good = [
            { name: 'TRACK01.m4a', size: 10 }, { name: 'TRACK09_10.wav', size: 10 },
            { name: 'PRJDATA.ZDT', size: 10 }, { name: 'tracks.json', size: 10 },
        ];
        expect((await declare({ folder: nextFolder(), files: good })).status).toBe(201);
    });

    it('rejects tus uploads not declared in the batch or of a different size', async () => {
        const batch = await createBatch(nextFolder(), { 'TRACK01.m4a': randomBytes(100) });
        const create = (meta: string, length = '100') => t.request('/api/uploads/tus', {
            method: 'POST', as: 'editor', headers: { ...TUS, 'Upload-Length': length, 'Upload-Metadata': meta },
        });
        expect((await create(`batch ${b64(String(batch.id))},filename ${b64('TRACK02.m4a')}`)).status).toBe(400);
        expect((await create(`batch ${b64(String(batch.id))},filename ${b64('TRACK01.m4a')}`, '101')).status).toBe(400);
        expect((await create(`filename ${b64('TRACK01.m4a')}`)).status).toBe(400);
        expect((await create(`batch ${b64('999999')},filename ${b64('TRACK01.m4a')}`)).status).toBe(404);
        expect((await create(`batch ${b64(String(batch.id))},filename ${b64('TRACK01.m4a')}`, '')).status).toBe(400);

        // a PATCH can't go past the declared length
        const url = batch.files[0].uploadUrl;
        expect((await patch(url, 0, randomBytes(101))).status).toBe(400);
        expect((await head(url)).headers.get('Upload-Offset')).toBe('0');
        // also when the body is streamed without a Content-Length
        expect((await patch(url, 0, brokenStream(randomBytes(150)))).status).toBe(400);
        expect((await head(url)).headers.get('Upload-Offset')).toBe('0');
    });

    it('speaks tus 1.0.0 only, with the right content type', async () => {
        const batch = await createBatch(nextFolder(), { 'TRACK01.m4a': randomBytes(100) });
        const url = batch.files[0].uploadUrl;
        const res = await t.request(url, { method: 'HEAD', as: 'editor' });
        expect(res.status).toBe(412);
        expect(res.headers.get('Tus-Version')).toBe('1.0.0');
        expect((await patch(url, 0, randomBytes(10), 'editor', { 'Content-Type': 'application/octet-stream' })).status).toBe(415);
        expect((await t.request(url, {
            method: 'PATCH', as: 'editor',
            headers: { ...TUS, 'Content-Type': 'application/offset+octet-stream' }, body: randomBytes(10),
        })).status).toBe(400);
    });

    it('only lets the creator see and write an upload', async () => {
        const files = { 'TRACK01.m4a': randomBytes(100) };
        const batch = await createBatch(nextFolder(), files);
        const url = batch.files[0].uploadUrl;
        // admin passes the role check but is not the owner
        expect((await t.request(`/api/uploads/${batch.id}`, { as: 'admin' })).status).toBe(404);
        expect((await head(url, 'admin')).status).toBe(404);
        expect((await patch(url, 0, files['TRACK01.m4a'], 'admin')).status).toBe(404);
        expect((await t.request(url, { method: 'DELETE', as: 'admin', headers: TUS })).status).toBe(404);
        expect((await t.request(`/api/uploads/${batch.id}/finish`, { method: 'POST', as: 'admin' })).status).toBe(404);
        expect((await t.request(`/api/uploads/${batch.id}`, { method: 'DELETE', as: 'admin' })).status).toBe(404);
        const list = await (await t.request('/api/uploads', { as: 'admin' })).json() as { uploads: Batch[] };
        expect(list.uploads.map(u => u.id)).not.toContain(batch.id);
        expect((await head(url)).headers.get('Upload-Offset')).toBe('0');
    });

    it('needs the editor role for everything', async () => {
        const batch = await createBatch(nextFolder(), { 'TRACK01.m4a': randomBytes(100) });
        const url = batch.files[0].uploadUrl;
        const calls: [string, RequestInit][] = [
            ['/api/uploads', { method: 'GET' }],
            ['/api/uploads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ folder: nextFolder(), files: [{ name: 'TRACK01.m4a', size: 1 }] }) }],
            [`/api/uploads/${batch.id}`, { method: 'GET' }],
            [`/api/uploads/${batch.id}/finish`, { method: 'POST' }],
            [`/api/uploads/${batch.id}`, { method: 'DELETE' }],
            ['/api/uploads/tus', { method: 'OPTIONS' }],
            ['/api/uploads/tus', { method: 'POST', headers: { ...TUS, 'Upload-Length': '100', 'Upload-Metadata': `batch ${b64(String(batch.id))},filename ${b64('TRACK01.m4a')}` } }],
            [url, { method: 'HEAD', headers: TUS }],
            [url, { method: 'PATCH', headers: { ...TUS, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0' }, body: randomBytes(10) }],
            [url, { method: 'DELETE', headers: TUS }],
        ];
        for (const [path, init] of calls) {
            const what = `${init.method} ${path}`;
            expect((await t.request(path, init)).status, what).toBe(401);
            expect((await t.request(path, { ...init, as: 'listener' })).status, what).toBe(403);
        }
        expect((await head(url)).headers.get('Upload-Offset')).toBe('0');
    });
});

describe('stale upload cleanup', () => {
    it('aborts batches untouched for a week and removes orphaned staging directories', async () => {
        const files = { 'TRACK01.m4a': randomBytes(100) };
        const stale = await createBatch(nextFolder(), files);
        const fresh = await createBatch(nextFolder(), files);
        await t.db.updateTable('uploads').set({ updatedAt: sql<Date>`now() - interval '8 days'` }).where('id', '=', stale.id).execute();
        // e.g. left behind by a crash during abort
        const orphan = join(t.deps.uploadDir, '987654');
        await mkdir(join(orphan, '261206_000000'), { recursive: true });

        const aborted = await cleanupStaleUploads(t.db, t.deps.uploadDir);
        expect(aborted).toContain(stale.id);
        expect(aborted).not.toContain(fresh.id);
        expect(await exists(stagingDir(t.deps.uploadDir, stale.id))).toBe(false);
        expect(await exists(stagingDir(t.deps.uploadDir, fresh.id))).toBe(true);
        expect(await exists(orphan)).toBe(false);
        const statuses = await t.db.selectFrom('uploads').select(['id', 'status']).where('id', 'in', [stale.id, fresh.id]).orderBy('id').execute();
        expect(statuses).toEqual([{ id: stale.id, status: 'aborted' }, { id: fresh.id, status: 'open' }]);
    });

    it('copes with a missing upload directory', async () => {
        expect(await cleanupStaleUploads(t.db, join(t.dir, 'nowhere'))).toEqual([]);
    });
});
