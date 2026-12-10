import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { regionBpm } from '../analysis/beats.js';
import type { Song, SongDetail } from '../api/types.js';
import { createTestApp, type TestApp } from '../test/app.js';

// The stats on a song page: counts and dates, tempo against a reference, and
// tightness off the session beat maps.
describe('song stats', () => {
    let t: TestApp;
    let song: number, other: number;
    let january: number, february: number, march: number, undated: number;
    const takes: Record<string, number> = {};

    const metronome = (bpm: number, seconds: number) => Array.from({ length: Math.floor(seconds * bpm / 60) }, (_, i) => i * 60 / bpm);

    beforeAll(async () => {
        t = await createTestApp();
        const editorId = (await (async () => {
            await t.cookie('editor');
            return t.db.selectFrom('users').select('id').where('email', '=', 'editor@example.com').executeTakeFirstOrThrow();
        })()).id;

        const session = (folder: string, recordedAt: string | null) =>
            t.db.insertInto('sessions').values({ folder, recordedAt, title: null }).returning('id').executeTakeFirstOrThrow().then(r => r.id);
        january = await session('260110_190000', '2026-01-10T18:00:00Z');
        february = await session('260214_190000', '2026-02-14T18:00:00Z');
        march = await session('260301_190000', '2026-03-01T18:00:00Z');
        undated = await session('odd-folder', null);

        song = (await t.db.insertInto('songs').values({ title: 'Tight', notes: null }).returning('id').executeTakeFirstOrThrow()).id;
        other = (await t.db.insertInto('songs').values({ title: 'Other', notes: null }).returning('id').executeTakeFirstOrThrow()).id;

        const confirmed = { confirmedBy: editorId, confirmedAt: '2026-03-02T10:00:00Z' };
        const region = async (key: string, sessionId: number, startSeconds: number, endSeconds: number, extra: object = {}) => {
            const row = await t.db.insertInto('regions').values({ sessionId, startSeconds, endSeconds, songId: song, source: 'auto', ...extra })
                .returning('id').executeTakeFirstOrThrow();
            takes[key] = row.id;
        };
        await region('january', january, 0, 200, confirmed);
        await region('falseStart', january, 300, 310);
        await region('february', february, 0, 200, confirmed);
        await region('march', march, 0, 200);
        await region('partial', undated, 0, 90);
        // not takes of this song: a rejected region (it can hold no song) and another song's take
        await region('rejected', february, 300, 500, { songId: null, rejectedBy: editorId, rejectedAt: '2026-03-02T10:00:00Z' });
        await region('other', february, 600, 800, { songId: other });

        // January: a metronome at 100 BPM. February: 104 BPM that speeds up to 110 from 100 s on.
        const speedingUp = [...metronome(104, 100), ...metronome(110, 500).map(b => 100 + b)];
        await t.db.insertInto('analysis').values([
            { sessionId: january, kind: 'beats', data: JSON.stringify({ beats: metronome(100, 600) }) },
            { sessionId: february, kind: 'beats', data: JSON.stringify({ beats: speedingUp }) },
            // March was analysed before beat maps: only the region's old tempo row
            { sessionId: march, regionId: takes.march, kind: 'tempo', data: JSON.stringify({ bpm: 98, beats: [] }) },
        ]).execute();
    });
    afterAll(async () => { await t.close(); });

    const get = async () => await (await t.request(`/api/songs/${song}`, { as: 'listener' })).json() as SongDetail;
    const patch = async (body: object) => {
        const res = await t.request(`/api/songs/${song}`, {
            method: 'PATCH', as: 'editor', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() as Song & { details?: string[] } };
    };
    const byId = (body: SongDetail, key: string) => body.takes.find(tk => tk.regionId === takes[key])!;

    it('counts takes by type and the sessions the song was touched in', async () => {
        const { stats, takes: list } = await get();
        expect(list.map(tk => tk.regionId).sort()).toEqual([takes.january, takes.falseStart, takes.february, takes.march, takes.partial].sort());
        expect(stats).toMatchObject({
            firstPlayed: '2026-01-10T18:00:00.000Z', lastPlayed: '2026-03-01T18:00:00.000Z',
            sessionCount: 4, fullTakes: 3, partialTakes: 1, falseStarts: 1,
        });
        expect(stats.sessions).toEqual([
            { sessionId: january, sessionFolder: '260110_190000', sessionTitle: null, recordedAt: '2026-01-10T18:00:00.000Z', fullTakes: 1, partialTakes: 0, falseStarts: 1 },
            { sessionId: february, sessionFolder: '260214_190000', sessionTitle: null, recordedAt: '2026-02-14T18:00:00.000Z', fullTakes: 1, partialTakes: 0, falseStarts: 0 },
            { sessionId: march, sessionFolder: '260301_190000', sessionTitle: null, recordedAt: '2026-03-01T18:00:00.000Z', fullTakes: 1, partialTakes: 0, falseStarts: 0 },
            { sessionId: undated, sessionFolder: 'odd-folder', sessionTitle: null, recordedAt: null, fullTakes: 0, partialTakes: 1, falseStarts: 0 },
        ]);
    });

    it('measures tightness off the beat map, and has none without one', async () => {
        const body = await get();
        expect(byId(body, 'january')).toMatchObject({
            bpm: 100, tightness: { beatVariation: 0, drift: 0, startBpm: 100, endBpm: 100 },
        });
        // 104 BPM for the first half, 110 for the second
        const february = byId(body, 'february');
        expect(february.bpm).toBeGreaterThan(104);
        expect(february.tightness).toMatchObject({ beatVariation: 0, startBpm: 104, endBpm: 110, drift: 5.77 });
        // a ten-second false start has a tempo (17 beats) but too few beats to say how tight it is
        expect(byId(body, 'falseStart')).toMatchObject({ bpm: 100, tightness: null, takeType: 'false-start' });
        // no beat map: the old per-region tempo, and no tightness
        expect(byId(body, 'march')).toMatchObject({ bpm: 98, tightness: null });
        // neither a beat map nor an old tempo row
        expect(byId(body, 'partial')).toMatchObject({ bpm: null, tightness: null, tempoPercent: null, tempoFolded: null, takeType: 'partial' });
    });

    it('gives the same tempo as the query the session page uses', async () => {
        const body = await get();
        const rows = await t.db.selectFrom('regions as r').select(['r.id']).select(regionBpm('r').as('bpm')).where('r.songId', '=', song).execute();
        expect(rows.length).toBe(5);
        for (const row of rows)
            expect(body.takes.find(tk => tk.regionId === row.id)!.bpm, String(row.id)).toBe(row.bpm);
    });

    it('compares tempo with the median of the confirmed full takes until the song has an original BPM', async () => {
        const body = await get();
        expect(body.originalBpm).toBeNull();
        const februaryBpm = byId(body, 'february').bpm!;
        // January (100) and February are confirmed; March is the worker's guess
        const reference = Math.round((100 + februaryBpm) / 2 * 100) / 100;
        expect(body.stats.tempoReference).toEqual({ source: 'confirmed-median', bpm: reference, takes: 2 });
        expect(byId(body, 'january')).toMatchObject({ tempoPercent: Math.round(100 / reference * 1000) / 10, tempoFolded: null });
        expect(byId(body, 'march').tempoPercent).toBe(Math.round(98 / reference * 1000) / 10);
    });

    it('compares it with the original BPM once an editor has set one', async () => {
        expect((await patch({ originalBpm: 96.004 })).body).toMatchObject({ originalBpm: 96 });
        let body = await get();
        expect(body.originalBpm).toBe(96);
        expect(body.stats.tempoReference).toEqual({ source: 'original', bpm: 96 });
        expect(byId(body, 'january')).toMatchObject({ bpm: 100, tempoPercent: 104.2, tempoFolded: null });
        expect(byId(body, 'march')).toMatchObject({ tempoPercent: 102.1 });

        // an original at half the tracked tempo: the take is compared at half its bpm, and says so
        await patch({ originalBpm: 50 });
        body = await get();
        expect(byId(body, 'january')).toMatchObject({ bpm: 100, tempoPercent: 100, tempoFolded: 'halved' });

        // cleared: back to the takes' own median
        expect((await patch({ originalBpm: null })).body).toMatchObject({ originalBpm: null });
        expect((await get()).stats.tempoReference).toMatchObject({ source: 'confirmed-median', takes: 2 });
    });

    it('checks the original BPM', async () => {
        for (const originalBpm of [19.9, 400.1, 0, -120, '120', true, [120]]) {
            const { status, body } = await patch({ originalBpm });
            expect(status, String(originalBpm)).toBe(400);
            expect(body.details![0]).toMatch(/^originalBpm: /);
        }
        expect((await patch({ originalBpm: 20 })).status).toBe(200);
        expect((await patch({ originalBpm: 400 })).body.originalBpm).toBe(400);
        const created = await t.request('/api/songs', {
            method: 'POST', as: 'editor', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'With a tempo', originalBpm: 132.5 }),
        });
        expect(await created.json()).toMatchObject({ title: 'With a tempo', originalBpm: 132.5 });
        expect((await t.request(`/api/songs/${song}`, {
            method: 'PATCH', as: 'listener', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ originalBpm: 90 }),
        })).status).toBe(403);
        await patch({ originalBpm: null });
    });

    it('follows a re-analysed session', async () => {
        // the worker rewrites the beat map (an upsert that also renews created_at)
        await t.db.deleteFrom('analysis').where('sessionId', '=', january).where('kind', '=', 'beats').execute();
        await t.db.insertInto('analysis').values({ sessionId: january, kind: 'beats', data: JSON.stringify({ beats: metronome(90, 600) }) }).execute();
        expect(byId(await get(), 'january')).toMatchObject({ bpm: 90, tightness: { startBpm: 90, endBpm: 90 } });
    });

    it('gives the song list what the overview needs, without any beat map', async () => {
        const list = await (await t.request('/api/songs', { as: 'listener' })).json() as Song[];
        expect(list.find(s => s.id === song)).toMatchObject({
            regionCount: 5, fullTakes: 3, partialTakes: 1, falseStarts: 1,
            sessionCount: 4, lastPlayedAt: '2026-03-01T18:00:00.000Z', createdAt: expect.any(String), originalBpm: null,
        });
        expect(list.find(s => s.id === other)).toMatchObject({ regionCount: 1, sessionCount: 1, lastPlayedAt: '2026-02-14T18:00:00.000Z' });
        expect(list.find(s => s.title === 'With a tempo')).toMatchObject({ regionCount: 0, sessionCount: 0, lastPlayedAt: null, originalBpm: 132.5 });
    });
});
