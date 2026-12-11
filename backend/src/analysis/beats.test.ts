import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';
import { createTestDb } from '../test/db.js';
import { MIN_BEATS, regionBpm, regionTempo } from './beats.js';

// one frame of the tracker that wrote the first beat maps: 512 samples at 22.05 kHz
const FRAME = 512 / 22050;

describe('regionBpm', () => {
    let db: Kysely<Database>;
    let mapped: number;
    let unmapped: number;

    beforeAll(async () => {
        db = await createTestDb();
        [mapped, unmapped] = (await db.insertInto('sessions')
            .values([{ folder: '261206_104345' }, { folder: '251206_104345' }])
            .returning('id').execute()).map(r => r.id) as [number, number];
        // 0-100 s at 120 BPM; a pause; 130-250 s at 90 BPM, with one beat missed
        // at 190 s and a double at 200 s; four lone beats from 400 s; 500-600 s
        // at 132.5 BPM as the worker's tracker writes it, in steps of a frame
        const beats = [
            ...Array.from({ length: 200 }, (_, i) => i * 0.5),
            ...Array.from({ length: 180 }, (_, i) => 130 + i / 1.5).filter(t => Math.abs(t - 190) > 0.01),
            200.2,
            400, 401, 402, 403,
            ...Array.from({ length: 220 }, (_, i) => 500 + Math.round(i * 60 / 132.5 / FRAME) * FRAME),
        ].sort((a, b) => a - b);
        await db.insertInto('analysis').values({ sessionId: mapped, kind: 'beats', data: JSON.stringify({ beats }) }).execute();
    });
    afterAll(async () => { await db.destroy(); });

    const bpm = async (sessionId: number, startSeconds: number, endSeconds: number, oldTempo?: unknown) => {
        const { id } = await db.insertInto('regions')
            .values({ sessionId, startSeconds, endSeconds, source: 'manual' })
            .returning('id').executeTakeFirstOrThrow();
        if (oldTempo !== undefined)
            await db.insertInto('analysis').values({ sessionId, regionId: id, kind: 'tempo', data: JSON.stringify(oldTempo) }).execute();
        const row = await db.selectFrom('regions as r').select(regionBpm('r').as('bpm')).where('r.id', '=', id).executeTakeFirstOrThrow();
        return row.bpm;
    };

    it('is 60 / the usual beat interval inside the bounds', async () => {
        expect(await bpm(mapped, 0, 100)).toBe(120);
        expect(await bpm(mapped, 20.1, 60.3)).toBe(120);
        expect(await bpm(mapped, 130, 180)).toBe(90);
        // the missed beat (twice as long) and the two parts of the doubled one (0.3 and 0.7 of
        // a beat) are too far from the usual interval to count
        expect(await bpm(mapped, 130, 250)).toBe(90);
    });

    it('is not stuck on the steps the beat times come in', async () => {
        // every interval is 19 or 20 frames, so 60 / the median is 136.05 or 129.25 and nothing between
        const measured = await bpm(mapped, 500, 600);
        expect(measured).toBeGreaterThan(132.3);
        expect(measured).toBeLessThan(132.7);
        expect(await bpm(mapped, 520, 560)).toBeCloseTo(132.5, 0);
    });

    it('follows the bounds: each half of a split, and a region across a pause', async () => {
        expect(await bpm(mapped, 130, 180)).toBe(90);
        expect(await bpm(mapped, 180, 250)).toBe(90);
        // 0-250 s holds both songs: it reads as the one with more beats (and one stray
        // interval of the other that happens to be near enough: 120.04)
        expect(await bpm(mapped, 0, 250)).toBeCloseTo(120, 1);
        expect(await bpm(mapped, 90, 250)).toBe(90);
    });

    it(`is null with fewer than ${MIN_BEATS} beats`, async () => {
        expect(await bpm(mapped, 300, 350)).toBeNull();     // nobody plays
        expect(await bpm(mapped, 399, 410)).toBeNull();     // four beats
        expect(await bpm(mapped, 0, 2.2)).toBe(120);        // five
        expect(await bpm(mapped, 0, 1.9)).toBeNull();
    });

    it('ignores an old tempo row once the session has a beat map', async () => {
        expect(await bpm(mapped, 300, 350, { bpm: 77, beats: [] })).toBeNull();
        expect(await bpm(mapped, 0, 50, { bpm: 77, beats: [] })).toBe(120);
    });

    it('falls back to the old per-region tempo row in a session without a beat map', async () => {
        expect(await bpm(unmapped, 0, 100)).toBeNull();
        expect(await bpm(unmapped, 100, 200, { bpm: 101.33, beats: [100.5] })).toBe(101.33);
        expect(await bpm(unmapped, 200, 300, { bpm: 0, beats: [] })).toBeNull();   // the worker's "no tempo"
    });

    it('copes with a beat map that holds no usable beats', async () => {
        for (const data of ['{}', '{"beats":"nope"}', '{"beats":[]}']) {
            const { id } = await db.insertInto('sessions').values({ folder: `x${data.length}` }).returning('id').executeTakeFirstOrThrow();
            await db.insertInto('analysis').values({ sessionId: id, kind: 'beats', data }).execute();
            expect(await bpm(id, 0, 100, { bpm: 99 })).toBeNull();
        }
    });
});

describe('regionTempo', () => {
    const region = { startSeconds: 10, endSeconds: 20, bpm: 120 };

    it('takes the beats inside the bounds from the beat map, start included, end excluded', () => {
        expect(regionTempo(region, { beats: [9.99, 10, 15, 19.99, 20, 25] }, { beats: [1, 2] }))
            .toEqual({ bpm: 120, beats: [10, 15, 19.99] });
    });

    it('reads the map defensively', () => {
        expect(regionTempo(region, { beats: [15, 'x', null, 12, Infinity] }, null)).toEqual({ bpm: 120, beats: [12, 15] });
        expect(regionTempo({ ...region, bpm: null }, {}, { beats: [11] })).toEqual({ bpm: null, beats: [] });
        expect(regionTempo({ ...region, bpm: 0 }, { beats: 'nope' }, null)).toEqual({ bpm: null, beats: [] });
    });

    it('uses the old tempo row only when there is no beat map', () => {
        expect(regionTempo({ ...region, bpm: 98.5 }, null, { bpm: 98.5, beats: [12, 11] })).toEqual({ bpm: 98.5, beats: [11, 12] });
        expect(regionTempo({ ...region, bpm: null }, null, null)).toEqual({ bpm: null, beats: [] });
        expect(regionTempo({ ...region, bpm: null }, undefined, undefined)).toEqual({ bpm: null, beats: [] });
    });
});
