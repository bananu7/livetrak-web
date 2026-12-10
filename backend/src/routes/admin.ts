// GET /api/admin/jobs: the job queue as the worker sees it, for the debug page (#/admin/jobs).

import { sql } from 'kysely';
import type { JobInfo, JobsOverview, JobStatus } from '../api/types.js';
import { requireRole, type RouteModule } from '../http.js';

const QUEUED_LIMIT = 100;
const FINISHED_LIMIT = 50;

const iso = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();
const isoOrNull = (d: Date | string | null): string | null => d === null ? null : iso(d);

export const adminRoutes: RouteModule = (app, { db }) => {
    app.get('/api/admin/jobs', requireRole('admin'), async c => {
        // payload.sessionId, if the job has one, joined to its session for a readable name
        const jobs = () => db.selectFrom('jobs as j')
            .leftJoin('sessions as s', join => join.on('s.id', '=',
                sql<number>`case when jsonb_typeof(j.payload->'sessionId') = 'number' then (j.payload->>'sessionId')::int end`))
            .select([
                'j.id', 'j.type', 'j.status', 'j.payload', 'j.priority', 'j.attempts', 'j.maxAttempts',
                'j.lockedBy', 'j.lockedAt', 'j.lastError', 'j.createdAt', 'j.updatedAt', 'j.finishedAt',
                's.id as sessionId', 's.folder as sessionFolder',
                // run_after = 'infinity' holds a job (claim() never takes it): null here. pg hands an
                // infinite timestamp over as the number Infinity, which has no ISO form. '-infinity'
                // just means ready, like any time in the past.
                sql<Date | string | null>`case
                    when j.run_after = 'infinity' then null
                    when j.run_after = '-infinity' then j.created_at
                    else j.run_after end`.as('runAfter'),
            ]);

        const [now, counts, running, queued, finished] = await Promise.all([
            sql<{ now: Date }>`select now() as now`.execute(db),
            db.selectFrom('jobs')
                .select(eb => ['type', 'status', eb.fn.countAll<string>().as('count')])
                .groupBy(['type', 'status'])
                .orderBy('type').orderBy('status')
                .execute(),
            jobs().where('j.status', '=', 'running').orderBy('j.lockedAt').execute(),
            // the order claim() in db/jobs.ts takes them in, then the held ones it never takes
            jobs().where('j.status', '=', 'queued')
                .orderBy(sql`j.run_after = 'infinity'`)
                .orderBy('j.priority', 'desc').orderBy('j.runAfter').orderBy('j.id')
                .limit(QUEUED_LIMIT).execute(),
            jobs().where('j.status', 'in', ['done', 'failed'])
                .orderBy(sql`j.finished_at desc nulls last`).orderBy('j.id', 'desc')
                .limit(FINISHED_LIMIT).execute(),
        ]);

        const toInfo = (r: (typeof running)[number]): JobInfo => ({
            id: r.id,
            type: r.type,
            status: r.status,
            payload: r.payload,
            sessionId: r.sessionId,
            sessionFolder: r.sessionFolder,
            priority: r.priority,
            attempts: r.attempts,
            maxAttempts: r.maxAttempts,
            runAfter: isoOrNull(r.runAfter),
            lockedBy: r.lockedBy,
            lockedAt: isoOrNull(r.lockedAt),
            lastError: r.lastError,
            createdAt: iso(r.createdAt),
            updatedAt: iso(r.updatedAt),
            finishedAt: isoOrNull(r.finishedAt),
        });

        const body: JobsOverview = {
            now: iso(now.rows[0]!.now),
            counts: counts.map(r => ({ type: r.type, status: r.status as JobStatus, count: Number(r.count) })),
            running: running.map(toInfo),
            queued: queued.map(toInfo),
            finished: finished.map(toInfo),
        };
        return c.json(body);
    });
};
