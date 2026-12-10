import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { isLongByNature, LONG_BY_NATURE_MS, slowRequestLog } from './slowLog.js';
import { createTestApp, TEST_BASE_URL, type TestApp } from './test/app.js';

// An app whose handlers "take" as long as the ?ms= of the request says, on a
// clock the test owns.
function timedApp(thresholdMs?: number) {
    const lines: string[] = [];
    let clock = 1000;
    const app = new Hono();
    app.use('*', slowRequestLog({ thresholdMs, log: line => lines.push(line), now: () => clock }));
    const handler = (status: 200 | 404) => (c: { req: { query: (name: string) => string | undefined }, json: (body: object, status: 200 | 404) => Response }) => {
        clock += Number(c.req.query('ms') ?? 0);
        return c.json({}, status);
    };
    app.all('/api/missing/:id', handler(404));
    app.get('/api/broken', c => {
        clock += Number(c.req.query('ms') ?? 0);
        throw new Error('boom');
    });
    app.onError((_, c) => c.json({ error: 'internal' }, 500));
    app.all('*', handler(200));
    return { lines, request: (path: string, method = 'GET') => app.request(`http://localhost${path}`, { method }) };
}

describe('slowRequestLog', () => {
    it('logs a request at or above the threshold: method, path with ids, status, time', async () => {
        const t = timedApp();
        await t.request('/api/regions/412?ms=1834', 'PATCH');
        await t.request('/api/sessions/12/regions?ms=500', 'POST');
        expect(t.lines).toEqual([
            'slow request: PATCH /api/regions/412 200 1834 ms',
            'slow request: POST /api/sessions/12/regions 200 500 ms',
        ]);
    });

    it('is silent below the threshold', async () => {
        const t = timedApp();
        await t.request('/api/regions/412?ms=499', 'PATCH');
        await t.request('/api/sessions?ms=0');
        expect(t.lines).toEqual([]);
    });

    it('leaves the query string out', async () => {
        const t = timedApp();
        await t.request('/api/songs?ms=900&title=Paranoid&email=someone%40example.com');
        expect(t.lines).toEqual(['slow request: GET /api/songs 200 900 ms']);
    });

    it('logs the status of requests that failed', async () => {
        const t = timedApp();
        await t.request('/api/missing/7?ms=600', 'DELETE');
        await t.request('/api/broken?ms=700');
        expect(t.lines).toEqual([
            'slow request: DELETE /api/missing/7 404 600 ms',
            'slow request: GET /api/broken 500 700 ms',
        ]);
    });

    it('takes the threshold it is given, and 0 turns it off', async () => {
        const quick = timedApp(50);
        await quick.request('/api/me?ms=49');
        await quick.request('/api/me?ms=50');
        expect(quick.lines).toEqual(['slow request: GET /api/me 200 50 ms']);

        const off = timedApp(0);
        await off.request('/api/me?ms=60000');
        expect(off.lines).toEqual([]);
    });

    it('logs requests that are long by nature only from 30 s', async () => {
        const t = timedApp();
        const long: [string, string][] = [
            ['PATCH', '/api/uploads/tus/31'],
            ['POST', '/api/uploads/tus'],
            ['POST', '/api/uploads/5/finish'],
            ['DELETE', '/api/uploads/5'],
            ['POST', '/api/songs/3/attachments'],
            ['GET', '/api/song-attachments/9/file'],
            ['GET', '/api/song-attachments/9/inline'],
            ['GET', '/api/sessions/12/files/TRACK01.m4a'],
            ['GET', '/api/sessions/12/tracks/40/peaks/256'],
            ['GET', '/api/metadata/search'],
            ['POST', '/api/songs/3/cover'],
        ];
        for (const [method, path] of long) {
            expect(isLongByNature(method, path), `${method} ${path}`).toBe(true);
            await t.request(`${path}?ms=${LONG_BY_NATURE_MS - 1}`, method);
        }
        expect(t.lines).toEqual([]);

        await t.request(`/api/uploads/tus/31?ms=${LONG_BY_NATURE_MS}`, 'PATCH');
        expect(t.lines).toEqual(['slow request: PATCH /api/uploads/tus/31 200 30000 ms']);
    });

    it('treats the small requests next to those as ordinary', () => {
        const ordinary: [string, string][] = [
            ['PATCH', '/api/regions/412'],
            ['POST', '/api/songs'],
            ['PATCH', '/api/songs/3'],
            ['GET', '/api/songs/3/attachments'],
            ['PATCH', '/api/song-attachments/9'],
            ['POST', '/api/uploads'],
            ['GET', '/api/uploads'],
            ['GET', '/api/uploads/5'],
            ['GET', '/api/sessions/12'],
            ['PUT', '/api/sessions/12/tracks'],
        ];
        for (const [method, path] of ordinary)
            expect(isLongByNature(method, path), `${method} ${path}`).toBe(false);
    });
});

describe('slow request log in the app', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });
    afterEach(() => { vi.restoreAllMocks(); });

    it('is registered for every route and logs nothing about the user', async () => {
        const cookie = await t.cookie('editor');
        const app = createApp({ ...t.deps, slowRequestMs: 20 });
        app.get('/api/test/slow', async c => {
            await new Promise(resolve => setTimeout(resolve, 60));
            return c.json({});
        });
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const res = await app.request(`${TEST_BASE_URL}/api/test/slow?token=secret`, { headers: { cookie } });
        expect(res.status).toBe(200);
        const lines = log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('slow request:'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^slow request: GET \/api\/test\/slow 200 \d+ ms$/);
    });
});
