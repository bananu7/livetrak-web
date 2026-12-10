import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MixSource, MixSourceData, SessionMix } from '../api/types.js';
import type { Role } from '../db/schema.js';
import type { MixData } from '../mix/format.js';
import { channel, mix } from '../test/mix.js';
import { createTestApp, type TestApp } from '../test/app.js';

// Mixes of other sessions, matched to this session's tracks by name.
describe('mix sources', () => {
    let t: TestApp;
    // the session the mixes are for
    let here: number;
    // same layout, other files and order; a week older
    let same: number;
    // the newest session; same layout again
    let newest: number;
    // shares only the kick
    let partial: number;
    // shares nothing
    let foreign: number;
    // no recording date, and two tracks named Vox
    let undated: number;
    const ids: Record<string, number> = {};

    const json = async <T>(res: Response, status: number): Promise<T> => {
        const text = await res.text();
        expect(res.status, text).toBe(status);
        return JSON.parse(text) as T;
    };
    const save = async (sessionId: number, name: string, data: MixData, extra: object = {}): Promise<number> => {
        const res = await t.request(`/api/sessions/${sessionId}/mixes`, {
            method: 'POST', as: 'editor', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, data, ...extra }),
        });
        return (await json<SessionMix>(res, 201)).id;
    };
    const list = async (sessionId: number, as: Role = 'listener') =>
        json<MixSource[]>(await t.request(`/api/sessions/${sessionId}/mix-sources`, { as }), 200);
    const fetchMix = (sessionId: number, mixId: number, as: Role = 'listener') =>
        t.request(`/api/sessions/${sessionId}/mix-sources/${mixId}`, { as });

    beforeAll(async () => {
        t = await createTestApp();
        const sessions = await t.db.insertInto('sessions').values([
            { folder: '261213_190000', recordedAt: '2026-12-13T19:00:00Z' },
            { folder: '261206_104345', recordedAt: '2026-12-06T10:43:45Z', title: 'Sunday' },
            { folder: '261220_190000', recordedAt: '2026-12-20T19:00:00Z' },
            { folder: '261101_000000', recordedAt: '2026-11-01T00:00:00Z' },
            { folder: '261102_000000', recordedAt: '2026-11-02T00:00:00Z' },
            { folder: 'loose takes' },
        ]).returning('id').execute();
        [here, same, newest, partial, foreign, undated] = sessions.map(s => s.id);
        await t.db.insertInto('tracks').values([
            { sessionId: here, file: 'TRACK01.m4a', name: 'Kick', position: 0 },
            { sessionId: here, file: 'TRACK02.m4a', name: 'Git A', position: 1 },
            { sessionId: here, file: 'TRACK03.m4a', name: 'Vox', position: 2 },
            { sessionId: here, file: 'TRACK04.m4a', name: 'Bass', position: 3 },
            // hidden, with the name of a visible track
            { sessionId: here, file: 'TRACK05.m4a', name: 'Vox', position: null },

            { sessionId: same, file: 'TRACK07.m4a', name: 'bass', position: 0 },
            { sessionId: same, file: 'TRACK03.m4a', name: ' git a ', position: 1 },
            { sessionId: same, file: 'TRACK01.m4a', name: 'Vox', position: 2 },
            { sessionId: same, file: 'TRACK02.m4a', name: 'KICK', position: 3 },

            { sessionId: newest, file: 'TRACK01.m4a', name: 'Kick', position: 0 },
            { sessionId: newest, file: 'TRACK02.m4a', name: 'Git A', position: 1 },
            { sessionId: newest, file: 'TRACK03.m4a', name: 'Vox', position: 2 },
            { sessionId: newest, file: 'TRACK04.m4a', name: 'Bass', position: 3 },
            { sessionId: newest, file: 'TRACK06.m4a', name: 'Sax', position: 4 },

            { sessionId: partial, file: 'TRACK01.m4a', name: 'Kick', position: 0 },
            { sessionId: partial, file: 'TRACK02.m4a', name: 'Keys', position: 1 },
            { sessionId: partial, file: 'TRACK03.m4a', name: 'Gita', position: 2 },

            { sessionId: foreign, file: 'TRACK01.m4a', name: 'Keys', position: 0 },
            { sessionId: foreign, file: 'TRACK02.m4a', name: 'Sax', position: 1 },

            { sessionId: undated, file: 'TRACK01.m4a', name: 'Vox', position: 1 },
            { sessionId: undated, file: 'TRACK02.m4a', name: 'Vox', position: 0 },
            { sessionId: undated, file: 'TRACK03.m4a', name: 'Vox', position: null },
        ]).execute();

        const song = await t.db.insertInto('songs').values({ title: 'Paranoid' }).returning('id').executeTakeFirstOrThrow();
        const region = await t.db.insertInto('regions')
            .values({ sessionId: same, startSeconds: 0, endSeconds: 100, source: 'auto', songId: song.id })
            .returning('id').executeTakeFirstOrThrow();

        ids.decent = await save(same, 'decent', mix({
            'TRACK07.m4a': channel({ volumeDb: -7 }),
            'TRACK03.m4a': channel({ pan: -0.5 }),
            'TRACK01.m4a': channel({ fxSend: 0.4, solo: true }),
            'TRACK02.m4a': channel({ mute: true }),
        }));
        // a song's mix, saved before the region was labelled: no songId of its own
        ids.song = await save(same, 'Song 1', mix({ 'TRACK02.m4a': channel({ volumeDb: 3 }), 'TRACK07.m4a': channel() }), { regionId: region.id });
        ids.newestFull = await save(newest, 'four of five', mix({
            'TRACK01.m4a': channel(), 'TRACK02.m4a': channel(), 'TRACK03.m4a': channel(), 'TRACK04.m4a': channel(),
        }));
        ids.newestPartial = await save(newest, 'with sax', mix({ 'TRACK01.m4a': channel(), 'TRACK06.m4a': channel({ volumeDb: -2 }) }));
        ids.partial = await save(partial, 'old', mix({
            'TRACK01.m4a': channel({ volumeDb: -1 }), 'TRACK02.m4a': channel(), 'TRACK03.m4a': channel(),
        }));
        ids.foreign = await save(foreign, 'nothing shared', mix({ 'TRACK01.m4a': channel(), 'TRACK02.m4a': channel() }));
        ids.vox = await save(undated, 'three voices', mix({
            'TRACK01.m4a': channel({ volumeDb: -1 }), 'TRACK02.m4a': channel({ volumeDb: -2 }), 'TRACK03.m4a': channel({ volumeDb: -3 }),
        }));
        ids.own = await save(here, 'mine', mix({ 'TRACK01.m4a': channel() }));

        // the song mix was changed after the other mix of its session
        await t.db.updateTable('mixes').set({ updatedAt: '2026-12-07T10:00:00Z' }).where('id', '=', ids.decent).execute();
        await t.db.updateTable('mixes').set({ updatedAt: '2026-12-08T10:00:00Z' }).where('id', '=', ids.song).execute();
    });
    afterAll(async () => { await t.close(); });

    it('lists the mixes of other sessions that match by name: full matches first, then newest', async () => {
        const sources = await list(here);
        expect(sources.map(s => s.id)).toEqual([
            // every channel matched: the newest session, then the older one's mixes by last change
            ids.newestFull, ids.song, ids.decent,
            // partial: by session date, the one without a date last
            ids.newestPartial, ids.partial, ids.vox,
        ]);
        // not the mixes with nothing in common, this session's own, or any data
        expect(sources.some(s => s.id === ids.foreign || s.id === ids.own)).toBe(false);
        expect(sources.every(s => !('data' in s))).toBe(true);

        expect(sources.find(s => s.id === ids.decent)).toEqual({
            id: ids.decent, name: 'decent',
            session: { id: same, folder: '261206_104345', title: 'Sunday', recordedAt: '2026-12-06T10:43:45.000Z' },
            songTitle: null, authorName: 'editor', updatedAt: '2026-12-07T10:00:00.000Z',
            matched: 4, total: 4,
            unmatched: { mixOnly: [], sessionOnly: [] },
        });
        // the song comes from the region's label
        expect(sources.find(s => s.id === ids.song)).toMatchObject({
            songTitle: 'Paranoid', matched: 2, total: 2, unmatched: { mixOnly: [], sessionOnly: ['Git A', 'Vox'] },
        });
        expect(sources.find(s => s.id === ids.newestPartial)).toMatchObject({
            matched: 1, total: 2, unmatched: { mixOnly: ['Sax'], sessionOnly: ['Git A', 'Vox', 'Bass'] },
        });
        // "Gita" is not "Git A": nothing looser than case and surrounding spaces
        expect(sources.find(s => s.id === ids.partial)).toMatchObject({
            matched: 1, total: 3, unmatched: { mixOnly: ['Keys', 'Gita'], sessionOnly: ['Git A', 'Vox', 'Bass'] },
        });
    });

    it('gives a mix keyed by this session\'s files, whatever the order, files and case of the names', async () => {
        const got = await json<MixSourceData>(await fetchMix(here, ids.decent), 200);
        expect(got).toEqual({
            data: {
                ...mix({}),
                channels: {
                    'TRACK04.m4a': channel({ volumeDb: -7 }),
                    'TRACK02.m4a': channel({ pan: -0.5 }),
                    // the visible Vox, not the hidden track of the same name
                    'TRACK03.m4a': channel({ fxSend: 0.4, solo: true }),
                    'TRACK01.m4a': channel({ mute: true }),
                },
            },
            unmatched: { mixOnly: [], sessionOnly: [] },
        });
    });

    it('says what did not carry over, in both directions', async () => {
        const got = await json<MixSourceData>(await fetchMix(here, ids.partial), 200);
        expect(got.data.channels).toEqual({ 'TRACK01.m4a': channel({ volumeDb: -1 }) });
        expect(got.unmatched).toEqual({ mixOnly: ['Keys', 'Gita'], sessionOnly: ['Git A', 'Vox', 'Bass'] });
        // and the other way round: the hidden track here is not something the mix lacks
        const back = await json<MixSourceData>(await fetchMix(partial, ids.decent), 200);
        expect(back.data.channels).toEqual({ 'TRACK01.m4a': channel({ mute: true }) });
        expect(back.unmatched).toEqual({ mixOnly: ['bass', ' git a ', 'Vox'], sessionOnly: ['Keys', 'Gita'] });
    });

    it('pairs tracks with the same name in mixer order, visible ones first', async () => {
        // three Vox there: the first two in mixer order get the visible and the hidden Vox here
        const got = await json<MixSourceData>(await fetchMix(here, ids.vox), 200);
        expect(got.data.channels).toEqual({
            'TRACK03.m4a': channel({ volumeDb: -2 }),
            'TRACK05.m4a': channel({ volumeDb: -1 }),
        });
        expect(got.unmatched).toEqual({ mixOnly: ['Vox'], sessionOnly: ['Kick', 'Git A', 'Bass'] });
        expect((await list(here)).find(s => s.id === ids.vox)).toMatchObject({ matched: 2, total: 3, unmatched: got.unmatched });

        // one Vox there, three here: the first visible one
        const one = await json<MixSourceData>(await fetchMix(undated, ids.decent), 200);
        expect(one.data.channels).toEqual({ 'TRACK02.m4a': channel({ fxSend: 0.4, solo: true }) });
        expect(one.unmatched).toEqual({ mixOnly: ['bass', ' git a ', 'KICK'], sessionOnly: ['Vox'] });
    });

    it('is for every signed-in user, and writes nothing', async () => {
        const before = await t.db.selectFrom('mixes').select(['id', 'updatedAt']).orderBy('id').execute();
        for (const role of ['listener', 'editor', 'admin'] as const) {
            expect((await list(here, role)).length).toBe(6);
            expect((await fetchMix(here, ids.decent, role)).status).toBe(200);
        }
        expect((await t.request(`/api/sessions/${here}/mix-sources`)).status).toBe(401);
        expect((await t.request(`/api/sessions/${here}/mix-sources/${ids.decent}`)).status).toBe(401);
        expect(await t.db.selectFrom('mixes').select(['id', 'updatedAt']).orderBy('id').execute()).toEqual(before);
    });

    it('refuses unknown ids, this session\'s own mixes and templates', async () => {
        expect((await t.request('/api/sessions/abc/mix-sources', { as: 'listener' })).status).toBe(400);
        expect((await t.request('/api/sessions/999999/mix-sources', { as: 'listener' })).status).toBe(404);
        expect((await t.request(`/api/sessions/${here}/mix-sources/abc`, { as: 'listener' })).status).toBe(400);
        expect((await t.request(`/api/sessions/abc/mix-sources/${ids.decent}`, { as: 'listener' })).status).toBe(400);
        expect((await fetchMix(999999, ids.decent)).status).toBe(404);
        expect((await fetchMix(here, 999999)).status).toBe(404);

        const own = await json<{ details: string[] }>(await fetchMix(here, ids.own), 400);
        expect(own.details).toEqual(['that mix is in this session already']);

        const template = await t.db.insertInto('mixes')
            .values({ sessionId: null, name: 'tpl', authorId: null, songId: null, regionId: null, atSeconds: null, data: JSON.stringify(mix({ Kick: channel() })) })
            .returning('id').executeTakeFirstOrThrow();
        expect((await fetchMix(here, template.id)).status).toBe(400);
        expect((await list(here)).some(s => s.id === template.id)).toBe(false);
    });

    it('a session without tracks has no sources', async () => {
        const empty = await t.db.insertInto('sessions').values({ folder: 'empty' }).returning('id').executeTakeFirstOrThrow();
        expect(await list(empty.id)).toEqual([]);
    });

    it('answers 409 for a stored mix that is not in the current format, and lists around it', async () => {
        const stored = (name: string, data: unknown, dataVersion = 1) => t.db.insertInto('mixes')
            .values({ sessionId: same, name, authorId: null, songId: null, regionId: null, atSeconds: null, data: JSON.stringify(data), dataVersion })
            .returning('id').executeTakeFirstOrThrow();
        const broken = await stored('broken', { channels: { 'TRACK02.m4a': { volumeDb: 'loud' } } });
        const odd = await stored('odd', { channels: 5 });
        const future = await stored('future', mix({ 'TRACK02.m4a': channel() }), 2);

        for (const m of [broken, odd])
            expect(await json(await fetchMix(here, m.id), 409)).toEqual({ error: 'the stored mix is not in the current format' });

        const sources = await list(here);
        // its channel keys can still be read, so it is listed; the ones without channels or of another version are not
        expect(sources.find(s => s.id === broken.id)).toMatchObject({ matched: 1, total: 1, authorName: null });
        expect(sources.some(s => s.id === odd.id || s.id === future.id)).toBe(false);
    });
});
