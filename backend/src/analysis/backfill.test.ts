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
            .values([{ folder: '240101_100000' }, { folder: '250101_100000' }, { folder: '260101_100000' }])
            .returning('id').execute()).map(r => r.id);
        await db.insertInto('analysis').values({ sessionId: ids[0], kind: 'analysis-run', data: '{}' }).execute();
    });
    afterAll(async () => { await db.destroy(); });

    const jobs = () => db.selectFrom('jobs').select(['type', 'payload', 'priority', 'dedupeKey']).orderBy('id').execute();

    it('queues unanalysed sessions, newest first, below uploads', async () => {
        expect(await queueAnalysis(db)).toEqual({ queued: 2, alreadyQueued: 0, done: 1 });
        expect(await jobs()).toEqual([
            { type: 'analyze-session', payload: { sessionId: ids[2] }, priority: 0, dedupeKey: `analyze-session:${ids[2]}` },
            { type: 'analyze-session', payload: { sessionId: ids[1] }, priority: 0, dedupeKey: `analyze-session:${ids[1]}` },
        ]);
    });

    it('does not queue twice, and --force includes analysed sessions', async () => {
        expect(await queueAnalysis(db)).toEqual({ queued: 0, alreadyQueued: 2, done: 1 });
        expect(await queueAnalysis(db, { force: true, folders: ['240101_100000'] })).toEqual({ queued: 1, alreadyQueued: 0, done: 0 });
    });
});
