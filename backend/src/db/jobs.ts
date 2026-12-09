// The job queue protocol. The backend enqueues; the Python analysis worker
// claims and finishes jobs with the same SQL as below (keep them in step).
//
//   queued --claim--> running --complete--> done
//                        |
//                        +--fail--> queued again (run_after = now + backoff) while attempts < max_attempts
//                        |          failed otherwise
//                        +--worker died: requeueStale() after the lock timeout
//
// A claim takes the highest-priority ready job with FOR UPDATE SKIP LOCKED, so
// any number of workers can poll without handing out a job twice.

import { type Kysely, sql } from 'kysely';
import type { Database, Job } from './schema.js';

export type EnqueueOptions = {
    priority?: number,
    // At most one queued or running job per key: enqueueing again is a no-op
    // until that job finishes. Use it to make "analyse session X" idempotent.
    dedupeKey?: string,
    maxAttempts?: number,
    runAfter?: Date,
};

// Returns the new job's id, or null if a job with the same dedupeKey is already queued or running.
export async function enqueue(db: Kysely<Database>, type: string, payload: unknown, opts: EnqueueOptions = {}): Promise<number | null> {
    const row = await db.insertInto('jobs')
        .values({
            type,
            payload: JSON.stringify(payload ?? {}),
            priority: opts.priority ?? 0,
            dedupeKey: opts.dedupeKey ?? null,
            maxAttempts: opts.maxAttempts ?? 3,
            runAfter: opts.runAfter ?? sql<Date>`now()`,
        })
        .onConflict(oc => oc
            .column('dedupeKey')
            .where('status', 'in', ['queued', 'running'])
            .doNothing())
        .returning('id')
        .executeTakeFirst();
    return row?.id ?? null;
}

// Claims the next ready job of one of `types`, or returns null if there is none.
export async function claim(db: Kysely<Database>, workerId: string, types: string[]): Promise<Job | null> {
    if (types.length === 0)
        return null;
    const row = await db.updateTable('jobs')
        .set(eb => ({
            status: 'running',
            attempts: eb('attempts', '+', 1),
            lockedBy: workerId,
            lockedAt: sql<Date>`now()`,
            updatedAt: sql<Date>`now()`,
        }))
        .where('id', '=', eb => eb.selectFrom('jobs')
            .select('id')
            .where('status', '=', 'queued')
            .where('runAfter', '<=', sql<Date>`now()`)
            .where('type', 'in', types)
            .orderBy('priority', 'desc')
            .orderBy('runAfter')
            .orderBy('id')
            .limit(1)
            .forUpdate()
            .skipLocked())
        .returningAll()
        .executeTakeFirst();
    return row ?? null;
}

export async function complete(db: Kysely<Database>, jobId: number): Promise<void> {
    await db.updateTable('jobs')
        .set({
            status: 'done',
            lockedBy: null,
            lockedAt: null,
            lastError: null,
            updatedAt: sql<Date>`now()`,
            finishedAt: sql<Date>`now()`,
        })
        .where('id', '=', jobId)
        .where('status', '=', 'running')
        .execute();
}

// Retries after `backoffSeconds * attempts` while attempts remain, else marks the job failed.
export async function fail(db: Kysely<Database>, jobId: number, error: string, backoffSeconds = 60): Promise<void> {
    await db.updateTable('jobs')
        .set(eb => ({
            status: sql<'queued' | 'failed'>`case when ${eb.ref('attempts')} < ${eb.ref('maxAttempts')} then 'queued' else 'failed' end`,
            runAfter: sql<Date>`now() + make_interval(secs => ${backoffSeconds} * ${eb.ref('attempts')})`,
            finishedAt: sql<Date | null>`case when ${eb.ref('attempts')} < ${eb.ref('maxAttempts')} then null else now() end`,
            lockedBy: null,
            lockedAt: null,
            lastError: error.slice(0, 10_000),
            updatedAt: sql<Date>`now()`,
        }))
        .where('id', '=', jobId)
        .where('status', '=', 'running')
        .execute();
}

// Puts running jobs whose lock is older than `lockTimeoutSeconds` back in the
// queue (their worker died). The attempt they used still counts. Returns how many.
export async function requeueStale(db: Kysely<Database>, lockTimeoutSeconds: number): Promise<number> {
    const result = await db.updateTable('jobs')
        .set(eb => ({
            status: sql<'queued' | 'failed'>`case when ${eb.ref('attempts')} < ${eb.ref('maxAttempts')} then 'queued' else 'failed' end`,
            finishedAt: sql<Date | null>`case when ${eb.ref('attempts')} < ${eb.ref('maxAttempts')} then null else now() end`,
            lastError: sql<string>`'lock expired (worker ' || coalesce(${eb.ref('lockedBy')}, '?') || ' stopped responding)'`,
            lockedBy: null,
            lockedAt: null,
            updatedAt: sql<Date>`now()`,
        }))
        .where('status', '=', 'running')
        .where('lockedAt', '<', sql<Date>`now() - make_interval(secs => ${lockTimeoutSeconds})`)
        .executeTakeFirst();
    return Number(result.numUpdatedRows);
}
