import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobsOverview } from '../api/types.js';
import { claim, complete, enqueue, fail } from '../db/jobs.js';
import { createTestApp, type TestApp } from '../test/app.js';

describe('GET /api/admin/jobs', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('is admin only', async () => {
        expect((await t.request('/api/admin/jobs')).status).toBe(401);
        expect((await t.request('/api/admin/jobs', { as: 'editor' })).status).toBe(403);
    });

    it('lists running, queued and finished jobs with their session', async () => {
        const session = await t.db.insertInto('sessions').values({ folder: '261206_104345' }).returning('id').executeTakeFirstOrThrow();
        const doneId = await enqueue(t.db, 'analyze-session', { sessionId: session.id });
        await complete(t.db, (await claim(t.db, 'w1', ['analyze-session']))!.id);
        const failedId = await enqueue(t.db, 'analyze-session', { sessionId: 9999 }, { maxAttempts: 1 });
        await fail(t.db, (await claim(t.db, 'w1', ['analyze-session']))!.id, 'boom');
        const runningId = await enqueue(t.db, 'analyze-session', { sessionId: session.id });
        await claim(t.db, 'w2', ['analyze-session']);
        const low = await enqueue(t.db, 'other', { x: 1 });
        const high = await enqueue(t.db, 'other', {}, { priority: 5 });

        const res = await t.request('/api/admin/jobs', { as: 'admin' });
        expect(res.status).toBe(200);
        const body = await res.json() as JobsOverview;

        expect(body.running.map(j => j.id)).toEqual([runningId]);
        expect(body.running[0]).toMatchObject({ lockedBy: 'w2', sessionId: session.id, sessionFolder: '261206_104345', attempts: 1 });
        expect(body.queued.map(j => j.id)).toEqual([high, low]);
        expect(body.queued[1]).toMatchObject({ sessionId: null, payload: { x: 1 } });
        expect(body.finished.map(j => j.id).sort()).toEqual([doneId, failedId].sort());
        expect(body.finished.find(j => j.id === failedId)).toMatchObject({ status: 'failed', lastError: 'boom', sessionId: null });
        expect(body.counts).toEqual(expect.arrayContaining([
            { type: 'analyze-session', status: 'done', count: 1 },
            { type: 'analyze-session', status: 'failed', count: 1 },
            { type: 'analyze-session', status: 'running', count: 1 },
            { type: 'other', status: 'queued', count: 2 },
        ]));
        expect(Date.parse(body.now)).not.toBeNaN();
    });
});
