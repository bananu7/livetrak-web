import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';
import { createTestDb } from '../test/db.js';
import { queueAnalysis } from './backfill.js';

describe('queueAnalysis', () => {
    let db: Kysely<Database>;
    let ids: number[];

    beforeAll(async () => {
        db = await createTestDb();
        ids = (await db.insertInto('sessions')
            .values([{ folder: '240101_100000' }, { folder: '250101_100000' }, { folder: '260101_100000' }, { folder: '230101_100000' }])
            .returning('id').execute()).map(r => r.id);
        await db.insertInto('analysis').values({ sessionId: ids[0], kind: 'analysis-run', data: '{}' }).execute();
        // the first three have a drum track; the last only default names
        await db.insertInto('tracks').values([
            ...ids.slice(0, 3).map(sessionId => ({ sessionId, file: 'TRACK01.m4a', channel: 1, name: 'OH L', position: 0 })),
            { sessionId: ids[3], file: 'TRACK01.m4a', channel: 1, name: '1', position: 0 },
            { sessionId: ids[3], file: 'TRACK02.m4a', channel: 2, name: 'Bas K', position: 1 },
        ]).execute();
    });
    afterAll(async () => { await db.destroy(); });

    const jobs = () => db.selectFrom('jobs').select(['type', 'payload', 'priority', 'dedupeKey']).orderBy('id').execute();

    it('queues unanalysed sessions with drums, newest first, below uploads', async () => {
        expect(await queueAnalysis(db)).toEqual({ queued: 2, alreadyQueued: 0, done: 1, noDrums: 1 });
        expect(await jobs()).toEqual([
            { type: 'analyze-session', payload: { sessionId: ids[2] }, priority: 0, dedupeKey: `analyze-session:${ids[2]}` },
            { type: 'analyze-session', payload: { sessionId: ids[1] }, priority: 0, dedupeKey: `analyze-session:${ids[1]}` },
        ]);
    });

    it('does not queue twice, and --force includes analysed sessions', async () => {
        expect(await queueAnalysis(db)).toEqual({ queued: 0, alreadyQueued: 2, done: 1, noDrums: 1 });
        expect(await queueAnalysis(db, { force: true, folders: ['240101_100000'] })).toEqual({ queued: 1, alreadyQueued: 0, done: 0, noDrums: 0 });
    });

    it('queues a session without drums only when asked to', async () => {
        expect(await queueAnalysis(db, { folders: ['230101_100000'] })).toEqual({ queued: 0, alreadyQueued: 0, done: 0, noDrums: 1 });
        expect(await queueAnalysis(db, { folders: ['230101_100000'], withoutDrums: true })).toEqual({ queued: 1, alreadyQueued: 0, done: 0, noDrums: 0 });
    });
});
