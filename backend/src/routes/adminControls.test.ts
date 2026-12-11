// The worker page's writes (routes/admin.ts, analysis/control.ts).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { BulkResponse, JobsOverview, SessionJobResponse, SessionWorkerDetail } from '../api/types.js';
import { MANUAL_PRIORITY, WORKER_VERSIONS } from '../analysis/control.js';
import { createApp } from '../app.js';
import { claim, enqueue, fail } from '../db/jobs.js';
import { migrateToLatest } from '../db/migrate.js';
import { cleanupOrphanSongFiles } from '../songFiles.js';
import { createTestApp, type TestApp } from '../test/app.js';
import { cleanupStaleUploads } from '../upload/batches.js';

// every column of every job, with what the JSON of a timestamp can't carry
const allJobs = (t: TestApp) => t.db.selectFrom('jobs').selectAll()
    .select(sql<boolean>`run_after = 'infinity'`.as('held'))
    .select(sql<string>`run_after::text`.as('runAfterText'))
    .orderBy('id').execute();
const jobRow = async (t: TestApp, id: number) => (await allJobs(t)).find(j => j.id === id);
const hold = (t: TestApp, id: number) => t.db.updateTable('jobs').set({ runAfter: 'infinity' }).where('id', '=', id).execute();

type Fixture = { folder: string, drums?: boolean, analysed?: number, beats?: number, fingerprints?: boolean, regions?: number };
async function addSession(t: TestApp, f: Fixture): Promise<number> {
    const { id } = await t.db.insertInto('sessions').values({ folder: f.folder }).returning('id').executeTakeFirstOrThrow();
    await t.db.insertInto('tracks').values([
        { sessionId: id, file: 'TRACK01.m4a', channel: 1, name: f.drums === false ? '1' : 'Kick', position: 0 },
        { sessionId: id, file: 'TRACK02.m4a', channel: 2, name: 'Bass', position: 1 },
    ]).execute();
    if (f.analysed !== undefined)
        await t.db.insertInto('analysis').values({ sessionId: id, kind: 'analysis-run', version: f.analysed, data: '{}' }).execute();
    if (f.beats !== undefined)
        await t.db.insertInto('analysis').values({ sessionId: id, kind: 'beats', version: f.beats, data: '{"beats":[]}' }).execute();
    if (f.fingerprints)
        await t.db.insertInto('sessionFingerprints').values({
            sessionId: id, kind: 'chroma', version: 1, params: '{}', source: '[]', dimensions: 0, windowCount: 0,
            vectors: new Uint8Array(0), levelDb: new Uint8Array(0), valid: new Uint8Array(0), trackLevelDb: new Uint8Array(0), seconds: null,
        }).execute();
    for (let i = 0; i < (f.regions ?? 0); i++)
        await t.db.insertInto('regions').values({ sessionId: id, startSeconds: i * 100, endSeconds: i * 100 + 90, source: 'auto' }).execute();
    return id;
}

const post = (t: TestApp, path: string, body: unknown, as: 'admin' | 'editor' | 'listener' = 'admin') =>
    t.request(path, { method: 'POST', as, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('the worker controls are for admins', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('answers 401 without a session and 403 to an editor, and writes nothing', async () => {
        const session = await addSession(t, { folder: '260101_100000' });
        const held = (await enqueue(t.db, 'analyze-session', { sessionId: session }, { dedupeKey: `analyze-session:${session}` }))!;
        await hold(t, held);
        const failed = (await enqueue(t.db, 'other', {}, { maxAttempts: 1 }))!;
        await fail(t.db, (await claim(t.db, 'w1', ['other']))!.id, 'boom');
        const before = await allJobs(t);

        const calls: [string, string, unknown?][] = [
            ['GET', `/api/admin/sessions/${session}/worker`],
            ['POST', `/api/admin/sessions/${session}/jobs`, { type: 'analyze-session' }],
            ['POST', '/api/admin/jobs/bulk', { action: 'release' }],
            ['POST', '/api/admin/jobs/bulk', { action: 'hold' }],
            ['POST', '/api/admin/jobs/bulk', { action: 'analyze', scope: 'all' }],
            ['POST', '/api/admin/jobs/bulk', { action: 'identify', scope: 'all' }],
            ['POST', `/api/admin/jobs/${held}/release`],
            ['POST', `/api/admin/jobs/${held}/hold`],
            ['POST', `/api/admin/jobs/${failed}/retry`],
            ['DELETE', `/api/admin/jobs/${held}`],
        ];
        for (const [method, path, body] of calls) {
            const init = { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) };
            expect((await t.request(path, init)).status, `${method} ${path}`).toBe(401);
            expect((await t.request(path, { ...init, as: 'editor' })).status, `${method} ${path}`).toBe(403);
            expect((await t.request(path, { ...init, as: 'listener' })).status, `${method} ${path}`).toBe(403);
        }
        expect(await allJobs(t)).toEqual(before);
    });
});

describe('starting up', () => {
    it('migrating and starting the app queues, releases, holds and deletes nothing', async () => {
        const t = await createTestApp();
        try {
            expect(await allJobs(t)).toEqual([]);
            // the queue as production has it: held jobs, a ready one, a failed one, a running one
            const session = await addSession(t, { folder: '260101_100000', regions: 2 });
            const other = await addSession(t, { folder: '260102_100000', analysed: 1, fingerprints: true, regions: 1 });
            await hold(t, (await enqueue(t.db, 'analyze-session', { sessionId: session }, { dedupeKey: `analyze-session:${session}` }))!);
            await hold(t, (await enqueue(t.db, 'identify-session', { sessionId: other }, { dedupeKey: `identify-session:${other}` }))!);
            await enqueue(t.db, 'failing', {}, { maxAttempts: 1 });
            await fail(t.db, (await claim(t.db, 'w1', ['failing']))!.id, 'boom');
            await enqueue(t.db, 'running', {});
            await claim(t.db, 'w1', ['running']);
            await enqueue(t.db, 'group-unnamed', {}, { dedupeKey: 'group-unnamed' });
            const before = await allJobs(t);
            expect(before).toHaveLength(5);

            // what main.ts does: migrate, build the app, the hourly cleanups; then people read pages
            expect(await migrateToLatest(t.db)).toEqual([]);
            const app = createApp(t.deps);
            await cleanupStaleUploads(t.db, t.deps.uploadDir);
            await cleanupOrphanSongFiles(t.db, t.deps.songFilesDir!);
            expect((await app.request('http://localhost:8080/healthz')).status).toBe(200);
            for (const path of ['/api/admin/jobs', `/api/admin/sessions/${session}/worker`, '/api/sessions', `/api/sessions/${session}`, '/api/suggestions', '/api/me'])
                expect((await t.request(path, { as: 'admin' })).status, path).toBe(200);

            expect(await allJobs(t)).toEqual(before);
        } finally {
            await t.close();
        }
    });
});

describe('GET /api/admin/jobs: sessions', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('gives every session its state and its job, and what the bulk runs would do', async () => {
        const fresh = await addSession(t, { folder: '260104_100000' });
        const old = await addSession(t, { folder: '260103_100000', analysed: WORKER_VERSIONS.run - 1, beats: 1, fingerprints: true, regions: 3 });
        const current = await addSession(t, { folder: '260102_100000', analysed: WORKER_VERSIONS.run, beats: WORKER_VERSIONS.beats, regions: 2 });
        const noDrums = await addSession(t, { folder: '260101_100000', drums: false });
        // of `old`'s regions: one take, one rejected, one open with a known suggestion
        const song = await t.db.insertInto('songs').values({ title: 'Song' }).returning('id').executeTakeFirstOrThrow();
        const regions = await t.db.selectFrom('regions').select('id').where('sessionId', '=', old).orderBy('id').execute();
        const user = await t.db.selectFrom('users').select('id').executeTakeFirst()
            ?? await t.db.insertInto('users').values({ id: 'u9', name: 'x', email: 'x@example.com' }).returning('id').executeTakeFirstOrThrow();
        await t.db.updateTable('regions').set({ songId: song.id, confirmedAt: new Date(), confirmedBy: user.id }).where('id', '=', regions[0]!.id).execute();
        await t.db.updateTable('regions').set({ rejectedAt: new Date(), rejectedBy: user.id }).where('id', '=', regions[1]!.id).execute();
        await t.db.insertInto('regionSuggestions').values({
            regionId: regions[2]!.id, songId: song.id, confidence: 0.99, minConfidence: 0.98, windowCount: 10, startSeconds: 200,
            endSeconds: 290, identifier: 'chroma-knn', identifierVersion: 1, thresholdsVersion: 1, trainingAsOf: new Date(),
        }).execute();

        const held = (await enqueue(t.db, 'analyze-session', { sessionId: fresh }, { dedupeKey: `analyze-session:${fresh}` }))!;
        await hold(t, held);
        const failed = (await enqueue(t.db, 'identify-session', { sessionId: current }, { maxAttempts: 1 }))!;
        await fail(t.db, (await claim(t.db, 'w1', ['identify-session']))!.id, 'no such file');
        const running = (await enqueue(t.db, 'analyze-session', { sessionId: old }, { dedupeKey: `analyze-session:${old}` }))!;
        await claim(t.db, 'w1', ['analyze-session']);
        // a job about no session, and one whose payload is not an id
        await enqueue(t.db, 'group-unnamed', {});
        await enqueue(t.db, 'analyze-session', { sessionId: 1.5 });

        const res = await t.request('/api/admin/jobs', { as: 'admin' });
        expect(res.status).toBe(200);
        const body = await res.json() as JobsOverview;

        expect(body.versions).toEqual(WORKER_VERSIONS);
        expect(body.sessions.map(s => s.id)).toEqual([fresh, old, current, noDrums]);
        expect(body.sessions[0]).toMatchObject({
            folder: '260104_100000', trackCount: 2, drumTracks: 1, analysis: null, beats: null, fingerprints: null,
            regions: { confirmed: 0, open: 0, suggested: 0 },
            jobs: [{ id: held, type: 'analyze-session', state: 'held', attempts: 0, lastError: null }],
        });
        expect(body.sessions[1]).toMatchObject({
            analysis: { version: WORKER_VERSIONS.run - 1, current: false }, beats: { version: 1, current: false },
            regions: { confirmed: 1, open: 1, suggested: 1 },
            jobs: [{ id: running, state: 'running', attempts: 1 }],
        });
        expect(Date.parse(body.sessions[1]!.fingerprints!.at)).not.toBeNaN();
        expect(Date.parse(body.sessions[1]!.jobs[0]!.lockedAt!)).not.toBeNaN();
        expect(body.sessions[2]).toMatchObject({
            analysis: { version: WORKER_VERSIONS.run, current: true }, beats: { current: true }, fingerprints: null,
            regions: { confirmed: 0, open: 2, suggested: 0 },
            jobs: [{ id: failed, type: 'identify-session', state: 'failed', lastError: 'no such file' }],
        });
        expect(body.sessions[3]).toMatchObject({ drumTracks: 0, jobs: [] });

        expect(body.counts).toEqual(expect.arrayContaining([
            { type: 'analyze-session', status: 'queued', count: 2, held: 1 },
            { type: 'analyze-session', status: 'running', count: 1, held: 0 },
            { type: 'identify-session', status: 'failed', count: 1, held: 0 },
        ]));
        expect(Date.parse(body.oldestReadyAt!)).toBeLessThanOrEqual(Date.parse(body.now));
        expect(body.plans.analyze.unanalysed).toEqual({ queue: 0, release: 1, alreadyQueued: 0, running: 0, noDrums: 1, noRegions: 0, done: 2 });
        expect(body.plans.analyzeWithoutDrums.unanalysed).toMatchObject({ queue: 1, noDrums: 0 });
        expect(body.plans.analyze.outdated).toMatchObject({ queue: 0, running: 1, done: 3 });
        expect(body.plans.analyze.all).toMatchObject({ queue: 1, release: 1, running: 1, noDrums: 1 });
        expect(body.plans.identify.missing).toMatchObject({ queue: 1, done: 1, noRegions: 2 });
        expect(body.plans.identify.all).toMatchObject({ queue: 2, noRegions: 2 });

        const one = await t.request(`/api/admin/sessions/${old}/worker`, { as: 'admin' });
        expect(one.status).toBe(200);
        expect(await one.json() as SessionWorkerDetail).toMatchObject({ versions: WORKER_VERSIONS, session: body.sessions[1] });
        expect((await t.request('/api/admin/sessions/99999/worker', { as: 'admin' })).status).toBe(404);
        expect((await t.request('/api/admin/sessions/x/worker', { as: 'admin' })).status).toBe(400);
    });

    it('has no oldest ready job when everything queued is held', async () => {
        await t.db.updateTable('jobs').set({ runAfter: 'infinity' }).where('status', '=', 'queued').execute();
        const body = await (await t.request('/api/admin/jobs', { as: 'admin' })).json() as JobsOverview;
        expect(body.oldestReadyAt).toBeNull();
    });
});

describe('POST /api/admin/sessions/:id/jobs', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });
    beforeEach(async () => { await t.db.deleteFrom('jobs').execute(); });

    const trigger = async (id: number, body: unknown) => {
        const res = await post(t, `/api/admin/sessions/${id}/jobs`, body);
        expect(res.status).toBe(200);
        return await res.json() as SessionJobResponse;
    };

    it('queues the analysis ahead of everything, once', async () => {
        const id = await addSession(t, { folder: '260201_100000' });
        const first = await trigger(id, { type: 'analyze-session' });
        expect(first.result).toBe('queued');
        expect(await jobRow(t, first.jobId!)).toMatchObject({
            type: 'analyze-session', payload: { sessionId: id }, status: 'queued', priority: MANUAL_PRIORITY,
            dedupeKey: `analyze-session:${id}`, held: false,
        });
        expect(await trigger(id, { type: 'analyze-session' })).toEqual({ result: 'already queued', jobId: first.jobId });
        expect(await allJobs(t)).toHaveLength(1);
        // the worker would take it now
        expect((await claim(t.db, 'w1', ['analyze-session']))!.id).toBe(first.jobId);
        expect(await trigger(id, { type: 'analyze-session', force: true })).toEqual({ result: 'running', jobId: first.jobId });
        expect(await allJobs(t)).toHaveLength(1);
    });

    it('releases the held job instead of queueing a second one', async () => {
        const id = await addSession(t, { folder: '260202_100000' });
        const other = await addSession(t, { folder: '260203_100000' });
        const held = (await enqueue(t.db, 'analyze-session', { sessionId: id }, { dedupeKey: `analyze-session:${id}` }))!;
        const otherHeld = (await enqueue(t.db, 'analyze-session', { sessionId: other }, { dedupeKey: `analyze-session:${other}` }))!;
        await hold(t, held);
        await hold(t, otherHeld);
        expect(await claim(t.db, 'w1', ['analyze-session'])).toBeNull();
        const otherBefore = await jobRow(t, otherHeld);

        expect(await trigger(id, { type: 'analyze-session' })).toEqual({ result: 'released', jobId: held });
        expect(await jobRow(t, held)).toMatchObject({ status: 'queued', held: false, priority: MANUAL_PRIORITY, attempts: 0 });
        expect(await jobRow(t, otherHeld)).toEqual(otherBefore);
        expect(await allJobs(t)).toHaveLength(2);
        expect((await claim(t.db, 'w1', ['analyze-session']))!.id).toBe(held);
    });

    it('brings a job that waits for its retry forward', async () => {
        const id = await addSession(t, { folder: '260204_100000' });
        const jobId = (await enqueue(t.db, 'analyze-session', { sessionId: id }, { dedupeKey: `analyze-session:${id}` }))!;
        await fail(t.db, (await claim(t.db, 'w1', ['analyze-session']))!.id, 'boom');
        expect(await claim(t.db, 'w1', ['analyze-session'])).toBeNull();
        expect(await trigger(id, { type: 'analyze-session' })).toEqual({ result: 'released', jobId });
        // the attempt it used still counts
        expect(await claim(t.db, 'w1', ['analyze-session'])).toMatchObject({ id: jobId, attempts: 2 });
    });

    it('does not queue a session without drums, or an analysed one, unless told to', async () => {
        const noDrums = await addSession(t, { folder: '260205_100000', drums: false });
        const analysed = await addSession(t, { folder: '260206_100000', analysed: 4 });
        expect(await trigger(noDrums, { type: 'analyze-session' })).toEqual({ result: 'no drums', jobId: null });
        expect(await trigger(analysed, { type: 'analyze-session' })).toEqual({ result: 'already analysed', jobId: null });
        expect(await allJobs(t)).toEqual([]);
        expect((await trigger(noDrums, { type: 'analyze-session', withoutDrums: true })).result).toBe('queued');
        expect((await trigger(analysed, { type: 'analyze-session', force: true })).result).toBe('queued');
        expect((await allJobs(t)).map(j => j.payload)).toEqual([{ sessionId: noDrums }, { sessionId: analysed }]);
    });

    it('queues the identification, again only with force', async () => {
        const fresh = await addSession(t, { folder: '260207_100000' });
        const done = await addSession(t, { folder: '260208_100000', fingerprints: true });
        const first = await trigger(fresh, { type: 'identify-session' });
        expect(first.result).toBe('queued');
        expect(await jobRow(t, first.jobId!)).toMatchObject({
            type: 'identify-session', payload: { sessionId: fresh }, priority: MANUAL_PRIORITY, dedupeKey: `identify-session:${fresh}`,
        });
        expect(await trigger(done, { type: 'identify-session' })).toEqual({ result: 'already identified', jobId: null });
        expect((await trigger(done, { type: 'identify-session', force: true })).result).toBe('queued');
        // a held analysis of the same session is another type's job: left held
        const analysis = (await enqueue(t.db, 'analyze-session', { sessionId: fresh }, { dedupeKey: `analyze-session:${fresh}` }))!;
        await hold(t, analysis);
        expect((await trigger(fresh, { type: 'identify-session' })).result).toBe('already queued');
        expect(await jobRow(t, analysis)).toMatchObject({ held: true });
    });

    it('says running while the worker identifies (the job has given its dedupe key up), and releases the next one', async () => {
        const id = await addSession(t, { folder: '260209_100000', fingerprints: true });
        const running = (await enqueue(t.db, 'identify-session', { sessionId: id }, { dedupeKey: `identify-session:${id}` }))!;
        await claim(t.db, 'w1', ['identify-session']);
        await t.db.updateTable('jobs').set({ dedupeKey: null }).where('id', '=', running).execute();
        const before = await jobRow(t, running);
        expect(await trigger(id, { type: 'identify-session', force: true })).toEqual({ result: 'running', jobId: running });
        expect(await allJobs(t)).toEqual([before]);

        const next = (await enqueue(t.db, 'identify-session', { sessionId: id }, { dedupeKey: `identify-session:${id}` }))!;
        await hold(t, next);
        expect(await trigger(id, { type: 'identify-session' })).toEqual({ result: 'released', jobId: next });
        expect(await jobRow(t, running)).toEqual(before);
    });

    it('answers 404 for an unknown session and 400 for a bad request', async () => {
        const id = await addSession(t, { folder: '260210_100000' });
        expect((await post(t, '/api/admin/sessions/99999/jobs', { type: 'analyze-session' })).status).toBe(404);
        for (const body of [{}, { type: 'group-unnamed' }, { type: 'analyze-session', force: 'yes' }, { type: 'analyze-session', priority: 99 },
            { type: 'identify-session', withoutDrums: true }, []])
            expect((await post(t, `/api/admin/sessions/${id}/jobs`, body)).status, JSON.stringify(body)).toBe(400);
        expect((await post(t, '/api/admin/sessions/x/jobs', { type: 'analyze-session' })).status).toBe(400);
        expect(await allJobs(t)).toEqual([]);
    });
});

describe('POST /api/admin/jobs/bulk', () => {
    let t: TestApp;
    let ids: { fresh: number, held: number, old: number, current: number, noDrums: number, running: number };
    beforeAll(async () => {
        t = await createTestApp();
        ids = {
            // newest folder first is the order they are queued in
            fresh: await addSession(t, { folder: '260306_100000' }),
            held: await addSession(t, { folder: '260305_100000' }),
            old: await addSession(t, { folder: '260304_100000', analysed: WORKER_VERSIONS.run - 1, beats: 1, fingerprints: true, regions: 2 }),
            current: await addSession(t, { folder: '260303_100000', analysed: WORKER_VERSIONS.run, beats: WORKER_VERSIONS.beats, regions: 1 }),
            noDrums: await addSession(t, { folder: '260302_100000', drums: false }),
            running: await addSession(t, { folder: '260301_100000' }),
        };
    });
    afterAll(async () => { await t.close(); });
    beforeEach(async () => { await t.db.deleteFrom('jobs').execute(); });

    const bulk = async (body: unknown) => {
        const res = await post(t, '/api/admin/jobs/bulk', body);
        expect(res.status, JSON.stringify(body)).toBe(200);
        return await res.json() as BulkResponse;
    };
    const analysis = (sessionId: number) => enqueue(t.db, 'analyze-session', { sessionId }, { dedupeKey: `analyze-session:${sessionId}` });
    // a held job for `held`, a running one for `running`
    async function heldAndRunning() {
        const running = (await analysis(ids.running))!;
        await claim(t.db, 'w1', ['analyze-session']);
        const held = (await analysis(ids.held))!;
        await hold(t, held);
        return { held, running };
    }

    it('analyze, unanalysed: queues the sessions that have no job, releases the held one, leaves the running one', async () => {
        const jobs = await heldAndRunning();
        const runningBefore = await jobRow(t, jobs.running);
        expect(await bulk({ action: 'analyze', scope: 'unanalysed' })).toEqual({
            action: 'analyze', queue: 1, release: 1, alreadyQueued: 0, running: 1, noDrums: 1, noRegions: 0, done: 2,
        });
        expect(await jobRow(t, jobs.running)).toEqual(runningBefore);
        expect(await jobRow(t, jobs.held)).toMatchObject({ status: 'queued', held: false, priority: 0 });
        const queued = (await allJobs(t)).filter(j => j.status === 'queued');
        expect(queued.map(j => j.payload)).toEqual([{ sessionId: ids.held }, { sessionId: ids.fresh }]);
        expect(queued[1]).toMatchObject({ type: 'analyze-session', priority: 0, dedupeKey: `analyze-session:${ids.fresh}`, held: false });
        // again: nothing left to do
        expect(await bulk({ action: 'analyze', scope: 'unanalysed' })).toMatchObject({ queue: 0, release: 0, alreadyQueued: 2, running: 1 });
        expect(await allJobs(t)).toHaveLength(3);
    });

    it('analyze: without drums, outdated, and all, newest session first', async () => {
        expect(await bulk({ action: 'analyze', scope: 'unanalysed', withoutDrums: true })).toMatchObject({ queue: 4, noDrums: 0, done: 2 });
        expect((await allJobs(t)).map(j => (j.payload as { sessionId: number }).sessionId))
            .toEqual([ids.fresh, ids.held, ids.noDrums, ids.running]);
        await t.db.deleteFrom('jobs').execute();

        expect(await bulk({ action: 'analyze', scope: 'outdated' })).toMatchObject({ queue: 1, done: 5 });
        expect((await allJobs(t)).map(j => j.payload)).toEqual([{ sessionId: ids.old }]);
        await t.db.deleteFrom('jobs').execute();

        expect(await bulk({ action: 'analyze', scope: 'all' })).toMatchObject({ queue: 5, noDrums: 1, done: 0 });
        expect(await allJobs(t)).toHaveLength(5);
    });

    it('identify: sessions with regions, without fingerprints unless all', async () => {
        expect(await bulk({ action: 'identify', scope: 'missing' })).toEqual({
            action: 'identify', queue: 1, release: 0, alreadyQueued: 0, running: 0, noDrums: 0, noRegions: 4, done: 1,
        });
        expect(await allJobs(t)).toMatchObject([
            { type: 'identify-session', payload: { sessionId: ids.current }, priority: 0, dedupeKey: `identify-session:${ids.current}`, held: false },
        ]);
        await hold(t, (await allJobs(t))[0]!.id);
        expect(await bulk({ action: 'identify', scope: 'all' })).toMatchObject({ queue: 1, release: 1, noRegions: 4, done: 0 });
        expect((await allJobs(t)).map(j => [j.payload, j.held])).toEqual([[{ sessionId: ids.current }, false], [{ sessionId: ids.old }, false]]);
    });

    it('release: all held jobs, those of one type, or the first few in the order the worker takes them', async () => {
        const a = (await analysis(ids.fresh))!, b = (await analysis(ids.held))!, c = (await analysis(ids.old))!;
        const urgent = (await enqueue(t.db, 'analyze-session', { sessionId: ids.current }, { priority: 10 }))!;
        const identify = (await enqueue(t.db, 'identify-session', { sessionId: ids.old }))!;
        const ready = (await enqueue(t.db, 'identify-session', { sessionId: ids.current }))!;
        for (const id of [a, b, c, urgent, identify])
            await hold(t, id);
        const running = (await enqueue(t.db, 'group-unnamed', {}))!;
        await claim(t.db, 'w1', ['group-unnamed']);
        const untouched = [await jobRow(t, ready), await jobRow(t, running)];
        const heldIds = async () => (await allJobs(t)).filter(j => j.held).map(j => j.id);

        expect(await bulk({ action: 'release', limit: 2 })).toEqual({ action: 'release', released: 2 });
        expect(await heldIds()).toEqual([b, c, identify]);
        expect(await bulk({ action: 'release', type: 'identify-session' })).toEqual({ action: 'release', released: 1 });
        expect(await heldIds()).toEqual([b, c]);
        expect(await bulk({ action: 'release', type: 'analyze-session', limit: 1 })).toEqual({ action: 'release', released: 1 });
        expect(await heldIds()).toEqual([c]);
        expect(await bulk({ action: 'release' })).toEqual({ action: 'release', released: 1 });
        expect(await bulk({ action: 'release' })).toEqual({ action: 'release', released: 0 });
        expect([await jobRow(t, ready), await jobRow(t, running)]).toEqual(untouched);
        // priorities are as they were
        expect((await allJobs(t)).map(j => j.priority)).toEqual([0, 0, 0, 10, 0, 0, 0]);
        // and the worker takes them: the urgent one first
        expect((await claim(t.db, 'w2', ['analyze-session']))!.id).toBe(urgent);
    });

    it('hold: every queued job, or one type; never a running one', async () => {
        const a = (await analysis(ids.fresh))!;
        const identify = (await enqueue(t.db, 'identify-session', { sessionId: ids.old }))!;
        const running = (await analysis(ids.running))!;
        await t.db.updateTable('jobs').set({ priority: 5 }).where('id', '=', running).execute();
        expect((await claim(t.db, 'w1', ['analyze-session']))!.id).toBe(running);
        const failed = (await enqueue(t.db, 'failing', {}, { maxAttempts: 1 }))!;
        await fail(t.db, (await claim(t.db, 'w1', ['failing']))!.id, 'boom');
        const before = [await jobRow(t, running), await jobRow(t, failed)];

        expect(await bulk({ action: 'hold', type: 'identify-session' })).toEqual({ action: 'hold', held: 1 });
        expect(await jobRow(t, identify)).toMatchObject({ status: 'queued', held: true });
        expect(await jobRow(t, a)).toMatchObject({ status: 'queued', held: false });
        expect(await bulk({ action: 'hold' })).toEqual({ action: 'hold', held: 1 });
        expect(await bulk({ action: 'hold' })).toEqual({ action: 'hold', held: 0 });
        expect(await jobRow(t, a)).toMatchObject({ status: 'queued', held: true });
        expect([await jobRow(t, running), await jobRow(t, failed)]).toEqual(before);
        expect(await claim(t.db, 'w2', ['analyze-session', 'identify-session'])).toBeNull();
    });

    it('answers 400 for a bad request and writes nothing', async () => {
        await heldAndRunning();
        const before = await allJobs(t);
        for (const body of [{}, { action: 'delete' }, { action: 'release', limit: 0 }, { action: 'release', limit: 1.5 }, { action: 'release', type: 7 },
            { action: 'hold', limit: 3 }, { action: 'analyze' }, { action: 'analyze', scope: 'missing' }, { action: 'analyze', scope: 'all', force: true },
            { action: 'identify', scope: 'outdated' }, { action: 'identify', scope: 'all', withoutDrums: true }, 'release'])
            expect((await post(t, '/api/admin/jobs/bulk', body)).status, JSON.stringify(body)).toBe(400);
        expect(await allJobs(t)).toEqual(before);
    });
});

describe('one job: release, hold, retry, cancel', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });
    beforeEach(async () => { await t.db.deleteFrom('jobs').execute(); });

    const act = (id: number, action: 'release' | 'hold' | 'retry' | 'cancel') => action === 'cancel'
        ? t.request(`/api/admin/jobs/${id}`, { method: 'DELETE', as: 'admin' })
        : t.request(`/api/admin/jobs/${id}/${action}`, { method: 'POST', as: 'admin' });
    const ok = async (id: number, action: 'release' | 'hold' | 'retry' | 'cancel') => {
        const res = await act(id, action);
        expect(res.status).toBe(200);
        return (await res.json() as { result: string }).result;
    };
    const refused = async (id: number, action: 'release' | 'hold' | 'retry' | 'cancel') => {
        const res = await act(id, action);
        expect(res.status).toBe(409);
        return (await res.json() as { error: string }).error;
    };

    it('holds a queued job and releases it again', async () => {
        const id = (await enqueue(t.db, 'analyze-session', { sessionId: 1 }, { priority: 3 }))!;
        expect(await refused(id, 'release')).toMatch(/ready already/);
        expect(await ok(id, 'hold')).toBe('held');
        expect(await jobRow(t, id)).toMatchObject({ status: 'queued', held: true, priority: 3 });
        expect(await claim(t.db, 'w1', ['analyze-session'])).toBeNull();
        expect(await refused(id, 'hold')).toMatch(/held already/);
        expect(await ok(id, 'release')).toBe('released');
        expect(await jobRow(t, id)).toMatchObject({ status: 'queued', held: false, priority: 3, attempts: 0 });
        expect((await claim(t.db, 'w1', ['analyze-session']))!.id).toBe(id);
    });

    it('retries a failed job from its first attempt', async () => {
        const id = (await enqueue(t.db, 'analyze-session', { sessionId: 1 }, { maxAttempts: 1, dedupeKey: 'analyze-session:1' }))!;
        expect(await refused(id, 'retry')).toMatch(/only a failed job/);
        await fail(t.db, (await claim(t.db, 'w1', ['analyze-session']))!.id, 'boom');
        expect(await jobRow(t, id)).toMatchObject({ status: 'failed', attempts: 1 });
        expect(await refused(id, 'release')).toMatch(/failed already/);
        expect(await refused(id, 'hold')).toMatch(/failed already/);
        expect(await refused(id, 'cancel')).toMatch(/failed already/);

        expect(await ok(id, 'retry')).toBe('queued again');
        // the error of the attempt that failed stays until the job succeeds
        expect(await jobRow(t, id)).toMatchObject({
            status: 'queued', attempts: 0, maxAttempts: 1, finishedAt: null, lockedBy: null, lockedAt: null, held: false,
            lastError: 'boom', dedupeKey: 'analyze-session:1',
        });
        expect(await claim(t.db, 'w1', ['analyze-session'])).toMatchObject({ id, attempts: 1 });
    });

    it('does not retry a failed job when a newer one for the same thing is queued', async () => {
        const id = (await enqueue(t.db, 'analyze-session', { sessionId: 1 }, { maxAttempts: 1, dedupeKey: 'analyze-session:1' }))!;
        await fail(t.db, (await claim(t.db, 'w1', ['analyze-session']))!.id, 'boom');
        const newer = (await enqueue(t.db, 'analyze-session', { sessionId: 1 }, { dedupeKey: 'analyze-session:1' }))!;
        const before = await allJobs(t);
        expect(await refused(id, 'retry')).toMatch(/newer job/);
        expect(await allJobs(t)).toEqual(before);
        expect(newer).not.toBe(id);
    });

    it('cancels a queued job, held or not', async () => {
        const ready = (await enqueue(t.db, 'analyze-session', { sessionId: 1 }))!;
        const held = (await enqueue(t.db, 'analyze-session', { sessionId: 2 }))!;
        const kept = (await enqueue(t.db, 'analyze-session', { sessionId: 3 }))!;
        await hold(t, held);
        expect(await ok(ready, 'cancel')).toBe('cancelled');
        expect(await ok(held, 'cancel')).toBe('cancelled');
        expect((await allJobs(t)).map(j => j.id)).toEqual([kept]);
        expect((await act(ready, 'cancel')).status).toBe(404);
    });

    it('never touches a running job', async () => {
        const id = (await enqueue(t.db, 'analyze-session', { sessionId: 1 }, { dedupeKey: 'analyze-session:1' }))!;
        await claim(t.db, 'w1', ['analyze-session']);
        const before = await jobRow(t, id);
        expect(before).toMatchObject({ status: 'running', lockedBy: 'w1' });
        for (const action of ['release', 'hold', 'retry', 'cancel'] as const)
            expect(await refused(id, action), action).toMatch(/running job is left to the worker/);
        expect(await allJobs(t)).toEqual([before]);
    });

    it('answers 404 for an unknown job and 400 for a bad id', async () => {
        for (const action of ['release', 'hold', 'retry', 'cancel'] as const) {
            expect((await act(99999, action)).status).toBe(404);
            expect((await t.request(action === 'cancel' ? '/api/admin/jobs/x' : `/api/admin/jobs/x/${action}`,
                { method: action === 'cancel' ? 'DELETE' : 'POST', as: 'admin' })).status).toBe(400);
        }
    });
});

describe('the controls and what people confirmed', () => {
    it('write to the jobs table only', async () => {
        const t = await createTestApp();
        try {
            const id = await addSession(t, { folder: '260401_100000', analysed: 1, beats: 1, fingerprints: true, regions: 3 });
            const song = await t.db.insertInto('songs').values({ title: 'Song' }).returning('id').executeTakeFirstOrThrow();
            const regions = await t.db.selectFrom('regions').select('id').orderBy('id').execute();
            await t.cookie('admin');
            const user = await t.db.selectFrom('users').select('id').executeTakeFirstOrThrow();
            await t.db.updateTable('regions').set({ songId: song.id, confirmedAt: new Date(), confirmedBy: user.id }).where('id', '=', regions[0]!.id).execute();
            await t.db.updateTable('regions').set({ rejectedAt: new Date(), rejectedBy: user.id }).where('id', '=', regions[1]!.id).execute();
            await t.db.insertInto('regionSuggestions').values({
                regionId: regions[2]!.id, songId: song.id, confidence: 0.99, minConfidence: 0.98, windowCount: 10, startSeconds: 200,
                endSeconds: 290, identifier: 'chroma-knn', identifierVersion: 1, thresholdsVersion: 1, trainingAsOf: new Date(),
            }).execute();
            const snapshot = async () => ({
                sessions: await t.db.selectFrom('sessions').selectAll().execute(),
                regions: await t.db.selectFrom('regions').selectAll().orderBy('id').execute(),
                songs: await t.db.selectFrom('songs').selectAll().execute(),
                suggestions: await t.db.selectFrom('regionSuggestions').selectAll().execute(),
                analysis: await t.db.selectFrom('analysis').selectAll().orderBy('id').execute(),
                fingerprints: await t.db.selectFrom('sessionFingerprints').select(['sessionId', 'computedAt']).execute(),
                tracks: await t.db.selectFrom('tracks').selectAll().orderBy('id').execute(),
            });
            const before = await snapshot();

            const job = await (await post(t, `/api/admin/sessions/${id}/jobs`, { type: 'analyze-session', force: true })).json() as SessionJobResponse;
            expect(job.result).toBe('queued');
            await post(t, `/api/admin/sessions/${id}/jobs`, { type: 'identify-session', force: true });
            for (const body of [{ action: 'hold' }, { action: 'release' }, { action: 'analyze', scope: 'all' }, { action: 'identify', scope: 'all' }])
                expect((await post(t, '/api/admin/jobs/bulk', body)).status).toBe(200);
            expect((await t.request(`/api/admin/jobs/${job.jobId}/hold`, { method: 'POST', as: 'admin' })).status).toBe(200);
            expect((await t.request(`/api/admin/jobs/${job.jobId}/release`, { method: 'POST', as: 'admin' })).status).toBe(200);
            expect((await t.request(`/api/admin/jobs/${job.jobId}`, { method: 'DELETE', as: 'admin' })).status).toBe(200);

            expect(await snapshot()).toEqual(before);
            expect(await allJobs(t)).toHaveLength(1);
        } finally {
            await t.close();
        }
    });
});
