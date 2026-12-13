import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionDetail, SessionSummary } from '../api/types.js';
import { DEFAULT_STREAM_RANGE_BYTES } from '../files.js';
import { createTestApp, type TestApp } from '../test/app.js';

const FOLDER = '261206_104345';
// bigger than one read chunk, so streaming takes several pulls
const AUDIO_SIZE = 600 * 1024 + 7;
const audio = Uint8Array.from({ length: AUDIO_SIZE }, (_, i) => i % 251);
const MTIME = new Date('2026-12-06T10:43:45Z');

describe('session read API', () => {
    let t: TestApp;
    let sessionId: number;
    let olderId: number;
    let escapingId: number;
    let missingId: number;
    let editorId: string;

    beforeAll(async () => {
        t = await createTestApp();
        const root = t.deps.sessionRoot;
        const dir = join(root, FOLDER);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'TRACK01.m4a'), audio);
        await writeFile(join(dir, 'TRACK09_10.m4a'), 'stereo');
        await writeFile(join(dir, 'TRACK01.peaks-overview.dat'), 'peaks');
        await writeFile(join(dir, 'PRJDATA.ZDT'), 'zdt');
        await writeFile(join(dir, 'TRACK05.m4a'), '');
        await writeFile(join(dir, 'tracks.json'), '[]');
        await writeFile(join(dir, 'notes.txt'), 'private');
        await utimes(join(dir, 'TRACK01.m4a'), MTIME, MTIME);
        // a whitelisted name pointing outside the folder, and one pointing inside it
        await writeFile(join(t.dir, 'secret.txt'), 'secret');
        await symlink(join(t.dir, 'secret.txt'), join(dir, 'TRACK02.m4a'));
        await symlink(join(dir, 'TRACK09_10.m4a'), join(dir, 'TRACK03.m4a'));
        // a whitelisted directory name
        await mkdir(join(dir, 'TRACK04.m4a'));
        // a sibling folder outside the root, and a session folder symlinked to it
        await mkdir(join(t.dir, 'outside'));
        await writeFile(join(t.dir, 'outside', 'TRACK01.m4a'), 'outside');
        await symlink(join(t.dir, 'outside'), join(root, '261101_000000'));

        await t.cookie('editor');
        editorId = (await t.db.selectFrom('users').select('id').where('email', '=', 'editor@example.com').executeTakeFirstOrThrow()).id;

        const insert = (folder: string, recordedAt: string | null, title: string | null = null) =>
            t.db.insertInto('sessions').values({ folder, recordedAt, title }).returning('id').executeTakeFirstOrThrow().then(r => r.id);
        sessionId = await insert(FOLDER, '2026-12-06T09:43:45Z', 'Friday');
        olderId = await insert('261101_000000', '2026-11-01T00:00:00Z');
        escapingId = await insert('../outside', null);
        missingId = await insert('251010_101010', '2025-10-10T08:10:10Z');

        await t.db.insertInto('tracks').values([
            { sessionId, file: 'TRACK09_10.m4a', channel: 9, channelCount: 2, name: 'Keys', position: 1 },
            { sessionId, file: 'TRACK01.m4a', channel: 1, name: 'OHL', position: 0 },
            { sessionId, file: 'TRACK05.m4a', channel: 5, name: 'spare', position: null },
        ]).execute();
        await t.db.insertInto('markers').values([
            { sessionId, markerIndex: 1, positionSeconds: 90.5, label: null },
            { sessionId, markerIndex: 0, positionSeconds: 12, label: 'start' },
        ]).execute();
        const songs = await t.db.insertInto('songs').values([{ title: 'Zebra' }, { title: 'Alpha' }]).returning('id').execute();
        const regions = await t.db.insertInto('regions').values([
            { sessionId, startSeconds: 300, endSeconds: 400, songId: songs[0].id, source: 'auto', confidence: 0.8 },
            { sessionId, startSeconds: 10, endSeconds: 200, songId: songs[1].id, source: 'manual', confirmedBy: editorId, confirmedAt: '2026-12-07T10:00:00Z' },
            { sessionId, startSeconds: 500, endSeconds: 600, songId: null, source: 'auto' },
            { sessionId: olderId, startSeconds: 0, endSeconds: 10, songId: songs[1].id, source: 'manual' },
        ]).returning('id').execute();
        await t.db.insertInto('notes').values([
            { sessionId, regionId: regions[1].id, atSeconds: 15, authorId: editorId, body: 'too fast', createdAt: '2026-12-07T10:00:00Z' },
            { sessionId, body: 'orphan', authorId: null, createdAt: '2026-12-08T10:00:00Z' },
        ]).execute();
        await t.db.insertInto('mixes').values([
            { sessionId, name: 'rough', authorId: editorId, data: JSON.stringify({ tracks: { 'TRACK01.m4a': { gain: -3 } } }), createdAt: '2026-12-07T10:00:00Z' },
            { sessionId, name: 'newer', data: JSON.stringify({}), createdAt: '2026-12-08T10:00:00Z' },
        ]).execute();
    });
    afterAll(async () => { await t.close(); });

    const file = (name: string, init: RequestInit = {}, id = sessionId) =>
        t.request(`/api/sessions/${id}/files/${name}`, { as: 'listener', ...init });
    const bytes = async (res: Response) => new Uint8Array(await res.arrayBuffer());

    describe('auth', () => {
        it.each([
            '/api/sessions', '/api/sessions/1', `/api/sessions/1/files/TRACK01.m4a`,
        ])('401 without a session: %s', async path => {
            expect((await t.request(path)).status).toBe(401);
        });

        it('lets every role read', async () => {
            for (const as of ['listener', 'editor', 'admin'] as const)
                expect((await t.request('/api/sessions', { as })).status).toBe(200);
        });
    });

    describe('GET /api/sessions', () => {
        it('lists sessions newest first with counts', async () => {
            const res = await t.request('/api/sessions', { as: 'listener' });
            expect(res.status).toBe(200);
            const list = await res.json() as SessionSummary[];
            expect(list.map(s => s.id)).toEqual([sessionId, olderId, missingId, escapingId]);
            expect(list[0]).toEqual({
                id: sessionId, folder: FOLDER, recordedAt: '2026-12-06T09:43:45.000Z', title: 'Friday', goldenAt: null,
                trackCount: 3, regionCount: 3, noteCount: 2, songTitles: ['Alpha', 'Zebra'], durationSeconds: null,
            });
            expect(list[1]).toMatchObject({ trackCount: 0, regionCount: 1, noteCount: 0, songTitles: ['Alpha'] });
            expect(list[3]).toMatchObject({ recordedAt: null, songTitles: [] });
        });
    });

    describe('GET /api/sessions durations', () => {
        it('gives the longest track from the overview peaks, ignoring malformed rows', async () => {
            const t2 = await createTestApp();
            try {
                const sid = await t2.db.insertInto('sessions').values({ folder: '261201_100000', recordedAt: null, title: null })
                    .returning('id').executeTakeFirstOrThrow().then(r => r.id);
                const [a, b, c] = await t2.db.insertInto('tracks').values([
                    { sessionId: sid, file: 'TRACK01.m4a', channel: 1, name: 'a', position: 0 },
                    { sessionId: sid, file: 'TRACK02.m4a', channel: 2, name: 'b', position: 1 },
                    { sessionId: sid, file: 'TRACK03.m4a', channel: 3, name: 'c', position: 2 },
                ]).returning('id').execute();
                const peaks = (length: number) => JSON.stringify({ sampleRate: 44100, samplesPerPixel: 16384, length });
                await t2.db.insertInto('analysis').values([
                    { sessionId: sid, trackId: a.id, kind: 'peaks-overview', data: peaks(100) },
                    { sessionId: sid, trackId: b.id, kind: 'peaks-overview', data: peaks(200) },
                    // other kinds and malformed rows don't count
                    { sessionId: sid, trackId: a.id, kind: 'peaks', data: JSON.stringify({ sampleRate: 44100, samplesPerPixel: 1024, length: 999999 }) },
                    { sessionId: sid, trackId: c.id, kind: 'peaks-overview', data: JSON.stringify({ sampleRate: 0, samplesPerPixel: 'x', length: 'lots' }) },
                ]).execute();
                const list = await (await t2.request('/api/sessions', { as: 'listener' })).json() as SessionSummary[];
                expect(list).toHaveLength(1);
                expect(list[0].durationSeconds).toBeCloseTo(200 * 16384 / 44100, 6);
            } finally {
                await t2.close();
            }
        });
    });

    describe('GET /api/sessions/:id', () => {
        it('returns the session with everything about it', async () => {
            const res = await t.request(`/api/sessions/${sessionId}`, { as: 'listener' });
            expect(res.status).toBe(200);
            const s = await res.json() as SessionDetail;
            expect(s).toMatchObject({ id: sessionId, folder: FOLDER, title: 'Friday', recordedAt: '2026-12-06T09:43:45.000Z' });
            expect(s.tracks.map(tr => [tr.file, tr.position, tr.hidden, tr.channelCount])).toEqual([
                ['TRACK01.m4a', 0, false, 1],
                ['TRACK09_10.m4a', 1, false, 2],
                ['TRACK05.m4a', null, true, 1],
            ]);
            expect(s.tracks[0]).toEqual({ id: expect.any(Number), file: 'TRACK01.m4a', channel: 1, channelCount: 1, name: 'OHL', position: 0, hidden: false, hasPeaks: false, drums: true });
            expect(s.markers.map(m => [m.markerIndex, m.positionSeconds, m.label])).toEqual([[0, 12, 'start'], [1, 90.5, null]]);
            expect(s.regions.map(r => [r.startSeconds, r.songTitle, r.source])).toEqual([
                [10, 'Alpha', 'manual'], [300, 'Zebra', 'auto'], [500, null, 'auto'],
            ]);
            expect(s.regions[0]).toMatchObject({ confirmedBy: editorId, confirmedAt: '2026-12-07T10:00:00.000Z', confidence: null });
            expect(s.regions[1].confidence).toBeCloseTo(0.8);
            expect(s.notes).toEqual([
                expect.objectContaining({ body: 'too fast', authorId: editorId, authorName: 'editor', atSeconds: 15, createdAt: '2026-12-07T10:00:00.000Z' }),
                expect.objectContaining({ body: 'orphan', authorId: null, authorName: null, regionId: null, atSeconds: null }),
            ]);
            expect(s.mixes.map(m => m.name)).toEqual(['newer', 'rough']);
            expect(s.mixes[1]).toMatchObject({ authorName: 'editor', dataVersion: 1, data: { tracks: { 'TRACK01.m4a': { gain: -3 } } } });
            // servable regular files only: no tracks.json, notes.txt, escaping symlink or directory
            expect(s.files).toEqual([
                { name: 'PRJDATA.ZDT', size: 3 },
                { name: 'TRACK01.m4a', size: AUDIO_SIZE },
                { name: 'TRACK01.peaks-overview.dat', size: 5 },
                { name: 'TRACK03.m4a', size: 6 },
                { name: 'TRACK05.m4a', size: 0 },
                { name: 'TRACK09_10.m4a', size: 6 },
            ]);
        });

        it('lists no files for a missing or escaping folder', async () => {
            for (const id of [missingId, escapingId, olderId]) {
                const s = await (await t.request(`/api/sessions/${id}`, { as: 'listener' })).json() as SessionDetail;
                expect(s.files, String(id)).toEqual([]);
                expect(s.tracks).toEqual([]);
            }
        });

        it('404s an unknown id and 400s a malformed one', async () => {
            expect((await t.request('/api/sessions/99999', { as: 'listener' })).status).toBe(404);
            for (const id of ['abc', '1.5', '-1', '0', '1e3', '99999999999', '2147483648', '%20'])
                expect((await t.request(`/api/sessions/${id}`, { as: 'listener' })).status, id).toBe(400);
        });
    });

    describe('GET /api/sessions/:id/files/:name', () => {
        it('serves a whole file with headers', async () => {
            const res = await file('TRACK01.m4a');
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toBe('audio/mp4');
            expect(res.headers.get('content-length')).toBe(String(AUDIO_SIZE));
            expect(res.headers.get('accept-ranges')).toBe('bytes');
            expect(res.headers.get('cache-control')).toMatch(/^private, max-age=\d+$/);
            expect(res.headers.get('etag')).toMatch(/^"[0-9a-z]+-[0-9a-z]+"$/);
            expect(res.headers.get('last-modified')).toBe(MTIME.toUTCString());
            expect(res.headers.get('x-content-type-options')).toBe('nosniff');
            expect(await bytes(res)).toEqual(audio);
        });

        it('serves peaks, the project file and an empty file', async () => {
            const peaks = await file('TRACK01.peaks-overview.dat');
            expect(peaks.headers.get('content-type')).toBe('application/octet-stream');
            expect(await peaks.text()).toBe('peaks');
            expect(await (await file('PRJDATA.ZDT')).text()).toBe('zdt');
            const empty = await file('TRACK05.m4a');
            expect(empty.status).toBe(200);
            expect(empty.headers.get('content-length')).toBe('0');
            expect((await bytes(empty)).length).toBe(0);
        });

        it('follows a symlink that stays inside the folder', async () => {
            expect(await (await file('TRACK03.m4a')).text()).toBe('stereo');
        });

        it('serves a byte range', async () => {
            const res = await file('TRACK01.m4a', { headers: { range: 'bytes=100-299' } });
            expect(res.status).toBe(206);
            expect(res.headers.get('content-range')).toBe(`bytes 100-299/${AUDIO_SIZE}`);
            expect(res.headers.get('content-length')).toBe('200');
            expect(await bytes(res)).toEqual(audio.subarray(100, 300));
        });

        it('serves an open-ended range across several chunks', async () => {
            const start = 1000;
            const res = await file('TRACK01.m4a', { headers: { range: `bytes=${start}-` } });
            expect(res.status).toBe(206);
            expect(res.headers.get('content-range')).toBe(`bytes ${start}-${AUDIO_SIZE - 1}/${AUDIO_SIZE}`);
            expect(await bytes(res)).toEqual(audio.subarray(start));
        });

        it('serves a suffix range, clamped to the file', async () => {
            const res = await file('TRACK01.m4a', { headers: { range: 'bytes=-10' } });
            expect(res.status).toBe(206);
            expect(await bytes(res)).toEqual(audio.subarray(AUDIO_SIZE - 10));

            const big = await file('TRACK09_10.m4a', { headers: { range: 'bytes=-100' } });
            expect(big.status).toBe(206);
            expect(big.headers.get('content-range')).toBe('bytes 0-5/6');
            expect(await big.text()).toBe('stereo');
        });

        it('clamps an end past the file', async () => {
            const res = await file('TRACK09_10.m4a', { headers: { range: 'bytes=2-100' } });
            expect(res.status).toBe(206);
            expect(res.headers.get('content-range')).toBe('bytes 2-5/6');
            expect(await res.text()).toBe('ereo');
        });

        it('416s an unsatisfiable range', async () => {
            for (const range of [`bytes=${AUDIO_SIZE}-`, `bytes=${AUDIO_SIZE + 5}-${AUDIO_SIZE + 10}`, 'bytes=-0']) {
                const res = await file('TRACK01.m4a', { headers: { range } });
                expect(res.status, range).toBe(416);
                expect(res.headers.get('content-range')).toBe(`bytes */${AUDIO_SIZE}`);
            }
            expect((await file('TRACK05.m4a', { headers: { range: 'bytes=0-' } })).status).toBe(416);
        });

        it('ignores an invalid Range header', async () => {
            for (const range of ['bytes=abc', 'bytes=5-1', 'lines=1-2', 'bytes=']) {
                const res = await file('TRACK09_10.m4a', { headers: { range } });
                expect(res.status, range).toBe(200);
                expect(await res.text()).toBe('stereo');
            }
        });

        it('answers several ranges with one span covering them', async () => {
            const res = await file('TRACK01.m4a', { headers: { range: 'bytes=10-19,40-49' } });
            expect(res.status).toBe(206);
            expect(res.headers.get('content-range')).toBe(`bytes 10-49/${AUDIO_SIZE}`);
            expect(await bytes(res)).toEqual(audio.subarray(10, 50));
        });

        it('answers HEAD with headers only', async () => {
            const res = await file('TRACK01.m4a', { method: 'HEAD' });
            expect(res.status).toBe(200);
            expect(res.headers.get('content-length')).toBe(String(AUDIO_SIZE));
            expect(res.headers.get('content-type')).toBe('audio/mp4');
            expect(await res.text()).toBe('');

            const ranged = await file('TRACK01.m4a', { method: 'HEAD', headers: { range: 'bytes=0-9' } });
            expect(ranged.status).toBe(206);
            expect(ranged.headers.get('content-length')).toBe('10');

            expect((await file('notes.txt', { method: 'HEAD' })).status).toBe(404);
            expect((await t.request(`/api/sessions/${sessionId}/files/TRACK01.m4a`, { method: 'HEAD' })).status).toBe(401);
        });

        describe('conditional requests', () => {
            let etag: string;
            let lastModified: string;
            beforeAll(async () => {
                const res = await file('TRACK01.m4a', { method: 'HEAD' });
                etag = res.headers.get('etag')!;
                lastModified = res.headers.get('last-modified')!;
            });

            it('304s a matching If-None-Match, weak or in a list', async () => {
                for (const inm of [etag, `W/${etag}`, `"nope", ${etag}`, '*']) {
                    const res = await file('TRACK01.m4a', { headers: { 'if-none-match': inm } });
                    expect(res.status, inm).toBe(304);
                    expect(res.headers.get('etag')).toBe(etag);
                    expect(res.headers.get('cache-control')).toMatch(/^private/);
                    expect(await res.text()).toBe('');
                }
            });

            it('serves the file when If-None-Match differs, even if If-Modified-Since would match', async () => {
                const res = await file('TRACK01.m4a', { headers: { 'if-none-match': '"other"', 'if-modified-since': lastModified } });
                expect(res.status).toBe(200);
                await res.body?.cancel();
            });

            it('honours If-Modified-Since', async () => {
                expect((await file('TRACK01.m4a', { headers: { 'if-modified-since': lastModified } })).status).toBe(304);
                const older = new Date(MTIME.getTime() - 60_000).toUTCString();
                const res = await file('TRACK01.m4a', { headers: { 'if-modified-since': older } });
                expect(res.status).toBe(200);
                await res.body?.cancel();
                const junk = await file('TRACK01.m4a', { headers: { 'if-modified-since': 'yesterday' } });
                expect(junk.status).toBe(200);
                await junk.body?.cancel();
            });

            it('applies Range only while If-Range still holds', async () => {
                for (const ifRange of [etag, lastModified]) {
                    const res = await file('TRACK01.m4a', { headers: { range: 'bytes=0-9', 'if-range': ifRange } });
                    expect(res.status, ifRange).toBe(206);
                    expect((await bytes(res)).length).toBe(10);
                }
                for (const ifRange of ['"stale"', `W/${etag}`, 'Mon, 01 Jan 2024 00:00:00 GMT', 'garbage']) {
                    const res = await file('TRACK01.m4a', { headers: { range: 'bytes=0-9', 'if-range': ifRange } });
                    expect(res.status, ifRange).toBe(200);
                    expect(res.headers.get('content-length')).toBe(String(AUDIO_SIZE));
                    await res.body?.cancel();
                }
            });
        });

        // what the player's <audio> elements ask for: ?stream=1 and an open-ended range
        describe('with ?stream=1', () => {
            const SLICE = DEFAULT_STREAM_RANGE_BYTES;
            const stream = (name: string, init: RequestInit = {}) =>
                t.request(`/api/sessions/${sessionId}/files/${name}?stream=1`, { as: 'listener', ...init });

            it('answers an audio range a slice at a time, up to the end of the file', async () => {
                expect(AUDIO_SIZE).toBeGreaterThan(2 * SLICE);
                const got = new Uint8Array(AUDIO_SIZE);
                let next = 0;
                let requests = 0;
                while (next < AUDIO_SIZE) {
                    const res = await stream('TRACK01.m4a', { headers: { range: `bytes=${next}-` } });
                    expect(res.status).toBe(206);
                    const end = Math.min(next + SLICE, AUDIO_SIZE) - 1;
                    expect(res.headers.get('content-range')).toBe(`bytes ${next}-${end}/${AUDIO_SIZE}`);
                    expect(res.headers.get('content-length')).toBe(String(end - next + 1));
                    expect(res.headers.get('content-type')).toBe('audio/mp4');
                    expect(res.headers.get('accept-ranges')).toBe('bytes');
                    got.set(await bytes(res), next);
                    next = end + 1;
                    requests++;
                }
                expect(requests).toBe(Math.ceil(AUDIO_SIZE / SLICE));
                expect(got).toEqual(audio);
            });

            it('leaves small ranges, whole-file requests, 416 and conditionals as they are', async () => {
                // Safari's first request
                const probe = await stream('TRACK01.m4a', { headers: { range: 'bytes=0-1' } });
                expect(probe.status).toBe(206);
                expect(probe.headers.get('content-range')).toBe(`bytes 0-1/${AUDIO_SIZE}`);
                expect(probe.headers.get('content-length')).toBe('2');
                expect(await bytes(probe)).toEqual(audio.subarray(0, 2));

                const whole = await stream('TRACK01.m4a');
                expect(whole.status).toBe(200);
                expect(whole.headers.get('content-length')).toBe(String(AUDIO_SIZE));
                expect(await bytes(whole)).toEqual(audio);

                const past = await stream('TRACK01.m4a', { headers: { range: `bytes=${AUDIO_SIZE}-` } });
                expect(past.status).toBe(416);
                expect(past.headers.get('content-range')).toBe(`bytes */${AUDIO_SIZE}`);

                const etag = whole.headers.get('etag')!;
                expect((await stream('TRACK01.m4a', { headers: { range: 'bytes=0-', 'if-none-match': etag } })).status).toBe(304);
                const stale = await stream('TRACK01.m4a', { headers: { range: 'bytes=0-', 'if-range': '"stale"' } });
                expect(stale.status).toBe(200);
                expect(stale.headers.get('content-length')).toBe(String(AUDIO_SIZE));
                await stale.body?.cancel();

                const head = await stream('TRACK01.m4a', { method: 'HEAD', headers: { range: 'bytes=0-' } });
                expect(head.status).toBe(206);
                expect(head.headers.get('content-length')).toBe(String(SLICE));
            });

            it('happens only when asked for', async () => {
                // without the flag: the whole range, as every other reader of this route expects
                const res = await file('TRACK01.m4a', { headers: { range: 'bytes=0-' } });
                expect(res.headers.get('content-range')).toBe(`bytes 0-${AUDIO_SIZE - 1}/${AUDIO_SIZE}`);
                await res.body?.cancel();
                for (const flag of ['stream=0', 'stream=', 'stream=true', 'streams=1']) {
                    const other = await t.request(`/api/sessions/${sessionId}/files/TRACK01.m4a?${flag}`, { as: 'listener', headers: { range: 'bytes=0-' } });
                    expect(other.headers.get('content-length'), flag).toBe(String(AUDIO_SIZE));
                    await other.body?.cancel();
                }
                // the flag changes nothing else about the route
                expect((await t.request(`/api/sessions/${sessionId}/files/TRACK01.m4a?stream=1`)).status).toBe(401);
                expect((await stream('notes.txt')).status).toBe(404);
            });
        });

        describe('refuses anything but whitelisted files inside the folder', () => {
            it.each([
                'tracks.json', 'notes.txt', 'TRACK01.m4a.bak', 'track01.exe',
                // escaping symlink, and a directory with a whitelisted name
                'TRACK02.m4a', 'TRACK04.m4a',
                // whitelisted but absent
                'TRACK07.m4a',
            ])('404: %s', async name => {
                const res = await file(name);
                expect(res.status).toBe(404);
                expect(await res.json()).toEqual({ error: 'not found' });
            });

            it.each([
                '..%2Fsecret.txt', '..%2F..%2Fsecret.txt', '%2E%2E%2Fsecret.txt', '..%5Csecret.txt',
                '%2Fetc%2Fpasswd', '%2F' + encodeURIComponent(join(process.cwd(), 'package.json')),
                'TRACK01.m4a%00', 'TRACK01.m4a%2F..%2F..%2F..%2Fsecret.txt', '%2E%2E', '.',
                '..', '../../secret.txt', '..%252Fsecret.txt',
            ])('traversal attempt fails and leaks nothing: %s', async name => {
                const res = await file(name);
                // unencoded dot segments are resolved by URL parsing and land on other routes (400/404)
                expect([400, 404]).toContain(res.status);
                const text = await res.text();
                expect(text).not.toContain('secret');
                expect(text).not.toContain(t.dir);
            });

            it('404s an unknown session, 400s a malformed id', async () => {
                expect((await file('TRACK01.m4a', {}, 99999)).status).toBe(404);
                expect((await t.request('/api/sessions/x/files/TRACK01.m4a', { as: 'listener' })).status).toBe(400);
            });

            it('404s files of a session whose folder lies outside the root', async () => {
                expect((await file('TRACK01.m4a', {}, escapingId)).status).toBe(404);
                // folder is a symlink to a directory outside the root
                expect((await file('TRACK01.m4a', {}, olderId)).status).toBe(404);
                expect((await file('TRACK01.m4a', {}, missingId)).status).toBe(404);
            });
        });
    });
    describe('worker peaks', () => {
        it('serves peaks from the analysis table, with an ETag, and flags the track', async () => {
            const track = await t.db.selectFrom('tracks').select('id').where('sessionId', '=', sessionId).where('file', '=', 'TRACK01.m4a').executeTakeFirstOrThrow();
            const blob = Uint8Array.from([2, 0, 0, 0, 9, 9]);
            await t.db.insertInto('analysis').values([
                { sessionId, trackId: track.id, kind: 'peaks-overview', data: '{}', blob },
                { sessionId, trackId: track.id, kind: 'peaks', data: '{}', blob: Uint8Array.from([7]) },
            ]).execute();

            const url = `/api/sessions/${sessionId}/tracks/${track.id}/peaks`;
            const res = await t.request(`${url}/overview`, { as: 'listener' });
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toBe('application/octet-stream');
            expect(new Uint8Array(await res.arrayBuffer())).toEqual(blob);
            const etag = res.headers.get('etag')!;
            expect((await t.request(`${url}/overview`, { as: 'listener', headers: { 'if-none-match': etag } })).status).toBe(304);
            expect(new Uint8Array(await (await t.request(`${url}/full`, { as: 'listener' })).arrayBuffer())).toEqual(Uint8Array.from([7]));

            const detail = await (await t.request(`/api/sessions/${sessionId}`, { as: 'listener' })).json() as SessionDetail;
            expect(detail.tracks.map(tr => [tr.file, tr.hasPeaks])).toEqual([['TRACK01.m4a', true], ['TRACK09_10.m4a', false], ['TRACK05.m4a', false]]);
            expect(detail.regions.map(r => r.bpm)).toEqual([null, null, null]);

            // tempo per region, as the worker stores it
            const region = await t.db.selectFrom('regions').select('id').where('sessionId', '=', sessionId).where('startSeconds', '=', 300).executeTakeFirstOrThrow();
            await t.db.insertInto('analysis').values({ sessionId, regionId: region.id, kind: 'tempo', data: JSON.stringify({ bpm: 123.5, beats: [300.1] }) }).execute();
            const withTempo = await (await t.request(`/api/sessions/${sessionId}`, { as: 'listener' })).json() as SessionDetail;
            expect(withTempo.regions.map(r => [r.startSeconds, r.bpm])).toEqual([[10, null], [300, 123.5], [500, null]]);

            // and its beats, for the tempo line
            const tempo = await t.request(`/api/regions/${region.id}/tempo`, { as: 'listener' });
            expect(tempo.status).toBe(200);
            expect(await tempo.json()).toEqual({ bpm: 123.5, beats: [300.1] });
            // a region the worker hasn't measured
            const other = withTempo.regions.find(r => r.startSeconds === 500)!;
            expect(await (await t.request(`/api/regions/${other.id}/tempo`, { as: 'listener' })).json()).toEqual({ bpm: null, beats: [] });
            expect((await t.request('/api/regions/999999/tempo', { as: 'listener' })).status).toBe(404);
            expect((await t.request('/api/regions/x/tempo', { as: 'listener' })).status).toBe(400);
            expect((await t.request(`/api/regions/${region.id}/tempo`)).status).toBe(401);

            // Once the session has a beat map, tempo is read off it by the region's
            // bounds, and the old per-region row is ignored. 150 BPM from 300 s to
            // 420 s; three stray beats in the region at 500 s.
            const beats = [...Array.from({ length: 301 }, (_, i) => 300 + i * 0.4), 510, 511, 512];
            await t.db.insertInto('analysis').values({ sessionId, kind: 'beats', data: JSON.stringify({ beats, stretches: [[298, 422]] }) }).execute();
            const mapped = await (await t.request(`/api/sessions/${sessionId}`, { as: 'listener' })).json() as SessionDetail;
            expect(mapped.regions.map(r => [r.startSeconds, r.bpm])).toEqual([[10, null], [300, 150], [500, null]]);
            const fromMap = await (await t.request(`/api/regions/${region.id}/tempo`, { as: 'listener' })).json() as { bpm: number, beats: number[] };
            const r300 = mapped.regions.find(r => r.startSeconds === 300)!;
            expect(fromMap.bpm).toBe(150);
            expect(fromMap.beats).toEqual(beats.filter(b => b >= r300.startSeconds && b < r300.endSeconds));
            // too few beats for a tempo, but the line still gets them
            expect(await (await t.request(`/api/regions/${other.id}/tempo`, { as: 'listener' })).json()).toEqual({ bpm: null, beats: [510, 511, 512] });
            await t.db.deleteFrom('analysis').where('kind', '=', 'beats').where('sessionId', '=', sessionId).execute();

            // wrong session, unknown resolution, signed out
            expect((await t.request(`/api/sessions/${olderId}/tracks/${track.id}/peaks/overview`, { as: 'listener' })).status).toBe(404);
            expect((await t.request(`${url}/huge`, { as: 'listener' })).status).toBe(400);
            expect((await t.request(`${url}/overview`)).status).toBe(401);
        });
    });
});
