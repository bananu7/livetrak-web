import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NameGroupResult, RegionGroup, SessionDetail, SessionRegion, Song, SuggestedRegions } from '../api/types.js';
import { queueIdentify } from '../analysis/identify.js';
import type { Role } from '../db/schema.js';
import { createTestApp, type TestApp } from '../test/app.js';

// The worker's writes are made here by hand: the backend only reads
// session_fingerprints and region_suggestions.
describe('song suggestions', () => {
    let t: TestApp;
    // a and b have fingerprints (the worker has identified them); c has not
    let a: number, b: number, c: number;
    let known: Song, other: Song;
    // in a: a proposal that sounds like `known`, one in a group, a take, one the worker hasn't seen
    let likeKnown: number, grouped: number, take: number, unseen: number;
    // in b: the other take of the group; in c: a proposal
    let groupedElsewhere: number, inC: number;

    const send = (method: string, path: string, body?: unknown, as: Role = 'editor') =>
        t.request(path, { method, as, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = async <T>(res: Response, status: number): Promise<T> => {
        const text = await res.text();
        expect(res.status, text).toBe(status);
        return JSON.parse(text) as T;
    };
    const region = async (sessionId: number, id: number) =>
        (await json<SessionDetail>(await send('GET', `/api/sessions/${sessionId}`), 200)).regions.find(r => r.id === id)!;
    const queued = async () => (await t.db.selectFrom('jobs').select(['type', 'payload', 'priority', 'dedupeKey'])
        .select(sql<boolean>`run_after > now()`.as('later')).orderBy('dedupeKey').execute());
    const identifyJob = (sessionId: number) =>
        ({ type: 'identify-session', payload: { sessionId }, priority: 5, dedupeKey: `identify-session:${sessionId}`, later: true });
    const userId = async (role: Role) =>
        (await t.db.selectFrom('users').select('id').where('email', '=', `${role}@example.com`).executeTakeFirstOrThrow()).id;

    async function suggest(regionId: number, s: { songId: number | null, confidence: number | null, groupId?: number, candidates?: unknown, evidence?: unknown }) {
        const r = await t.db.selectFrom('regions').select(['startSeconds', 'endSeconds']).where('id', '=', regionId).executeTakeFirstOrThrow();
        await t.db.insertInto('regionSuggestions').values({
            regionId, songId: s.songId, confidence: s.confidence, minConfidence: 0.984,
            candidates: JSON.stringify(s.candidates ?? []), evidence: JSON.stringify(s.evidence ?? {}), windowCount: 40,
            startSeconds: r.startSeconds, endSeconds: r.endSeconds, groupId: s.groupId ?? null, groupedAt: null,
            identifier: 'chroma-knn', identifierVersion: 1, thresholdsVersion: 1, trainingAsOf: new Date(),
        }).execute();
    }

    beforeAll(async () => {
        t = await createTestApp();
        [a, b, c] = (await t.db.insertInto('sessions')
            .values([{ folder: '260103_100000', recordedAt: '2026-01-03T10:00:00+01:00' }, { folder: '260102_100000', recordedAt: '2026-01-02T10:00:00+01:00' }, { folder: '260101_100000' }])
            .returning('id').execute()).map(s => s.id) as [number, number, number];
        for (const sessionId of [a, b])
            await t.db.insertInto('sessionFingerprints').values({
                sessionId, kind: 'chroma', version: 1, params: '{}', source: '[]', dimensions: 0, windowCount: 0,
                vectors: new Uint8Array(0), levelDb: new Uint8Array(0), valid: new Uint8Array(0), trackLevelDb: new Uint8Array(0), seconds: null,
            }).execute();
        known = await json<Song>(await send('POST', '/api/songs', { title: 'Song A' }), 201);
        other = await json<Song>(await send('POST', '/api/songs', { title: 'Song B' }), 201);
        const auto = { source: 'auto' as const, confidence: 0.8 };
        const ids = (await t.db.insertInto('regions').values([
            { sessionId: a, startSeconds: 100, endSeconds: 300, ...auto },
            { sessionId: a, startSeconds: 400, endSeconds: 600, ...auto },
            { sessionId: a, startSeconds: 700, endSeconds: 900, ...auto, songId: known.id, confirmedBy: await userId('editor'), confirmedAt: new Date() },
            { sessionId: a, startSeconds: 1000, endSeconds: 1100, ...auto },
            { sessionId: b, startSeconds: 50, endSeconds: 250, ...auto },
            { sessionId: c, startSeconds: 0, endSeconds: 100, ...auto },
        ]).returning('id').execute()).map(r => r.id);
        [likeKnown, grouped, take, unseen, groupedElsewhere, inC] = ids as [number, number, number, number, number, number];
        await suggest(likeKnown, {
            songId: known.id, confidence: 0.991,
            candidates: [{ songId: known.id, score: 0.82 }, { songId: other.id, score: 0.18 }, { songId: 999999, score: 0 }],
            evidence: {
                voteShare: 0.82, windowShare: 0.9, drumsShare: 0.12, pitchedActive: 1, pitchedTotal: 2,
                tracks: [{ file: 'TRACK04.m4a', name: 'Git A', levelDb: -21.5, loudDb: -19, active: true },
                    { file: 'TRACK05.m4a', name: 'Bas', levelDb: -60, loudDb: -18.2, active: false }, 'junk'],
            },
        });
        await suggest(grouped, { songId: known.id, confidence: 0.97, groupId: 5, candidates: [{ songId: known.id, score: 0.6 }] });
        await suggest(groupedElsewhere, { songId: null, confidence: null, groupId: 5 });
        // left over from before the take was confirmed: never shown
        await suggest(take, { songId: other.id, confidence: 0.999 });
    });
    afterAll(async () => { await t.close(); });
    beforeEach(async () => { await t.db.deleteFrom('jobs').execute(); });

    it('come with the session: known, repeats unnamed, or nothing yet', async () => {
        const detail = await json<SessionDetail>(await send('GET', `/api/sessions/${a}`, undefined, 'listener'), 200);
        const [first, second, third, fourth] = detail.regions;
        expect(first!.suggestion).toEqual({
            state: 'known', songId: known.id, songTitle: 'Song A', confidence: expect.closeTo(0.991, 5), minConfidence: expect.closeTo(0.984, 5),
            // the guess itself and a song that is gone are not runners-up
            runnersUp: [{ songId: other.id, songTitle: 'Song B', score: 0.18 }],
            evidence: {
                windows: 40, voteShare: 0.82, windowShare: 0.9, drumsShare: 0.12, pitchedActive: 1, pitchedTotal: 2,
                tracks: [{ file: 'TRACK04.m4a', name: 'Git A', levelDb: -21.5, loudDb: -19, active: true },
                    { file: 'TRACK05.m4a', name: 'Bas', levelDb: -60, loudDb: -18.2, active: false }],
            },
            groupId: null, groupTakes: [], stale: false,
            identifier: 'chroma-knn', identifierVersion: 1, computedAt: expect.any(String),
        });
        // a known song is still only a suggestion: the region itself is untouched
        expect(first).toMatchObject({ songId: null, confirmedAt: null, confirmedBy: null });
        // below the threshold the best guess is still given, but the state is the group's
        expect(second!.suggestion).toMatchObject({
            state: 'repeats-unnamed', songId: known.id, confidence: expect.closeTo(0.97, 5), groupId: 5,
            groupTakes: [{ regionId: groupedElsewhere, sessionId: b, sessionFolder: '260102_100000', sessionTitle: null,
                recordedAt: '2026-01-02T09:00:00.000Z', startSeconds: 50, endSeconds: 250 }],
            evidence: { windows: 40, voteShare: null, drumsShare: null, pitchedActive: null, tracks: [] },
        });
        // a take has no suggestion, whatever is stored; nor a region the worker hasn't looked at
        expect(third).toMatchObject({ id: take, songId: known.id, suggestion: null });
        expect(fourth).toMatchObject({ id: unseen, suggestion: null });
        expect((await region(b, groupedElsewhere)).suggestion).toMatchObject({
            state: 'repeats-unnamed', songId: null, songTitle: null, confidence: null, groupId: 5,
            groupTakes: [{ regionId: grouped, sessionId: a }],
        });
    });

    it('lists the groups', async () => {
        expect(await json<RegionGroup[]>(await send('GET', '/api/region-groups', undefined, 'listener'), 200)).toEqual([
            { groupId: 5, takes: [expect.objectContaining({ regionId: grouped, sessionId: a }), expect.objectContaining({ regionId: groupedElsewhere, sessionId: b })] },
        ]);
        expect((await t.request('/api/region-groups')).status).toBe(401);
    });

    it('lists the known suggestions of all sessions, most confident first, a page at a time', async () => {
        const path = '/api/suggestions';
        expect((await t.request(path)).status).toBe(401);
        for (const query of ['limit=0', 'limit=201', 'limit=x', 'offset=-1', 'offset=1.5'])
            expect((await send('GET', `${path}?${query}`)).status, query).toBe(400);
        // only likeKnown so far: the grouped one is below the threshold, the take's is never shown
        const one = await json<SuggestedRegions>(await send('GET', path, undefined, 'listener'), 200);
        expect(one).toEqual({
            total: 1,
            suggestions: [{
                regionId: likeKnown, sessionId: a, sessionFolder: '260103_100000', sessionTitle: null, recordedAt: '2026-01-03T09:00:00.000Z',
                startSeconds: 100, endSeconds: 300, songId: known.id, songTitle: 'Song A',
                confidence: expect.closeTo(0.991, 5), minConfidence: expect.closeTo(0.984, 5),
                evidence: expect.objectContaining({ windows: 40, drumsShare: 0.12, pitchedActive: 1, pitchedTotal: 2 }),
                stale: false, computedAt: expect.any(String),
            }],
        });
        expect(one.suggestions[0]!.evidence.tracks.map(x => x.file)).toEqual(['TRACK04.m4a', 'TRACK05.m4a']);

        // more of them, in other sessions: one more confident, one less, one rejected, one moved since
        const more = (await t.db.insertInto('regions').values([
            { sessionId: b, startSeconds: 2000, endSeconds: 2100, source: 'auto' as const },
            { sessionId: c, startSeconds: 2000, endSeconds: 2100, source: 'auto' as const },
            { sessionId: c, startSeconds: 3000, endSeconds: 3100, source: 'auto' as const, rejectedAt: new Date() },
            { sessionId: b, startSeconds: 4000, endSeconds: 4100, source: 'manual' as const },
        ]).returning('id').execute()).map(r => r.id) as [number, number, number, number];
        await suggest(more[0], { songId: other.id, confidence: 0.999 });
        await suggest(more[1], { songId: known.id, confidence: 0.985 });
        await suggest(more[2], { songId: known.id, confidence: 0.9999 });
        await suggest(more[3], { songId: known.id, confidence: 0.985 });
        await t.db.updateTable('regions').set({ endSeconds: 4150 }).where('id', '=', more[3]).execute();
        const all = await json<SuggestedRegions>(await send('GET', path), 200);
        // equally confident: the dated session before the undated one
        expect(all.suggestions.map(s => s.regionId)).toEqual([more[0], likeKnown, more[3], more[1]]);
        expect(all.total).toBe(4);
        expect(all.suggestions[0]).toMatchObject({ sessionId: b, songTitle: 'Song B', stale: false, evidence: { windows: 40, drumsShare: null, tracks: [] } });
        expect(all.suggestions[2]).toMatchObject({ startSeconds: 4000, endSeconds: 4150, stale: true });
        expect(all.suggestions[3]).toMatchObject({ sessionId: c, recordedAt: null });

        const page = await json<SuggestedRegions>(await send('GET', `${path}?limit=2&offset=1`), 200);
        expect(page.suggestions.map(s => s.regionId)).toEqual([likeKnown, more[3]]);
        expect(page.total).toBe(4);
        // past the end: nothing, but still the total
        expect(await json<SuggestedRegions>(await send('GET', `${path}?offset=10`), 200)).toEqual({ total: 4, suggestions: [] });
        await t.db.deleteFrom('regions').where('id', 'in', more).execute();
    });

    it('moving an unlabelled region marks its suggestion stale and queues its session only', async () => {
        const moved = await json<SessionRegion>(await send('PATCH', `/api/regions/${likeKnown}`, { endSeconds: 310 }), 200);
        expect(moved.suggestion).toMatchObject({ state: 'known', stale: true });
        expect(await queued()).toEqual([identifyJob(a)]);
        // again within the delay: still one job
        await send('PATCH', `/api/regions/${likeKnown}`, { endSeconds: 300 });
        expect(await queued()).toEqual([identifyJob(a)]);
        expect((await region(a, likeKnown)).suggestion!.stale).toBe(false);
        // confirming it as it is changes nothing the worker reads
        await t.db.deleteFrom('jobs').execute();
        await send('PATCH', `/api/regions/${likeKnown}`, { confirm: false });
        expect(await queued()).toEqual([]);
        // a session the worker hasn't fingerprinted is never queued by an edit
        await send('PATCH', `/api/regions/${inC}`, { endSeconds: 110 });
        await send('PATCH', `/api/regions/${inC}`, { confirm: false });
        expect(await queued()).toEqual([]);
    });

    it('accepting a suggestion labels the region as the caller\'s decision', async () => {
        const path = `/api/regions/${likeKnown}/suggestion/accept`;
        expect((await send('POST', path, { songId: known.id }, 'listener')).status).toBe(403);
        expect((await send('POST', path, {})).status).toBe(400);
        // not what is suggested; a take; a region with no suggestion; no such region
        expect((await send('POST', path, { songId: other.id })).status).toBe(409);
        expect((await send('POST', `/api/regions/${take}/suggestion/accept`, { songId: other.id })).status).toBe(404);
        expect((await send('POST', `/api/regions/${unseen}/suggestion/accept`, { songId: known.id })).status).toBe(409);
        expect((await send('POST', '/api/regions/999999/suggestion/accept', { songId: known.id })).status).toBe(404);
        expect(await queued()).toEqual([]);

        const accepted = await json<SessionRegion>(await send('POST', path, { songId: known.id }), 200);
        expect(accepted).toMatchObject({
            id: likeKnown, songId: known.id, songTitle: 'Song A', confirmedBy: await userId('editor'), suggestion: null,
        });
        expect(accepted.confirmedAt).not.toBeNull();
        // a new take: every fingerprinted session with a region to suggest for, and this one
        expect(await queued()).toEqual([identifyJob(b), identifyJob(a)].sort((x, y) => x.dedupeKey < y.dedupeKey ? -1 : 1));
        // it can't be accepted twice
        expect((await send('POST', path, { songId: known.id })).status).toBe(404);
        // and it is no longer a suggestion to review
        expect(await json<SuggestedRegions>(await send('GET', '/api/suggestions'), 200)).toEqual({ total: 0, suggestions: [] });
    });

    it('other changes to the takes queue the sessions that depend on them', async () => {
        const both = [identifyJob(b), identifyJob(a)].sort((x, y) => x.dedupeKey < y.dedupeKey ? -1 : 1);
        const step = async (method: string, path: string, body: unknown, expected: unknown[]) => {
            await t.db.deleteFrom('jobs').execute();
            expect((await send(method, path, body)).status).toBeLessThan(300);
            expect(await queued(), `${method} ${path}`).toEqual(expected);
        };
        // relabelled, moved, unconfirmed and confirmed again, rejected
        await step('PATCH', `/api/regions/${take}`, { songId: other.id }, both);
        await step('PATCH', `/api/regions/${take}`, { startSeconds: 705 }, both);
        await step('PATCH', `/api/regions/${take}`, { confirm: false }, both);
        await step('PATCH', `/api/regions/${take}`, { confirm: true }, both);
        await step('POST', `/api/regions/${take}/reject`, undefined, both);
        // restored: unlabelled, so only its own session; a note-less confirm changes nothing
        await step('POST', `/api/regions/${take}/restore`, undefined, [identifyJob(a)]);
        await step('PATCH', `/api/regions/${take}`, { confirm: true }, []);
        // a new take drawn by hand in a session without fingerprints still changes what is known
        const drawn = await json<SessionRegion>(await send('POST', `/api/sessions/${c}/regions`, { startSeconds: 200, endSeconds: 300, songId: other.id }), 201);
        expect(await queued()).toEqual(both);
        await step('DELETE', `/api/regions/${drawn.id}`, undefined, both);
        // an unlabelled one drawn by hand: its session, if fingerprinted
        await step('POST', `/api/sessions/${c}/regions`, { startSeconds: 400, endSeconds: 500 }, []);
        await step('POST', `/api/sessions/${b}/regions`, { startSeconds: 400, endSeconds: 500 }, [identifyJob(b)]);
        // a new song alone is known by nothing yet; deleting one that has takes is a change
        await t.db.deleteFrom('jobs').execute();
        const fresh = await json<Song>(await send('POST', '/api/songs', { title: 'Song C' }), 201);
        expect(await queued()).toEqual([]);
        await step('DELETE', `/api/songs/${fresh.id}`, undefined, []);
    });

    it('naming a group creates or picks the song and labels its takes', async () => {
        const path = '/api/region-groups/5/name';
        expect((await send('POST', path, { title: 'Song D' }, 'listener')).status).toBe(403);
        for (const body of [{}, { songId: known.id, title: 'x' }, { title: 'Song D', regionIds: [] }, { title: 'Song D', regionIds: [likeKnown] }, { songId: 999999 }])
            expect((await send('POST', path, body)).status, JSON.stringify(body)).toBe(400);
        expect((await send('POST', '/api/region-groups/77/name', { title: 'Song D' })).status).toBe(404);
        expect((await send('POST', path, { title: 'Song A' })).status).toBe(409);
        expect(await t.db.selectFrom('regions').select('id').where('id', 'in', [grouped, groupedElsewhere]).where('songId', 'is not', null).execute()).toEqual([]);

        const named = await json<NameGroupResult>(await send('POST', path, { title: ' Song D ' }), 200);
        expect(named.song).toMatchObject({ title: 'Song D', regionCount: 2, sessionCount: 2 });
        expect(named.regionIds).toEqual([grouped, groupedElsewhere].sort((x, y) => x - y));
        for (const [sessionId, id] of [[a, grouped], [b, groupedElsewhere]] as const)
            expect(await region(sessionId, id)).toMatchObject({ songId: named.song.id, songTitle: 'Song D', confirmedBy: await userId('editor'), suggestion: null });
        expect((await queued()).map(j => j.dedupeKey)).toEqual([`identify-session:${a}`, `identify-session:${b}`].sort());
        // the group is gone
        expect((await send('POST', path, { title: 'Song E' })).status).toBe(404);
        expect(await json<RegionGroup[]>(await send('GET', '/api/region-groups'), 200)).toEqual([]);
    });

    it('names only the takes listed, with an existing song; one take left is no group', async () => {
        const ids = (await t.db.insertInto('regions').values([1, 2, 3].map(i => (
            { sessionId: b, startSeconds: 1000 * i, endSeconds: 1000 * i + 100, source: 'auto' as const }))).returning('id').execute()).map(r => r.id);
        for (const id of ids)
            await suggest(id, { songId: null, confidence: null, groupId: 9 });
        const named = await json<NameGroupResult>(await send('POST', '/api/region-groups/9/name', { songId: other.id, regionIds: [ids[0]] }), 200);
        expect(named).toMatchObject({ song: { id: other.id }, regionIds: [ids[0]] });
        expect((await region(b, ids[1]!)).suggestion).toMatchObject({ state: 'repeats-unnamed', groupTakes: [{ regionId: ids[2] }] });
        await send('POST', `/api/regions/${ids[2]}/reject`);
        expect((await region(b, ids[1]!)).suggestion).toMatchObject({ state: 'none', groupId: null, groupTakes: [] });
    });
});

describe('queueIdentify (npm run identify)', () => {
    let t: TestApp;
    let ids: number[];

    beforeAll(async () => {
        t = await createTestApp();
        // nothing is queued by migrating or starting up
        expect(await t.db.selectFrom('jobs').select('id').execute()).toEqual([]);
        ids = (await t.db.insertInto('sessions')
            .values([{ folder: '240101_100000' }, { folder: '250101_100000' }, { folder: '260101_100000' }])
            .returning('id').execute()).map(r => r.id);
        // the first two have a region; the first has fingerprints already
        await t.db.insertInto('regions').values(ids.slice(0, 2).map(sessionId => (
            { sessionId, startSeconds: 0, endSeconds: 100, source: 'auto' as const }))).execute();
        await t.db.insertInto('sessionFingerprints').values({
            sessionId: ids[0]!, kind: 'chroma', version: 1, params: '{}', source: '[]', dimensions: 0, windowCount: 0,
            vectors: new Uint8Array(0), levelDb: new Uint8Array(0), valid: new Uint8Array(0), trackLevelDb: new Uint8Array(0), seconds: null,
        }).execute();
    });
    afterAll(async () => { await t.close(); });

    const jobs = () => t.db.selectFrom('jobs').select(['type', 'payload', 'priority', 'dedupeKey']).orderBy('id').execute();

    it('queues sessions with regions and no fingerprints, once, below everything else', async () => {
        expect(await queueIdentify(t.db)).toEqual({ queued: 1, alreadyQueued: 0, done: 1, noRegions: 1 });
        expect(await jobs()).toEqual([
            { type: 'identify-session', payload: { sessionId: ids[1] }, priority: 0, dedupeKey: `identify-session:${ids[1]}` },
        ]);
        expect(await queueIdentify(t.db)).toEqual({ queued: 0, alreadyQueued: 1, done: 1, noRegions: 1 });
    });

    it('--force includes fingerprinted sessions, --folder picks', async () => {
        expect(await queueIdentify(t.db, { force: true, folders: ['240101_100000'] })).toEqual({ queued: 1, alreadyQueued: 0, done: 0, noRegions: 0 });
        expect(await queueIdentify(t.db, { folders: ['260101_100000'] })).toEqual({ queued: 0, alreadyQueued: 0, done: 0, noRegions: 1 });
    });

    it('leaves held analysis jobs as they are', async () => {
        await t.db.deleteFrom('jobs').execute();
        await sql`insert into jobs (type, payload, dedupe_key, run_after)
                  values ('analyze-session', ${JSON.stringify({ sessionId: ids[1] })}::jsonb, ${`analyze-session:${ids[1]}`}, 'infinity')`.execute(t.db);
        await queueIdentify(t.db, { force: true });
        const held = await sql<{ held: boolean, status: string }>`select run_after = 'infinity' as held, status from jobs where type = 'analyze-session'`.execute(t.db);
        expect(held.rows).toEqual([{ held: true, status: 'queued' }]);
    });
});
