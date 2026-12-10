import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../db/schema.js';
import { createTestDb } from '../test/db.js';
import { sessionBeatMaps } from './beatMaps.js';

describe('sessionBeatMaps', () => {
    let db: Kysely<Database>;
    let mapped: number, unmapped: number, blank: number;

    beforeAll(async () => {
        db = await createTestDb();
        [mapped, unmapped, blank] = (await db.insertInto('sessions')
            .values([{ folder: 'a' }, { folder: 'b' }, { folder: 'c' }])
            .returning('id').execute()).map(r => r.id) as [number, number, number];
        await db.insertInto('analysis').values([
            { sessionId: mapped, kind: 'beats', data: JSON.stringify({ beats: [2, 1, 'x', 3] }) },
            { sessionId: blank, kind: 'beats', data: '{}' },
            // not beat maps: another kind, and a region's old tempo row
            { sessionId: unmapped, kind: 'peaks-overview', data: JSON.stringify({ beats: [9] }) },
        ]).execute();
    });
    afterAll(async () => { await db.destroy(); });

    it('gives the beats of the sessions that have a map, sorted', async () => {
        const maps = await sessionBeatMaps(db, [mapped, unmapped, blank]);
        expect([...maps.keys()].sort()).toEqual([mapped, blank].sort());
        expect([...maps.get(mapped)!]).toEqual([1, 2, 3]);
        // analysed, no beats found: an empty map, not a missing one
        expect([...maps.get(blank)!]).toEqual([]);
        expect((await sessionBeatMaps(db, [])).size).toBe(0);
        expect((await sessionBeatMaps(db, [unmapped])).size).toBe(0);
    });

    it('keeps a parsed map until the worker rewrites the row', async () => {
        const first = (await sessionBeatMaps(db, [mapped])).get(mapped)!;
        // the same version of the row: served from memory, the very same array
        expect((await sessionBeatMaps(db, [mapped])).get(mapped)).toBe(first);
        // data changed behind its back without a new created_at (the worker never does this): still the kept one
        await db.updateTable('analysis').set({ data: JSON.stringify({ beats: [7, 8] }) }).where('sessionId', '=', mapped).execute();
        expect((await sessionBeatMaps(db, [mapped])).get(mapped)).toBe(first);
        // the worker's upsert sets created_at = now(): read again
        await sql`
            update analysis set data = ${JSON.stringify({ beats: [4, 5] })}::jsonb, created_at = now() + interval '1 second'
             where session_id = ${mapped}`.execute(db);
        expect([...(await sessionBeatMaps(db, [mapped])).get(mapped)!]).toEqual([4, 5]);
    });

    it('does not share maps between databases', async () => {
        const other = await createTestDb();
        try {
            const { id } = await other.insertInto('sessions').values({ folder: 'a' }).returning('id').executeTakeFirstOrThrow();
            await other.insertInto('analysis').values({ sessionId: id, kind: 'beats', data: JSON.stringify({ beats: [42] }) }).execute();
            expect([...(await sessionBeatMaps(other, [id])).get(id)!]).toEqual([42]);
        } finally {
            await other.destroy();
        }
    });
});
