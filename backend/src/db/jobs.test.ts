import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../test/db.js';
import { claim, complete, enqueue, fail, requeueStale } from './jobs.js';
import type { Database } from './schema.js';

describe('job queue', () => {
    let db: Kysely<Database>;
    beforeAll(async () => { db = await createTestDb(); });
    afterAll(async () => { await db.destroy(); });
    beforeEach(async () => { await db.deleteFrom('jobs').execute(); });

    const status = async (id: number) =>
        db.selectFrom('jobs').select(['status', 'attempts', 'lastError', 'lockedBy', 'finishedAt']).where('id', '=', id).executeTakeFirstOrThrow();

    it('hands out jobs by priority, then age, and only once', async () => {
        const low = await enqueue(db, 'peaks', { session: 1 });
        const high = await enqueue(db, 'peaks', { session: 2 }, { priority: 10 });
        await enqueue(db, 'other', {});

        const first = await claim(db, 'w1', ['peaks']);
        expect(first).toMatchObject({ id: high, status: 'running', attempts: 1, lockedBy: 'w1', payload: { session: 2 } });
        const second = await claim(db, 'w2', ['peaks']);
        expect(second?.id).toBe(low);
        expect(await claim(db, 'w3', ['peaks'])).toBeNull();
        expect(await claim(db, 'w3', [])).toBeNull();
    });

    it('skips jobs scheduled for later', async () => {
        await enqueue(db, 'peaks', {}, { runAfter: new Date(Date.now() + 60_000) });
        expect(await claim(db, 'w1', ['peaks'])).toBeNull();
    });

    it('dedupes while a job with the same key is queued or running, not after', async () => {
        const id = await enqueue(db, 'peaks', {}, { dedupeKey: 'peaks:session:1' });
        expect(id).not.toBeNull();
        expect(await enqueue(db, 'peaks', {}, { dedupeKey: 'peaks:session:1' })).toBeNull();
        await claim(db, 'w1', ['peaks']);
        expect(await enqueue(db, 'peaks', {}, { dedupeKey: 'peaks:session:1' })).toBeNull();
        await complete(db, id!);
        expect(await status(id!)).toMatchObject({ status: 'done', lockedBy: null });
        expect(await enqueue(db, 'peaks', {}, { dedupeKey: 'peaks:session:1' })).not.toBeNull();
    });

    it('retries failed jobs with backoff until attempts run out', async () => {
        const id = (await enqueue(db, 'peaks', {}, { maxAttempts: 2 }))!;

        await claim(db, 'w1', ['peaks']);
        await fail(db, id, 'decode error', 0);
        expect(await status(id)).toMatchObject({ status: 'queued', attempts: 1, lastError: 'decode error', finishedAt: null });

        expect((await claim(db, 'w1', ['peaks']))?.attempts).toBe(2);
        await fail(db, id, 'decode error again', 0);
        const s = await status(id);
        expect(s).toMatchObject({ status: 'failed', attempts: 2, lastError: 'decode error again' });
        expect(s.finishedAt).toBeInstanceOf(Date);
        expect(await claim(db, 'w1', ['peaks'])).toBeNull();
    });

    it('schedules a retry after the backoff', async () => {
        const id = (await enqueue(db, 'peaks', {}))!;
        await claim(db, 'w1', ['peaks']);
        await fail(db, id, 'boom', 60);
        expect(await claim(db, 'w1', ['peaks'])).toBeNull();
    });

    it('requeues jobs whose worker stopped responding', async () => {
        const id = (await enqueue(db, 'peaks', {}))!;
        await claim(db, 'w1', ['peaks']);
        expect(await requeueStale(db, 600)).toBe(0);

        await db.updateTable('jobs').set({ lockedAt: sql<Date>`now() - interval '1 hour'` }).where('id', '=', id).execute();
        expect(await requeueStale(db, 600)).toBe(1);
        expect(await status(id)).toMatchObject({ status: 'queued', lockedBy: null, lastError: 'lock expired (worker w1 stopped responding)' });
        expect((await claim(db, 'w2', ['peaks']))?.id).toBe(id);
    });

    it('ignores completion of a job that is no longer running', async () => {
        const id = (await enqueue(db, 'peaks', {}))!;
        await complete(db, id);
        expect((await status(id)).status).toBe('queued');
    });
});
