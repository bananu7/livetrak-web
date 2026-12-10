import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MixTemplate, SessionMix, SessionNote, SessionRegion, SessionTrack, Song, WithUnmatched } from '../api/types.js';
import type { Role } from '../db/schema.js';
import type { MixData } from '../mix/format.js';
import { channel, mix } from '../test/mix.js';
import { createTestApp, type TestApp } from '../test/app.js';

describe('edit API', () => {
    let t: TestApp;
    let sessionId: number;
    let otherId: number;
    let tracks: { id: number, file: string }[];
    let otherRegionId: number;

    const send = (method: string, path: string, body: unknown, as: Role = 'editor') =>
        t.request(path, { method, as, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = async <T>(res: Response, status: number): Promise<T> => {
        const text = await res.text();
        expect(res.status, text).toBe(status);
        return JSON.parse(text) as T;
    };

    beforeAll(async () => {
        t = await createTestApp();
        const sessions = await t.db.insertInto('sessions')
            .values([{ folder: '261206_104345' }, { folder: '261101_000000' }])
            .returning('id').execute();
        [sessionId, otherId] = sessions.map(s => s.id);
        tracks = await t.db.insertInto('tracks').values([
            { sessionId, file: 'TRACK01.m4a', channel: 1, name: 'Kick', position: 0 },
            { sessionId, file: 'TRACK09_10.m4a', channel: 9, channelCount: 2, name: 'Keys', position: 1 },
            { sessionId, file: 'TRACK05.m4a', channel: 5, name: '5', position: null },
            { sessionId: otherId, file: 'TRACK02.m4a', channel: 2, name: 'Keys', position: 0 },
            { sessionId: otherId, file: 'TRACK03.m4a', channel: 3, name: 'Snare', position: 1 },
        ]).returning(['id', 'file']).execute();
        otherRegionId = (await t.db.insertInto('regions')
            .values({ sessionId: otherId, startSeconds: 0, endSeconds: 10, source: 'auto' })
            .returning('id').executeTakeFirstOrThrow()).id;
    });
    afterAll(async () => { await t.close(); });

    it('needs the editor role to write, and lets listeners read songs and templates', async () => {
        expect((await send('PATCH', `/api/sessions/${sessionId}`, { title: 'x' }, 'listener')).status).toBe(403);
        expect((await t.request(`/api/sessions/${sessionId}`, { method: 'PATCH', body: '{}' })).status).toBe(401);
        expect((await t.request('/api/songs', { as: 'listener' })).status).toBe(200);
        expect((await t.request('/api/mix-templates', { as: 'listener' })).status).toBe(200);
    });

    it('renames a session and rejects bad input', async () => {
        expect(await json(await send('PATCH', `/api/sessions/${sessionId}`, { title: ' Friday ' }), 200)).toEqual({ id: sessionId, title: 'Friday' });
        const err = await json<{ details: string[] }>(await send('PATCH', `/api/sessions/${sessionId}`, { name: 'x' }), 400);
        expect(err.details).toEqual(['name: unknown field', 'title: missing']);
        expect((await send('PATCH', '/api/sessions/abc', { title: 'x' })).status).toBe(400);
        expect((await send('PATCH', '/api/sessions/999999', { title: 'x' })).status).toBe(404);
        expect((await t.request(`/api/sessions/${sessionId}`, { method: 'PATCH', as: 'editor', body: 'not json' })).status).toBe(400);
    });

    it('replaces the track list: names, order and hidden', async () => {
        const [kick, keys, five] = tracks;
        const res = await send('PUT', `/api/sessions/${sessionId}/tracks`, {
            tracks: [
                { id: five.id, name: 'Vox' },
                { id: kick.id, name: 'Kick', hidden: true },
                { id: keys.id, name: 'Keys' },
            ],
        });
        const list = await json<SessionTrack[]>(res, 200);
        expect(list.map(t => [t.file, t.name, t.position, t.hidden])).toEqual([
            ['TRACK05.m4a', 'Vox', 0, false],
            ['TRACK09_10.m4a', 'Keys', 1, false],
            ['TRACK01.m4a', 'Kick', null, true],
        ]);

        // missing, duplicated or foreign tracks are refused
        for (const bad of [
            [{ id: kick.id, name: 'a' }, { id: keys.id, name: 'b' }],
            [{ id: kick.id, name: 'a' }, { id: kick.id, name: 'a' }, { id: keys.id, name: 'b' }],
            [{ id: kick.id, name: 'a' }, { id: keys.id, name: 'b' }, { id: tracks[3].id, name: 'c' }],
        ])
            expect((await send('PUT', `/api/sessions/${sessionId}/tracks`, { tracks: bad })).status).toBe(400);
        const err = await json<{ details: string[] }>(await send('PUT', `/api/sessions/${sessionId}/tracks`, { tracks: [{ id: 'x', name: '' }] }), 400);
        expect(err.details).toEqual(['tracks[0].id: expected an id or null', 'tracks[0].name: expected a non-empty string of at most 100 characters']);
        expect((await send('PUT', '/api/sessions/999999/tracks', { tracks: [] })).status).toBe(404);
    });

    it('queues the analysis once drum tracks are named', async () => {
        const id = (await t.db.insertInto('sessions').values({ folder: '261001_000000' }).returning('id').executeTakeFirstOrThrow()).id;
        const [one, two] = await t.db.insertInto('tracks').values([
            { sessionId: id, file: 'TRACK01.m4a', channel: 1, name: '1', position: 0 },
            { sessionId: id, file: 'TRACK02.m4a', channel: 2, name: '2', position: 1 },
        ]).returning('id').execute();
        const queued = () => t.db.selectFrom('jobs').select(['type', 'priority']).where('dedupeKey', '=', `analyze-session:${id}`).execute();
        const put = async (names: [string, string]) => json<SessionTrack[]>(await send('PUT', `/api/sessions/${id}/tracks`, {
            tracks: [{ id: one.id, name: names[0] }, { id: two.id, name: names[1] }],
        }), 200);

        // no drums: nothing to analyse
        await put(['Gtr', '2']);
        expect(await queued()).toEqual([]);
        // drums named: analysed ahead of the backfill
        const list = await put(['Gtr', 'OH']);
        expect(list.map(tr => tr.drums)).toEqual([false, true]);
        expect(await queued()).toEqual([{ type: 'analyze-session', priority: 10 }]);
        // other renames leave the drums as they are and queue nothing new
        await t.db.deleteFrom('jobs').where('dedupeKey', '=', `analyze-session:${id}`).execute();
        await put(['Bass', 'OH']);
        expect(await queued()).toEqual([]);
    });

    it('manages songs', async () => {
        const song = await json<Song>(await send('POST', '/api/songs', { title: 'Alpha', notes: 'in D' }), 201);
        expect(song).toMatchObject({ title: 'Alpha', notes: 'in D', regionCount: 0 });
        expect((await send('POST', '/api/songs', { title: 'Alpha' })).status).toBe(409);
        const beta = await json<Song>(await send('POST', '/api/songs', { title: 'Beta' }), 201);
        expect((await send('PATCH', `/api/songs/${beta.id}`, { title: 'Alpha' })).status).toBe(409);
        expect(await json<Song>(await send('PATCH', `/api/songs/${beta.id}`, { notes: null }), 200)).toMatchObject({ title: 'Beta', notes: null });
        await t.db.insertInto('regions').values({ sessionId, startSeconds: 0, endSeconds: 5, songId: song.id, source: 'auto' }).execute();
        const list = await json<Song[]>(await t.request('/api/songs', { as: 'listener' }), 200);
        expect(list.map(s => [s.title, s.regionCount])).toEqual([['Alpha', 1], ['Beta', 0]]);
        expect((await t.request(`/api/songs/${beta.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(204);
        expect((await t.request(`/api/songs/${beta.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(404);
    });

    it('creates, edits and confirms regions', async () => {
        const song = await json<Song>(await send('POST', '/api/songs', { title: 'Gamma' }), 201);
        const r = await json<SessionRegion>(await send('POST', `/api/sessions/${sessionId}/regions`, { startSeconds: 60, endSeconds: 120, songId: song.id }), 201);
        expect(r).toMatchObject({ startSeconds: 60, endSeconds: 120, songTitle: 'Gamma', source: 'manual', bpm: null });
        expect(r.confirmedBy).not.toBeNull();

        expect((await send('POST', `/api/sessions/${sessionId}/regions`, { startSeconds: 60, endSeconds: 60 })).status).toBe(400);
        expect((await send('POST', `/api/sessions/${sessionId}/regions`, { startSeconds: 0, endSeconds: 1, songId: 999999 })).status).toBe(400);
        expect((await send('POST', '/api/sessions/999999/regions', { startSeconds: 0, endSeconds: 1 })).status).toBe(404);

        // a worker's guess: unconfirmed until someone touches it
        const auto = (await t.db.insertInto('regions')
            .values({ sessionId, startSeconds: 200, endSeconds: 300, source: 'auto', confidence: 0.7 })
            .returning('id').executeTakeFirstOrThrow()).id;
        expect((await send('PATCH', `/api/regions/${auto}`, { endSeconds: 150 })).status).toBe(400);
        const moved = await json<SessionRegion>(await send('PATCH', `/api/regions/${auto}`, { endSeconds: 310 }), 200);
        expect(moved).toMatchObject({ startSeconds: 200, endSeconds: 310, source: 'auto', confidence: 0.7 });
        expect(moved.confirmedAt).not.toBeNull();
        const withdrawn = await json<SessionRegion>(await send('PATCH', `/api/regions/${auto}`, { confirm: false }), 200);
        expect(withdrawn).toMatchObject({ confirmedBy: null, confirmedAt: null });
        const labelled = await json<SessionRegion>(await send('PATCH', `/api/regions/${auto}`, { songId: song.id }), 200);
        expect(labelled).toMatchObject({ songTitle: 'Gamma' });
        expect(labelled.confirmedBy).not.toBeNull();

        expect((await t.request(`/api/regions/${auto}`, { method: 'DELETE', as: 'editor' })).status).toBe(204);
        expect((await send('PATCH', `/api/regions/${auto}`, { confirm: true })).status).toBe(404);
    });

    it('queues no job when a region is drawn or its bounds move: tempo is read off the beat map', async () => {
        const tempoJobs = async () => (await t.db.selectFrom('jobs').select('type').execute()).map(j => j.type);
        await t.db.deleteFrom('jobs').execute();
        const whole = (await t.db.insertInto('regions')
            .values({ sessionId, startSeconds: 400, endSeconds: 600, source: 'auto' })
            .returning('id').executeTakeFirstOrThrow()).id;

        // a label or a confirmation doesn't change what was measured
        await json(await send('PATCH', `/api/regions/${whole}`, { confirm: true }), 200);
        await json(await send('PATCH', `/api/regions/${whole}`, { endSeconds: 600 }), 200);
        expect(await tempoJobs()).toEqual([]);

        // a split, as the player does it: shorten this one, draw the rest
        await json(await send('PATCH', `/api/regions/${whole}`, { endSeconds: 500 }), 200);
        const second = await json<SessionRegion>(await send('POST', `/api/sessions/${sessionId}/regions`, { startSeconds: 500, endSeconds: 600 }), 201);
        expect(await tempoJobs()).toEqual([]);

        // the session's beat map: 120 BPM up to 500 s, 100 BPM after
        const beats = [...Array.from({ length: 200 }, (_, i) => 400 + i * 0.5), ...Array.from({ length: 166 }, (_, i) => 500 + i * 0.6)];
        await t.db.insertInto('analysis').values({ sessionId, kind: 'beats', data: JSON.stringify({ beats }) }).execute();
        // both halves have their own tempo at once, in the edit's own response too
        const first = await json<SessionRegion>(await send('PATCH', `/api/regions/${whole}`, { confirm: true }), 200);
        expect(first.bpm).toBe(120);
        const moved = await json<SessionRegion>(await send('PATCH', `/api/regions/${second.id}`, { startSeconds: 510 }), 200);
        expect(moved.bpm).toBe(100);
        const drawn = await json<SessionRegion>(await send('POST', `/api/sessions/${sessionId}/regions`, { startSeconds: 610, endSeconds: 640 }), 201);
        expect(drawn.bpm).toBeNull();   // nobody plays there
        expect(await tempoJobs()).toEqual([]);
    });

    it('lets only the author or an admin change a note', async () => {
        const n = await json<SessionNote>(await send('POST', `/api/sessions/${sessionId}/notes`, { body: 'too fast', atSeconds: 12.5 }), 201);
        expect(n).toMatchObject({ body: 'too fast', atSeconds: 12.5, authorName: 'editor', regionId: null });
        expect((await send('POST', `/api/sessions/${sessionId}/notes`, { body: 'x', regionId: otherRegionId })).status).toBe(400);
        expect((await send('POST', `/api/sessions/${sessionId}/notes`, { body: '' })).status).toBe(400);

        expect((await send('PATCH', `/api/notes/${n.id}`, { body: 'mine' }, 'admin')).status).toBe(200);
        const second = await json<SessionNote>(await send('POST', `/api/sessions/${sessionId}/notes`, { body: 'admin note' }, 'admin'), 201);
        expect((await send('PATCH', `/api/notes/${second.id}`, { body: 'hijack' })).status).toBe(403);
        expect((await t.request(`/api/notes/${second.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(403);

        const edited = await json<SessionNote>(await send('PATCH', `/api/notes/${n.id}`, { atSeconds: null }), 200);
        expect(edited).toMatchObject({ body: 'mine', atSeconds: null });
        expect((await t.request(`/api/notes/${n.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(204);
    });

    it('saves mix snapshots pinned to times, one per time', async () => {
        const data = mix({ 'TRACK01.m4a': channel({ volumeDb: -4 }), 'TRACK09_10.m4a': channel({ solo: true }) });
        const m = await json<SessionMix>(await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'verse', data, atSeconds: 30 }), 201);
        expect(m).toMatchObject({ name: 'verse', atSeconds: 30, dataVersion: 1, data, authorName: 'editor' });
        expect((await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'dup', data, atSeconds: 30 })).status).toBe(409);
        // any number of unpinned mixes
        await json(await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'a', data }), 201);
        await json(await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'b', data }), 201);

        const foreign = await json<{ details: string[] }>(await send('POST', `/api/sessions/${sessionId}/mixes`, {
            name: 'x', data: mix({ 'TRACK02.m4a': channel() }), regionId: otherRegionId,
        }), 400);
        expect(foreign.details).toEqual([
            'data.channels["TRACK02.m4a"]: no such track in this session',
            'regionId: no such region in this session',
        ]);
        expect((await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'x', data: { channels: {} } })).status).toBe(400);

        const moved = await json<SessionMix>(await send('PATCH', `/api/mixes/${m.id}`, { atSeconds: 45, name: 'verse 2' }), 200);
        expect(moved).toMatchObject({ atSeconds: 45, name: 'verse 2' });
        await json(await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'chorus', data, atSeconds: 90 }), 201);
        expect((await send('PATCH', `/api/mixes/${m.id}`, { atSeconds: 90 })).status).toBe(409);

        // shows up in the session detail
        const detail = await json<{ mixes: SessionMix[] }>(await t.request(`/api/sessions/${sessionId}`, { as: 'listener' }), 200);
        expect(detail.mixes.find(x => x.id === m.id)).toMatchObject({ atSeconds: 45 });

        expect((await t.request(`/api/mixes/${m.id}`, { method: 'DELETE', as: 'editor' })).status).toBe(204);
    });

    it('turns a session mix into a template and applies it to another session', async () => {
        const data = mix({
            'TRACK01.m4a': channel({ volumeDb: -4 }),
            'TRACK09_10.m4a': channel({ pan: 0.5 }),
            'TRACK05.m4a': channel({ mute: true }),
        });
        const m = await json<SessionMix>(await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'base', data }), 201);

        const tpl = await json<WithUnmatched<MixTemplate>>(await send('POST', `/api/mixes/${m.id}/template`, { name: 'Band default' }), 201);
        expect(Object.keys(tpl.data.channels).sort()).toEqual(['Keys', 'Kick', 'Vox']);
        expect(tpl.unmatched).toEqual([]);
        expect((await send('POST', `/api/mixes/${tpl.id}/template`, { name: 'again' })).status).toBe(400);

        const list = await json<MixTemplate[]>(await t.request('/api/mix-templates', { as: 'listener' }), 200);
        expect(list.map(x => x.name)).toEqual(['Band default']);
        // templates take only name and data
        expect((await send('PATCH', `/api/mixes/${tpl.id}`, { atSeconds: 1 })).status).toBe(400);
        const renamed = await json<MixTemplate>(await send('PATCH', `/api/mixes/${tpl.id}`, { name: 'Default' }), 200);
        expect(renamed.name).toBe('Default');

        const applied = await json<WithUnmatched<SessionMix>>(await send('POST', `/api/sessions/${otherId}/mixes/from-template`, { templateId: tpl.id, atSeconds: 0 }), 201);
        expect(applied).toMatchObject({ name: 'Default', atSeconds: 0 });
        expect((applied.data as MixData).channels).toEqual({ 'TRACK02.m4a': channel({ pan: 0.5 }) });
        expect(applied.unmatched.sort()).toEqual(['Kick', 'Vox']);

        expect((await send('POST', `/api/sessions/${otherId}/mixes/from-template`, { templateId: m.id })).status).toBe(400);
        expect((await send('POST', `/api/sessions/${otherId}/mixes/from-template`, { templateId: tpl.id, atSeconds: 0 })).status).toBe(409);
    });
});
