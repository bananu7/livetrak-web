// The worker page (#/admin/jobs), admins only.
//
// GET  /api/admin/jobs                   the job queue as the worker sees it, and every session's analysis state
// GET  /api/admin/sessions/:id/worker    one session's state, for the player
// POST /api/admin/sessions/:id/jobs      queue a session's analysis or identification (or release its held job)
// POST /api/admin/jobs/bulk              release held jobs, hold queued ones, queue analysis or identification for many
// POST /api/admin/jobs/:id/release|hold|retry, DELETE /api/admin/jobs/:id    one job
//
// The writes are in analysis/control.ts. Nothing else in the backend releases,
// holds or deletes a job.

import type { Context } from 'hono';
import { sql } from 'kysely';
import type {
    AnalyzeScope, ApiError, BulkResponse, IdentifyScope, JobAction, JobInfo, JobsOverview, JobStatus, SessionJobResponse,
    SessionJobType, SessionWorkerDetail,
} from '../api/types.js';
import {
    bulkAnalyze, bulkIdentify, holdQueued, jobAction, jobSessionId, plans, queueSessionJob, releaseHeld, SESSION_JOB_TYPES,
    sessionStates, WORKER_VERSIONS,
} from '../analysis/control.js';
import { type AppEnv, requireRole, type RouteModule } from '../http.js';
import { Fields, jsonObject, parseId } from './input.js';

const QUEUED_LIMIT = 100;
const FINISHED_LIMIT = 50;

const iso = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();
const isoOrNull = (d: Date | string | null): string | null => d === null ? null : iso(d);

type Ctx = Context<AppEnv>;
const bad = (c: Ctx, errors: string[] | string) =>
    c.json({ error: 'invalid request', details: Array.isArray(errors) ? errors : [errors] }, 400);
const notFound = (c: Ctx, what = 'not found') => c.json({ error: what } satisfies ApiError, 404);

const ANALYZE_SCOPES: readonly AnalyzeScope[] = ['unanalysed', 'outdated', 'all'];
const IDENTIFY_SCOPES: readonly IdentifyScope[] = ['missing', 'all'];
const MAX_TYPE = 100;

export const adminRoutes: RouteModule = (app, { db }) => {
    const admin = requireRole('admin');

    app.get('/api/admin/jobs', admin, async c => {
        // payload.sessionId, if the job has one, joined to its session for a readable name
        const jobs = () => db.selectFrom('jobs as j')
            .leftJoin('sessions as s', join => join.on('s.id', '=', jobSessionId('j')))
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

        const [now, counts, running, queued, finished, states] = await Promise.all([
            // oldest_ready: the job that has been waiting for a worker the longest
            sql<{ now: Date, oldestReady: Date | string | null }>`
                select now() as now,
                       (select min(case when run_after = '-infinity' then created_at else run_after end)
                          from jobs where status = 'queued' and run_after <= now()) as oldest_ready`.execute(db),
            db.selectFrom('jobs')
                .select(eb => ['type', 'status', eb.fn.countAll<string>().as('count')])
                .select(sql<string>`count(*) filter (where status = 'queued' and run_after = 'infinity')`.as('held'))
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
            sessionStates(db),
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
            counts: counts.map(r => ({ type: r.type, status: r.status as JobStatus, count: Number(r.count), held: Number(r.held) })),
            oldestReadyAt: isoOrNull(now.rows[0]!.oldestReady),
            running: running.map(toInfo),
            queued: queued.map(toInfo),
            finished: finished.map(toInfo),
            versions: WORKER_VERSIONS,
            sessions: states,
            plans: plans(states),
        };
        return c.json(body);
    });

    app.get('/api/admin/sessions/:id/worker', admin, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid session id');
        const [now, [session]] = await Promise.all([
            sql<{ now: Date }>`select now() as now`.execute(db),
            sessionStates(db, id),
        ]);
        if (!session)
            return notFound(c);
        return c.json({ now: iso(now.rows[0]!.now), versions: WORKER_VERSIONS, session } satisfies SessionWorkerDetail);
    });

    // Queues the session's analysis or identification. If the session has a
    // job of that type that is held (or waiting for a retry), that job is
    // released and put first instead: a second one would be refused by the
    // dedupe key, and nothing would run.
    app.post('/api/admin/sessions/:id/jobs', admin, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid session id' : 'expected a JSON object');
        const f = new Fields(body, ['type', 'force', 'withoutDrums']);
        const type = f.raw('type');
        if (!SESSION_JOB_TYPES.includes(type as SessionJobType))
            f.errors.push(`type: expected one of ${SESSION_JOB_TYPES.join(', ')}`);
        const force = f.boolean('force', { optional: true });
        const withoutDrums = f.boolean('withoutDrums', { optional: true });
        if (withoutDrums !== undefined && type === 'identify-session')
            f.errors.push('withoutDrums: only for analyze-session');
        if (f.errors.length)
            return bad(c, f.errors);
        const result = await queueSessionJob(db, id, { type: type as SessionJobType, force, withoutDrums });
        if (result === null)
            return notFound(c);
        return c.json(result satisfies SessionJobResponse);
    });

    app.post('/api/admin/jobs/bulk', admin, async c => {
        const body = await jsonObject(c);
        if (body === null)
            return bad(c, 'expected a JSON object');
        const action = body.action;
        const fields = (allowed: string[]) => new Fields(body, ['action', ...allowed]);
        const jobType = (f: Fields): string | undefined => {
            const type = f.raw('type');
            if (type === undefined)
                return undefined;
            if (typeof type !== 'string' || type === '' || type.length > MAX_TYPE)
                f.errors.push('type: expected a job type');
            return type as string;
        };
        const scope = <T extends string>(f: Fields, scopes: readonly T[]): T => {
            const value = f.raw('scope');
            if (!scopes.includes(value as T))
                f.errors.push(`scope: expected one of ${scopes.join(', ')}`);
            return value as T;
        };
        let result: BulkResponse;
        if (action === 'release') {
            const f = fields(['type', 'limit']);
            const type = jobType(f);
            const limit = f.raw('limit');
            if (limit !== undefined && !(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 100_000))
                f.errors.push('limit: expected a whole number, 1 or more');
            if (f.errors.length)
                return bad(c, f.errors);
            result = { action, released: await releaseHeld(db, { type, limit: limit as number | undefined }) };
        } else if (action === 'hold') {
            const f = fields(['type']);
            const type = jobType(f);
            if (f.errors.length)
                return bad(c, f.errors);
            result = { action, held: await holdQueued(db, { type }) };
        } else if (action === 'analyze') {
            const f = fields(['scope', 'withoutDrums']);
            const s = scope(f, ANALYZE_SCOPES);
            const withoutDrums = f.boolean('withoutDrums', { optional: true });
            if (f.errors.length)
                return bad(c, f.errors);
            result = { action, ...await bulkAnalyze(db, s, withoutDrums) };
        } else if (action === 'identify') {
            const f = fields(['scope']);
            const s = scope(f, IDENTIFY_SCOPES);
            if (f.errors.length)
                return bad(c, f.errors);
            result = { action, ...await bulkIdentify(db, s) };
        } else {
            return bad(c, 'action: expected one of release, hold, analyze, identify');
        }
        return c.json(result);
    });

    // One job. 409 with the reason when the job isn't in a state the action
    // applies to; a running job never is.
    const act = (action: JobAction) => async (c: Ctx) => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid job id');
        const outcome = await jobAction(db, id, action);
        return outcome.ok ? c.json(outcome.body) : c.json({ error: outcome.error } satisfies ApiError, outcome.status);
    };
    app.post('/api/admin/jobs/:id/release', admin, act('release'));
    app.post('/api/admin/jobs/:id/hold', admin, act('hold'));
    app.post('/api/admin/jobs/:id/retry', admin, act('retry'));
    app.delete('/api/admin/jobs/:id', admin, act('cancel'));
};
