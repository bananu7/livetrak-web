import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
    RejectedRegion, SessionDetail, SessionGolden, SessionMix, SessionNote, SessionRegion, SessionSummary, Song, SongDetail,
} from '../api/types.js';
import type { Role } from '../db/schema.js';
import { queueMissingRegionTempo } from '../analysis/regionTempo.js';
import { mix } from '../test/mix.js';
import { createTestApp, type TestApp } from '../test/app.js';

// Golden sessions and rejected ("not a song") regions: the ground truth the
// analysis is evaluated against.
describe('ground truth', () => {
    let t: TestApp;
    let sessionId: number;

    const send = (method: string, path: string, body?: unknown, as: Role = 'editor') =>
        t.request(path, {
            method, as,
            ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        });
    const json = async <T>(res: Response, status: number): Promise<T> => {
        const text = await res.text();
        expect(res.status, text).toBe(status);
        return JSON.parse(text) as T;
    };
    const detail = async () => json<SessionDetail>(await t.request(`/api/sessions/${sessionId}`, { as: 'listener' }), 200);
    const summary = async () =>
        (await json<SessionSummary[]>(await t.request('/api/sessions', { as: 'listener' }), 200)).find(s => s.id === sessionId)!;
    const region = async (startSeconds: number, endSeconds: number, songId?: number) =>
        json<SessionRegion>(await send('POST', `/api/sessions/${sessionId}/regions`, { startSeconds, endSeconds, songId }), 201);

    beforeAll(async () => {
        t = await createTestApp();
        sessionId = (await t.db.insertInto('sessions').values({ folder: '261206_104345' }).returning('id').executeTakeFirstOrThrow()).id;
        await t.db.insertInto('tracks').values({ sessionId, file: 'TRACK01.m4a', channel: 1, name: 'Kick', position: 0 }).execute();
    });
    afterAll(async () => { await t.close(); });

    describe('golden sessions', () => {
        it('is for admins only', async () => {
            expect((await send('PUT', `/api/sessions/${sessionId}/golden`, undefined, 'editor')).status).toBe(403);
            expect((await send('DELETE', `/api/sessions/${sessionId}/golden`, undefined, 'editor')).status).toBe(403);
            expect((await t.request(`/api/sessions/${sessionId}/golden`, { method: 'PUT' })).status).toBe(401);
            expect((await detail()).goldenAt).toBeNull();
        });

        it('marks and unmarks a session, and shows it in the list and the detail', async () => {
            expect((await summary()).goldenAt).toBeNull();
            const marked = await json<SessionGolden>(await send('PUT', `/api/sessions/${sessionId}/golden`, undefined, 'admin'), 200);
            expect(marked.id).toBe(sessionId);
            expect(Date.parse(marked.goldenAt!)).not.toBeNaN();
            expect((await detail()).goldenAt).toBe(marked.goldenAt);
            expect((await summary()).goldenAt).toBe(marked.goldenAt);

            const row = await t.db.selectFrom('sessions').select(['goldenBy']).where('id', '=', sessionId).executeTakeFirstOrThrow();
            const admin = await t.db.selectFrom('users').select('id').where('role', '=', 'admin').executeTakeFirstOrThrow();
            expect(row.goldenBy).toBe(admin.id);

            // marking again keeps the first mark
            const again = await json<SessionGolden>(await send('PUT', `/api/sessions/${sessionId}/golden`, undefined, 'admin'), 200);
            expect(again.goldenAt).toBe(marked.goldenAt);

            expect(await json<SessionGolden>(await send('DELETE', `/api/sessions/${sessionId}/golden`, undefined, 'admin'), 200))
                .toEqual({ id: sessionId, goldenAt: null });
            expect((await detail()).goldenAt).toBeNull();
            const cleared = await t.db.selectFrom('sessions').select(['goldenAt', 'goldenBy']).where('id', '=', sessionId).executeTakeFirstOrThrow();
            expect(cleared).toEqual({ goldenAt: null, goldenBy: null });
        });

        it('answers 400 and 404 for bad and unknown sessions', async () => {
            expect((await send('PUT', '/api/sessions/abc/golden', undefined, 'admin')).status).toBe(400);
            expect((await send('PUT', '/api/sessions/999999/golden', undefined, 'admin')).status).toBe(404);
            expect((await send('DELETE', '/api/sessions/999999/golden', undefined, 'admin')).status).toBe(404);
        });
    });

    describe('rejected regions', () => {
        it('needs the editor role to reject or restore; listeners can list', async () => {
            const r = await region(1000, 1100);
            expect((await send('POST', `/api/regions/${r.id}/reject`, undefined, 'listener')).status).toBe(403);
            expect((await send('POST', `/api/regions/${r.id}/restore`, undefined, 'listener')).status).toBe(403);
            expect((await t.request(`/api/sessions/${sessionId}/rejected-regions`)).status).toBe(401);
            expect((await t.request(`/api/sessions/${sessionId}/rejected-regions`, { as: 'listener' })).status).toBe(200);
            expect((await send('DELETE', `/api/regions/${r.id}`)).status).toBe(204);
        });

        it('hides a rejected region from every read but keeps the row', async () => {
            const song = await json<Song>(await send('POST', '/api/songs', { title: 'Rejected once' }), 201);
            const keep = await region(0, 100, song.id);
            const jam = await region(200, 300, song.id);
            const before = await summary();

            expect((await send('POST', `/api/regions/${jam.id}/reject`)).status).toBe(204);

            expect((await detail()).regions.map(r => r.id)).toEqual([keep.id]);
            expect((await summary()).regionCount).toBe(before.regionCount - 1);
            expect((await summary()).songTitles).toEqual(['Rejected once']);
            const songDetail = await json<SongDetail>(await t.request(`/api/songs/${song.id}`, { as: 'listener' }), 200);
            expect(songDetail.takes.map(x => x.regionId)).toEqual([keep.id]);
            const songs = await json<Song[]>(await t.request('/api/songs', { as: 'listener' }), 200);
            expect(songs.find(s => s.id === song.id)!.regionCount).toBe(1);

            const row = await t.db.selectFrom('regions').selectAll().where('id', '=', jam.id).executeTakeFirstOrThrow();
            const editor = await t.db.selectFrom('users').select('id').where('role', '=', 'editor').executeTakeFirstOrThrow();
            expect(row.rejectedAt).not.toBeNull();
            expect(row.rejectedBy).toBe(editor.id);
            // "not a song": the label goes
            expect(row.songId).toBeNull();

            const rejected = await json<RejectedRegion[]>(await t.request(`/api/sessions/${sessionId}/rejected-regions`, { as: 'listener' }), 200);
            expect(rejected).toHaveLength(1);
            expect(rejected[0]).toMatchObject({ id: jam.id, startSeconds: 200, endSeconds: 300, source: 'manual', rejectedBy: editor.id, rejectedByName: 'editor' });
            expect(Date.parse(rejected[0]!.rejectedAt)).not.toBeNaN();
        });

        it("won't edit, reject again, or attach things to a rejected region", async () => {
            const r = await region(400, 500);
            expect((await send('POST', `/api/regions/${r.id}/reject`)).status).toBe(204);
            expect((await send('POST', `/api/regions/${r.id}/reject`)).status).toBe(404);
            expect((await send('PATCH', `/api/regions/${r.id}`, { endSeconds: 510 })).status).toBe(404);
            expect((await t.request(`/api/regions/${r.id}/tempo`, { as: 'listener' })).status).toBe(404);
            expect((await send('POST', `/api/sessions/${sessionId}/notes`, { body: 'x', regionId: r.id })).status).toBe(400);
            expect((await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'm', data: mix({}), regionId: r.id })).status).toBe(400);
            expect((await send('POST', '/api/regions/abc/reject')).status).toBe(400);
            expect((await send('POST', '/api/regions/999999/reject')).status).toBe(404);
        });

        it('detaches the mixes and notes of a region when it is rejected', async () => {
            const r = await region(600, 700);
            const note = await json<SessionNote>(await send('POST', `/api/sessions/${sessionId}/notes`, { body: 'nice', atSeconds: 650, regionId: r.id }), 201);
            const m = await json<SessionMix>(await send('POST', `/api/sessions/${sessionId}/mixes`, { name: 'song mix', data: mix({}), regionId: r.id }), 201);

            expect((await send('POST', `/api/regions/${r.id}/reject`)).status).toBe(204);

            const d = await detail();
            expect(d.notes.find(n => n.id === note.id)).toMatchObject({ regionId: null, atSeconds: 650 });
            expect(d.mixes.find(x => x.id === m.id)).toMatchObject({ regionId: null, name: 'song mix' });
        });

        it('restores a rejected region as a confirmed, unlabelled one', async () => {
            const auto = await t.db.insertInto('regions')
                .values({ sessionId, startSeconds: 800, endSeconds: 900, source: 'auto', confidence: 0.4 })
                .returning('id').executeTakeFirstOrThrow();
            expect((await send('POST', `/api/regions/${auto.id}/restore`)).status).toBe(404);
            expect((await send('POST', `/api/regions/${auto.id}/reject`)).status).toBe(204);
            await t.db.deleteFrom('jobs').execute();

            const restored = await json<SessionRegion>(await send('POST', `/api/regions/${auto.id}/restore`), 200);
            expect(restored).toMatchObject({ id: auto.id, startSeconds: 800, endSeconds: 900, songId: null, source: 'auto' });
            expect(restored.confirmedAt).not.toBeNull();
            expect((await detail()).regions.map(r => r.id)).toContain(auto.id);
            const rejected = await json<RejectedRegion[]>(await t.request(`/api/sessions/${sessionId}/rejected-regions`, { as: 'listener' }), 200);
            expect(rejected.map(r => r.id)).not.toContain(auto.id);
            const row = await t.db.selectFrom('regions').select(['rejectedAt', 'rejectedBy']).where('id', '=', auto.id).executeTakeFirstOrThrow();
            expect(row).toEqual({ rejectedAt: null, rejectedBy: null });
            // back in play: its tempo gets measured
            const jobs = await t.db.selectFrom('jobs').select(['type', 'dedupeKey']).execute();
            expect(jobs).toEqual([{ type: 'region-tempo', dedupeKey: `region-tempo:${auto.id}` }]);
        });

        it('still deletes for real, rejected or not', async () => {
            const r = await region(1200, 1300);
            expect((await send('POST', `/api/regions/${r.id}/reject`)).status).toBe(204);
            expect((await send('DELETE', `/api/regions/${r.id}`)).status).toBe(204);
            expect(await t.db.selectFrom('regions').select('id').where('id', '=', r.id).executeTakeFirst()).toBeUndefined();
        });

        it('leaves rejected regions out of the tempo backfill', async () => {
            const r = await region(1400, 1500);
            expect((await send('POST', `/api/regions/${r.id}/reject`)).status).toBe(204);
            await t.db.deleteFrom('jobs').execute();
            await queueMissingRegionTempo(t.db);
            const keys = (await t.db.selectFrom('jobs').select('dedupeKey').execute()).map(j => j.dedupeKey);
            expect(keys.length).toBeGreaterThan(0);
            expect(keys).not.toContain(`region-tempo:${r.id}`);
        });

        it("can't hold a song label while rejected (database constraint)", async () => {
            const song = await json<Song>(await send('POST', '/api/songs', { title: 'Constraint' }), 201);
            await expect(t.db.insertInto('regions')
                .values({ sessionId, startSeconds: 0, endSeconds: 1, source: 'manual', songId: song.id, rejectedAt: new Date() })
                .execute()).rejects.toThrow();
        });

        it('answers 400 and 404 when listing for bad and unknown sessions', async () => {
            expect((await t.request('/api/sessions/abc/rejected-regions', { as: 'listener' })).status).toBe(400);
            expect((await t.request('/api/sessions/999999/rejected-regions', { as: 'listener' })).status).toBe(404);
        });
    });
});
