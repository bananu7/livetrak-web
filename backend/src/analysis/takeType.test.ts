import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { TakeType } from '../api/types.js';
import { regionQuery } from '../db/regions.js';
import type { Database } from '../db/schema.js';
import { getSong, songQuery } from '../db/songs.js';
import { createTestDb } from '../test/db.js';
import { FALSE_START_SECONDS, FULL_TAKE_RATIO, MIN_CONFIRMED_TAKES, songLengths } from './takeType.js';

// a take's length in seconds; `c` marks a confirmed one
type Take = number | { c: number };

describe('take type', () => {
    let db: Kysely<Database>;
    let sessionId: number;
    let n = 0;

    beforeAll(async () => {
        db = await createTestDb();
        sessionId = (await db.insertInto('sessions').values({ folder: '261206_104345' }).returning('id').executeTakeFirstOrThrow()).id;
    });
    afterAll(async () => { await db.destroy(); });

    const region = async (songId: number | null, seconds: number, extra: object = {}) => {
        const startSeconds = 1000 * n++;
        return (await db.insertInto('regions')
            .values({ sessionId, startSeconds, endSeconds: startSeconds + seconds, songId, source: 'auto', ...extra })
            .returning('id').executeTakeFirstOrThrow()).id;
    };
    // a new song with these takes, in order
    const song = async (takes: Take[]) => {
        const songId = (await db.insertInto('songs').values({ title: `Song ${n++}` }).returning('id').executeTakeFirstOrThrow()).id;
        const ids: number[] = [];
        for (const take of takes) {
            ids.push(typeof take === 'number'
                ? await region(songId, take)
                : await region(songId, take.c, { confirmedAt: '2026-12-07T10:00:00Z' }));
        }
        return { songId, ids };
    };
    const typeOf = async (regionId: number): Promise<TakeType | null> =>
        (await regionQuery(db).where('regions.id', '=', regionId).executeTakeFirstOrThrow()).takeType;
    const typesOf = async (ids: number[]) => Promise.all(ids.map(typeOf));
    const types = async (takes: Take[]) => typesOf((await song(takes)).ids);
    const typical = async (songId: number) =>
        (await db.selectFrom(songLengths('l')).select('l.typicalSeconds').where('l.songId', '=', songId).executeTakeFirst())?.typicalSeconds ?? null;
    const reject = (regionId: number) =>
        // rejecting takes the label off (a rejected region cannot hold a song)
        db.updateTable('regions').set({ songId: null, rejectedAt: '2026-12-08T10:00:00Z' }).where('id', '=', regionId).execute();

    it('has the documented constants', () => {
        expect([FULL_TAKE_RATIO, FALSE_START_SECONDS, MIN_CONFIRMED_TAKES]).toEqual([0.5, 30, 3]);
    });

    it('measures a take against the median of the confirmed takes', async () => {
        const { songId, ids } = await song([{ c: 200 }, { c: 210 }, { c: 190 }, 100, 99.9, 30, 29.9, 400]);
        expect(await typical(songId)).toBe(200);
        expect(await typesOf(ids)).toEqual([
            'full', 'full', 'full',
            'full',         // exactly half
            'partial',
            'partial',      // exactly 30 s
            'false-start',
            'full',         // longer than the song: still a full take
        ]);
    });

    it('is not dragged down by a pile of false starts', async () => {
        // a plain median of these is 12 s, which would make every one of them a full take
        const { songId, ids } = await song([{ c: 10 }, { c: 12 }, { c: 8 }, { c: 15 }, { c: 9 }, { c: 200 }, { c: 210 }]);
        expect(await typical(songId)).toBe(205);
        expect(await typesOf(ids)).toEqual([
            'false-start', 'false-start', 'false-start', 'false-start', 'false-start', 'full', 'full',
        ]);
    });

    it('barely moves for one over-long region', async () => {
        const { songId, ids } = await song([{ c: 200 }, { c: 200 }, { c: 210 }, { c: 900 }, 110, 95]);
        expect(await typical(songId)).toBe(205);
        expect(await typesOf(ids)).toEqual(['full', 'full', 'full', 'full', 'full', 'partial']);
    });

    it('calls a single take full, however short', async () => {
        expect(await types([12])).toEqual(['full']);
        expect(await types([{ c: 12 }])).toEqual(['full']);
    });

    it('does not call a take of a very short song a false start for being under 30 s', async () => {
        // a 40 s piece: 25 s is more than half of it
        expect(await types([{ c: 40 }, { c: 42 }, { c: 38 }, 25, 20, 19.9, 5])).toEqual([
            'full', 'full', 'full', 'full', 'full', 'false-start', 'false-start',
        ]);
        expect(await types([28, 27, 29, 12])).toEqual(['full', 'full', 'full', 'false-start']);
    });

    it(`uses every labelled take until ${MIN_CONFIRMED_TAKES} are confirmed`, async () => {
        // the only confirmed take is a false start: it must not become the song's length
        const few = await song([{ c: 10 }, 200, 200, 190]);
        expect(await typical(few.songId)).toBe(200);
        expect(await typesOf(few.ids)).toEqual(['false-start', 'full', 'full', 'full']);
        // nothing confirmed at all
        expect(await types([200, 210, 60, 20])).toEqual(['full', 'full', 'partial', 'false-start']);
        // enough confirmed: the unconfirmed takes no longer count, long as they are
        const enough = await song([{ c: 60 }, { c: 60 }, { c: 62 }, 200, 200, 200, 200, 29]);
        expect(await typical(enough.songId)).toBe(60);
        expect(await typesOf(enough.ids)).toEqual(['full', 'full', 'full', 'full', 'full', 'full', 'full', 'false-start']);
    });

    it('follows edits at once: bounds and labels', async () => {
        const { songId, ids } = await song([200, 200, 60]);
        const short = ids[2] as number;
        expect(await typeOf(short)).toBe('partial');
        // dragged out to 150 s
        const { startSeconds } = await db.selectFrom('regions').select('startSeconds').where('id', '=', short).executeTakeFirstOrThrow();
        await db.updateTable('regions').set({ endSeconds: startSeconds + 150 }).where('id', '=', short).execute();
        expect(await typeOf(short)).toBe('full');
        await db.updateTable('regions').set({ endSeconds: startSeconds + 20 }).where('id', '=', short).execute();
        expect(await typeOf(short)).toBe('false-start');
        // the label is cleared: no take type, and the song no longer counts it
        await db.updateTable('regions').set({ songId: null }).where('id', '=', short).execute();
        expect(await typeOf(short)).toBeNull();
        expect(await getSong(db, songId)).toMatchObject({ regionCount: 2, fullTakes: 2, partialTakes: 0, falseStarts: 0 });
    });

    it('gives a region without a song no take type, and never counts a rejected one', async () => {
        expect(await typeOf(await region(null, 200))).toBeNull();
        const { songId, ids } = await song([{ c: 200 }, { c: 200 }, { c: 200 }, { c: 200 }, 20]);
        await reject(ids[4] as number);
        expect(await getSong(db, songId)).toMatchObject({ regionCount: 4, fullTakes: 4, partialTakes: 0, falseStarts: 0 });
        expect(await regionQuery(db).where('regions.id', '=', ids[4] as number).executeTakeFirst()).toBeUndefined();
        // a rejected take that was confirmed leaves the typical length too
        await db.updateTable('regions').set({ endSeconds: eb => eb('startSeconds', '+', 20) }).where('id', '=', ids[0] as number).execute();
        expect(await typical(songId)).toBe(200);
        await reject(ids[0] as number);
        expect(await getSong(db, songId)).toMatchObject({ regionCount: 3, fullTakes: 3, falseStarts: 0 });
        expect(await typical(songId)).toBe(200);
    });

    it('counts a song\'s takes by type in the song list, one row per song', async () => {
        const { songId } = await song([{ c: 200 }, { c: 200 }, { c: 200 }, 210, 60, 70, 10]);
        const empty = (await db.insertInto('songs').values({ title: 'Nothing yet' }).returning('id').executeTakeFirstOrThrow()).id;
        expect(await getSong(db, songId)).toMatchObject({ regionCount: 7, fullTakes: 4, partialTakes: 2, falseStarts: 1 });
        expect(await getSong(db, empty)).toMatchObject({ regionCount: 0, fullTakes: 0, partialTakes: 0, falseStarts: 0 });
        expect(await typical(empty)).toBeNull();
        const list = await songQuery(db).execute();
        expect(new Set(list.map(s => s.id)).size).toBe(list.length);
        for (const s of list)
            expect(Number(s.fullTakes) + Number(s.partialTakes) + Number(s.falseStarts)).toBe(Number(s.regionCount));
    });
});
