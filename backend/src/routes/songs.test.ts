import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SongDetail } from '../api/types.js';
import { createTestApp, type TestApp } from '../test/app.js';

describe('song read API', () => {
    let t: TestApp;
    let editorId: string;
    let newer: number, older: number, undated: number;
    let alpha: number, zebra: number, empty: number;
    let takeNew: number, takeNew2: number, takeOld: number, takeUndated: number, zebraTake: number, unlabelled: number;
    const noteIds: Record<string, number> = {};

    beforeAll(async () => {
        t = await createTestApp();
        await t.cookie('editor');
        editorId = (await t.db.selectFrom('users').select('id').where('email', '=', 'editor@example.com').executeTakeFirstOrThrow()).id;

        const session = (folder: string, recordedAt: string | null, title: string | null = null) =>
            t.db.insertInto('sessions').values({ folder, recordedAt, title }).returning('id').executeTakeFirstOrThrow().then(r => r.id);
        older = await session('261101_200000', '2026-11-01T19:00:00Z');
        newer = await session('261206_104345', '2026-12-06T09:43:45Z', 'Friday');
        undated = await session('odd-folder', null);

        const song = (title: string, notes: string | null = null) =>
            t.db.insertInto('songs').values({ title, notes }).returning('id').executeTakeFirstOrThrow().then(r => r.id);
        alpha = await song('Alpha', 'capo 2');
        zebra = await song('Zebra');
        empty = await song('Nothing yet');

        const region = (sessionId: number, startSeconds: number, endSeconds: number, songId: number | null, extra: object = {}) =>
            t.db.insertInto('regions').values({ sessionId, startSeconds, endSeconds, songId, source: 'auto', ...extra })
                .returning('id').executeTakeFirstOrThrow().then(r => r.id);
        takeNew2 = await region(newer, 500, 700, alpha);
        takeNew = await region(newer, 100, 300, alpha, { source: 'manual', confirmedBy: editorId, confirmedAt: '2026-12-07T10:00:00Z' });
        zebraTake = await region(newer, 300, 500, zebra);
        unlabelled = await region(newer, 800, 900, null);
        takeOld = await region(older, 0, 200, alpha);
        takeUndated = await region(undated, 10, 20, alpha);

        await t.db.insertInto('analysis').values({
            sessionId: newer, regionId: takeNew, kind: 'tempo', data: JSON.stringify({ bpm: 121.5, beats: [] }),
        }).execute();
        // the older session has been analysed since: a beat map, 90 BPM throughout
        await t.db.insertInto('analysis').values({
            sessionId: older, kind: 'beats', data: JSON.stringify({ beats: Array.from({ length: 300 }, (_, i) => i / 1.5) }),
        }).execute();

        const note = async (key: string, values: { sessionId: number, regionId?: number | null, atSeconds?: number | null, authorId?: string | null, createdAt?: string }) => {
            const row = await t.db.insertInto('notes').values({ body: key, authorId: editorId, ...values })
                .returning('id').executeTakeFirstOrThrow();
            noteIds[key] = row.id;
        };
        await note('attached, no time', { sessionId: newer, regionId: takeNew });
        await note('attached, late', { sessionId: newer, regionId: takeNew, atSeconds: 250 });
        await note('loose, early', { sessionId: newer, atSeconds: 120, authorId: null });
        await note('loose, at start', { sessionId: newer, atSeconds: 500 });
        // end is exclusive: 300 is the start of Zebra's take
        await note('loose, at end', { sessionId: newer, atSeconds: 300 });
        // inside Alpha's span by time but attached to another region: not Alpha's
        await note('attached elsewhere', { sessionId: newer, regionId: unlabelled, atSeconds: 150 });
        await note('zebra', { sessionId: newer, regionId: zebraTake });
        await note('no time', { sessionId: newer });
        await note('between takes', { sessionId: newer, atSeconds: 750 });
        await note('older', { sessionId: older, atSeconds: 50 });
        // same time, but in another session with no take there
        await note('other session', { sessionId: undated, atSeconds: 120 });
    });
    afterAll(async () => { await t.close(); });

    const get = async (id: number | string) => {
        const res = await t.request(`/api/songs/${id}`, { as: 'listener' });
        return { res, body: res.status === 200 ? await res.json() as SongDetail : null };
    };

    it('needs a session', async () => {
        expect((await t.request(`/api/songs/${alpha}`)).status).toBe(401);
    });

    it('returns the song with its takes, newest session first', async () => {
        const { res, body } = await get(alpha);
        expect(res.status).toBe(200);
        expect(body).toMatchObject({ id: alpha, title: 'Alpha', notes: 'capo 2' });
        expect(body!.takes.map(tk => tk.regionId)).toEqual([takeNew, takeNew2, takeOld, takeUndated]);
        expect(body!.takes[0]).toEqual({
            regionId: takeNew, sessionId: newer, sessionFolder: '261206_104345', sessionTitle: 'Friday',
            recordedAt: '2026-12-06T09:43:45.000Z', startSeconds: 100, endSeconds: 300, bpm: 121.5,
            source: 'manual', confirmed: true, takeType: 'full',
            // the only confirmed full take with a tempo is its own reference
            tempoPercent: 100, tempoFolded: null,
            // its session has no beat map
            tightness: null,
        });
        // one confirmed take is too few to go by: all four set the typical length
        expect(body!.typicalSeconds).toBe(200);
        expect(body!.takes.map(tk => tk.takeType)).toEqual(['full', 'full', 'full', 'false-start']);
        expect(body!.takes[1]).toMatchObject({ bpm: null, source: 'auto', confirmed: false });
        // read off its session's beat map
        expect(body!.takes[2]).toMatchObject({ regionId: takeOld, bpm: 90 });
        expect(body!.takes[3]).toMatchObject({ sessionFolder: 'odd-folder', recordedAt: null });
    });

    it('collects the notes in its takes', async () => {
        const { body } = await get(alpha);
        expect(body!.sessionNotes.map(n => [n.body, n.regionId])).toEqual([
            ['attached, no time', takeNew],
            ['loose, early', takeNew],
            ['attached, late', takeNew],
            ['loose, at start', takeNew2],
            ['older', takeOld],
        ]);
        expect(body!.sessionNotes[0]).toEqual({
            id: noteIds['attached, no time'], sessionId: newer, sessionFolder: '261206_104345', sessionTitle: 'Friday',
            recordedAt: '2026-12-06T09:43:45.000Z', regionId: takeNew, atSeconds: null,
            authorId: editorId, authorName: 'editor', body: 'attached, no time',
            createdAt: expect.any(String), updatedAt: expect.any(String),
        });
        expect(body!.sessionNotes[1]).toMatchObject({ authorId: null, authorName: null, atSeconds: 120 });
    });

    it('counts a loose note once when takes overlap', async () => {
        const extra = await t.db.insertInto('regions').values({ sessionId: older, startSeconds: 40, endSeconds: 60, songId: alpha, source: 'manual' })
            .returning('id').executeTakeFirstOrThrow();
        try {
            const { body } = await get(alpha);
            expect(body!.sessionNotes.filter(n => n.body === 'older').map(n => n.regionId)).toEqual([takeOld]);
        } finally {
            await t.db.deleteFrom('regions').where('id', '=', extra.id).execute();
        }
    });

    it('answers for another song and an empty one', async () => {
        const z = (await get(zebra)).body!;
        expect(z.takes.map(tk => tk.regionId)).toEqual([zebraTake]);
        expect(z.sessionNotes.map(n => n.body)).toEqual(['loose, at end', 'zebra']);
        expect((await get(empty)).body).toEqual({
            id: empty, title: 'Nothing yet', notes: null, typicalSeconds: null, takes: [], sessionNotes: [],
            artist: null, release: null, year: null, mbRecordingId: null, mbReleaseId: null,
            coverUrl: null, spotifyUrl: null, youtubeUrl: null, originalBpm: null,
            stats: {
                firstPlayed: null, lastPlayed: null, sessionCount: 0, fullTakes: 0, partialTakes: 0, falseStarts: 0,
                sessions: [], tempoReference: null,
            },
        });
    });

    it('404s an unknown id and 400s a malformed one', async () => {
        expect((await get(99999)).res.status).toBe(404);
        for (const id of ['abc', '1.5', '-1', '0', '2147483648'])
            expect((await get(id)).res.status, id).toBe(400);
    });
});
