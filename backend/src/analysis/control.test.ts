import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { SessionJob, SessionWorkerState } from '../api/types.js';
import type { Database } from '../db/schema.js';
import { createTestDb } from '../test/db.js';
import { isOutdated, planAnalyze, planIdentify, plans, sessionStates, WORKER_VERSIONS } from './control.js';

describe('WORKER_VERSIONS', () => {
    it("are the worker's RUN_VERSION and BEATS_VERSION", async () => {
        const source = await readFile(new URL('../../../worker/livetrak_worker/jobs.py', import.meta.url), 'utf8');
        const constant = (name: string) => Number(new RegExp(`^${name} = (\\d+)$`, 'm').exec(source)?.[1]);
        expect(WORKER_VERSIONS).toEqual({ run: constant('RUN_VERSION'), beats: constant('BEATS_VERSION') });
    });
});

let nextId = 1;
function state(over: Partial<SessionWorkerState> = {}): SessionWorkerState {
    const id = nextId++;
    return {
        id, folder: `26010${id}_100000`, title: null, recordedAt: null, trackCount: 4, drumTracks: 2,
        analysis: null, beats: null, fingerprints: null, regions: { confirmed: 0, open: 0, suggested: 0 }, jobs: [],
        ...over,
    };
}
const job = (type: SessionJob['type'], jobState: SessionJob['state'], id = 100 + nextId++): SessionJob =>
    ({ id, type, state: jobState, attempts: 0, maxAttempts: 3, lastError: null, lockedAt: null });
const analysed = (version = WORKER_VERSIONS.run, beats: number | null = WORKER_VERSIONS.beats) => ({
    analysis: { version, at: '2026-12-01T10:00:00.000Z', current: version >= WORKER_VERSIONS.run },
    beats: beats === null ? null : { version: beats, current: beats >= WORKER_VERSIONS.beats },
});

describe('planAnalyze', () => {
    const held = job('analyze-session', 'held');
    const waiting = job('analyze-session', 'waiting');
    const states = [
        state(),                                                        // 0 new: queue
        state({ jobs: [held] }),                                        // 1 held: release
        state({ jobs: [waiting] }),                                     // 2 waiting for a retry: release
        state({ jobs: [job('analyze-session', 'queued')] }),            // 3 already queued
        state({ jobs: [job('analyze-session', 'running')] }),           // 4 running
        state({ drumTracks: 0 }),                                       // 5 no drums
        state({ jobs: [job('analyze-session', 'failed')] }),            // 6 failed before: queue again
        state({ jobs: [job('identify-session', 'held')] }),             // 7 another type's job doesn't count: queue
        state(analysed()),                                              // 8 analysed, current
        state(analysed(WORKER_VERSIONS.run - 1)),                       // 9 analysed by an older version
        state(analysed(WORKER_VERSIONS.run, null)),                     // 10 analysed, no beat map
        state({ ...analysed(), jobs: [job('analyze-session', 'held')] }), // 11 analysed, a held re-run
    ];

    it('unanalysed: queues what has no job, releases what is held, leaves the analysed alone', () => {
        const p = planAnalyze(states, 'unanalysed');
        expect(p.plan).toEqual({ queue: 3, release: 2, alreadyQueued: 1, running: 1, noDrums: 1, noRegions: 0, done: 4 });
        expect(p.queue).toEqual([states[0]!.id, states[6]!.id, states[7]!.id]);
        expect(p.release).toEqual([held.id, waiting.id]);
    });

    it('counts sessions without drums in when asked to', () => {
        const p = planAnalyze(states, 'unanalysed', true);
        expect(p.plan).toMatchObject({ queue: 4, noDrums: 0 });
        expect(p.queue).toContain(states[5]!.id);
    });

    it('outdated: only sessions analysed by an older analysis or beat map, or without a beat map', () => {
        expect(states.map(isOutdated)).toEqual([false, false, false, false, false, false, false, false, false, true, true, false]);
        const p = planAnalyze(states, 'outdated');
        expect(p.plan).toEqual({ queue: 2, release: 0, alreadyQueued: 0, running: 0, noDrums: 0, noRegions: 0, done: 10 });
        expect(p.queue).toEqual([states[9]!.id, states[10]!.id]);
    });

    it('all: every session, the analysed ones too', () => {
        const p = planAnalyze(states, 'all');
        expect(p.plan).toEqual({ queue: 6, release: 3, alreadyQueued: 1, running: 1, noDrums: 1, noRegions: 0, done: 0 });
    });
});

describe('planIdentify', () => {
    const held = job('identify-session', 'held');
    const regions = { confirmed: 1, open: 2, suggested: 0 };
    const states = [
        state({ regions }),                                                         // queue
        state({ regions, jobs: [held] }),                                           // release
        state({ regions, jobs: [job('identify-session', 'running')] }),             // running
        state({ regions, jobs: [job('analyze-session', 'queued')] }),               // queue (another type's job)
        state({ regions, fingerprints: { at: '2026-12-01T10:00:00.000Z' } }),       // has fingerprints
        state(),                                                                    // no regions
        state({ regions: { confirmed: 0, open: 0, suggested: 0 }, fingerprints: { at: '2026-12-01T10:00:00.000Z' } }),
    ];

    it('missing: sessions with regions and no fingerprints', () => {
        const p = planIdentify(states, 'missing');
        expect(p.plan).toEqual({ queue: 2, release: 1, alreadyQueued: 0, running: 1, noDrums: 0, noRegions: 2, done: 1 });
        expect(p.release).toEqual([held.id]);
    });

    it('all: also the ones that have fingerprints', () => {
        expect(planIdentify(states, 'all').plan).toEqual({ queue: 3, release: 1, alreadyQueued: 0, running: 1, noDrums: 0, noRegions: 2, done: 0 });
    });
});

// The overview reads every session's state on each refresh of the worker page.
describe('sessionStates with 200 sessions', () => {
    let db: Kysely<Database>;
    const N = 200;

    beforeAll(async () => {
        db = await createTestDb();
        const folder = (i: number) => `24${String(1 + Math.floor(i / 28) % 12).padStart(2, '0')}${String(1 + i % 28).padStart(2, '0')}_1${String(i).padStart(5, '0')}`;
        const ids = (await db.insertInto('sessions').values(Array.from({ length: N }, (_, i) => ({ folder: folder(i) })))
            .returning('id').execute()).map(r => r.id);
        const song = await db.insertInto('songs').values({ title: 'Song' }).returning('id').executeTakeFirstOrThrow();
        const user = await db.insertInto('users').values({ id: 'u1', name: 'Tester', email: 'tester@example.com', username: 'tester' })
            .returning('id').executeTakeFirstOrThrow();
        const names = ['Kick', 'Snare', 'OH L', 'OH R', 'Bass', 'Guitar', 'Vocal', 'Vocal 2', 'Keys', 'Sax', 'Room', 'Master'];
        await db.insertInto('tracks').values(ids.flatMap(sessionId => names.map((name, i) => (
            { sessionId, file: `TRACK${String(i + 1).padStart(2, '0')}.m4a`, channel: i + 1, name, position: i })))).execute();
        // three quarters analysed (with peaks rows per track, as the worker leaves them), half fingerprinted
        const analysedIds = ids.filter((_, i) => i % 4 !== 0);
        await db.insertInto('analysis').values(analysedIds.flatMap(sessionId => [
            { sessionId, kind: 'analysis-run', version: 4, data: '{}' },
            { sessionId, kind: 'beats', version: 2, data: JSON.stringify({ beats: Array.from({ length: 2000 }, (_, i) => i / 2) }) },
        ])).execute();
        await db.insertInto('sessionFingerprints').values(ids.filter((_, i) => i % 2 === 0).map(sessionId => ({
            sessionId, kind: 'chroma', version: 1, params: '{}', source: '[]', dimensions: 12, windowCount: 1800,
            vectors: new Uint8Array(1800 * 12 * 4), levelDb: new Uint8Array(1800 * 4), valid: new Uint8Array(1800),
            trackLevelDb: new Uint8Array(0), seconds: null,
        }))).execute();
        // 12 regions each: 4 takes, 7 open (3 of them with a suggestion), 1 rejected
        const regionIds = (await db.insertInto('regions').values(analysedIds.flatMap(sessionId => Array.from({ length: 12 }, (_, i) => ({
            sessionId, startSeconds: i * 300, endSeconds: i * 300 + 240, source: 'auto' as const,
            songId: i < 4 ? song.id : null,
            confirmedAt: i < 4 ? new Date() : null, confirmedBy: i < 4 ? user.id : null,
            rejectedAt: i === 11 ? new Date() : null,
        })))).returning(['id', 'songId', 'rejectedAt']).execute());
        const open = regionIds.filter(r => r.songId === null && r.rejectedAt === null);
        await db.insertInto('regionSuggestions').values(open.filter((_, i) => i % 7 < 3).map(r => ({
            regionId: r.id, songId: song.id, confidence: 0.99, minConfidence: 0.98, windowCount: 10,
            startSeconds: 0, endSeconds: 240, identifier: 'chroma-knn', identifierVersion: 1, thresholdsVersion: 1,
            trainingAsOf: new Date(),
        }))).execute();
        // a held analysis for the unanalysed quarter, and a long history of finished jobs
        const unanalysed = ids.filter((_, i) => i % 4 === 0);
        await db.insertInto('jobs').values(unanalysed.map(sessionId => ({
            type: 'analyze-session', payload: JSON.stringify({ sessionId }), dedupeKey: `analyze-session:${sessionId}`, runAfter: 'infinity',
        }))).execute();
        await db.insertInto('jobs').values(Array.from({ length: 3000 }, (_, i) => ({
            type: i % 2 ? 'identify-session' : 'analyze-session', payload: JSON.stringify({ sessionId: ids[i % N] }),
            status: 'done' as const, finishedAt: new Date(),
        }))).execute();
    }, 60_000);
    afterAll(async () => { await db.destroy(); });

    it('reads them all in three queries, fast enough to poll', async () => {
        await sessionStates(db);    // warm up
        const runs = 5;
        const started = performance.now();
        let states: SessionWorkerState[] = [];
        for (let i = 0; i < runs; i++)
            states = await sessionStates(db);
        const ms = (performance.now() - started) / runs;
        console.log(`sessionStates: ${N} sessions, 2400 tracks, 1800 regions, 3050 jobs: ${ms.toFixed(1)} ms on PGlite`);

        expect(states).toHaveLength(N);
        expect(states.map(s => s.folder)).toEqual(states.map(s => s.folder).sort().reverse());
        expect(states.every(s => s.trackCount === 12 && s.drumTracks === 4)).toBe(true);
        const done = states.filter(s => s.analysis !== null);
        expect(done).toHaveLength(150);
        expect(done.every(s => s.analysis!.current && s.beats!.current)).toBe(true);
        expect(done.every(s => s.regions.confirmed === 4 && s.regions.open === 7 && s.regions.suggested === 3)).toBe(true);
        expect(states.filter(s => s.fingerprints !== null)).toHaveLength(100);
        // finished jobs don't show; the held ones do
        expect(states.filter(s => s.jobs.length > 0)).toHaveLength(50);
        expect(states.flatMap(s => s.jobs).every(j => j.type === 'analyze-session' && j.state === 'held')).toBe(true);
        expect(plans(states).analyze.unanalysed).toMatchObject({ queue: 0, release: 50, done: 150 });
        // generous: it is about 25 ms here; a regression to a query per session would be far over
        expect(ms).toBeLessThan(1000);
    });

    it('reads one session alone', async () => {
        const all = await sessionStates(db);
        expect(await sessionStates(db, all[7]!.id)).toEqual([all[7]]);
        expect(await sessionStates(db, 999_999)).toEqual([]);
    });
});
