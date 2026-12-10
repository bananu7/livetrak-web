import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';
import { createTestDb } from '../test/db.js';
import { queueMissingRegionTempo, queueRegionTempo } from './regionTempo.js';

describe('region tempo jobs', () => {
    let db: Kysely<Database>;
    let older: number;
    let newer: number;
    let measured: number;

    beforeAll(async () => {
        db = await createTestDb();
        const [s1, s2] = (await db.insertInto('sessions')
            .values([{ folder: '250101_100000' }, { folder: '260101_100000' }])
            .returning('id').execute()).map(r => r.id);
        [older, measured, newer] = (await db.insertInto('regions').values([
            { sessionId: s1, startSeconds: 0, endSeconds: 60, source: 'manual' },
            { sessionId: s2, startSeconds: 0, endSeconds: 60, source: 'auto' },
            { sessionId: s2, startSeconds: 60, endSeconds: 120, source: 'manual' },
        ]).returning('id').execute()).map(r => r.id);
        await db.insertInto('analysis').values({ sessionId: s2, regionId: measured, kind: 'tempo', data: '{"bpm":120}' }).execute();
    });
    afterAll(async () => { await db.destroy(); });

    const jobs = () => db.selectFrom('jobs').select(['type', 'payload', 'priority', 'dedupeKey']).orderBy('id').execute();

    it('queues one region, once while it is pending', async () => {
        expect(await queueRegionTempo(db, newer)).toBe(true);
        expect(await queueRegionTempo(db, newer)).toBe(false);
        expect(await jobs()).toEqual([
            { type: 'region-tempo', payload: { regionId: newer }, priority: 20, dedupeKey: `region-tempo:${newer}` },
        ]);
    });

    it('backfills regions without a tempo, filtered by folder', async () => {
        expect(await queueMissingRegionTempo(db, ['250101_100000'])).toEqual({ queued: 1, alreadyQueued: 0 });
        expect(await queueMissingRegionTempo(db)).toEqual({ queued: 0, alreadyQueued: 2 });
        expect((await jobs()).map(j => j.payload)).toEqual([{ regionId: newer }, { regionId: older }]);
    });
});
