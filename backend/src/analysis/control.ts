// The worker's controls (routes/admin.ts): what state every session's analysis
// is in, and the writes an admin can make to the job queue from the worker
// page: queue a session, release or hold jobs, retry or cancel one.
//
// Nothing here runs by itself: every write is behind an admin's request.
// None of it touches a running job (the worker owns its lock), and none of it
// writes anything but the `jobs` table: regions, songs and suggestions change
// only when the worker runs a job, by the worker's own rules.
//
// Held = run_after 'infinity': claim() (db/jobs.ts) takes jobs whose run_after
// has passed, so it never takes these. Releasing sets run_after to now().

import { type Kysely, type RawBuilder, sql } from 'kysely';
import type {
    AnalyzeScope, BulkPlan, IdentifyScope, JobAction, JobActionResponse, SessionJob, SessionJobRequest, SessionJobResult,
    SessionJobState, SessionJobType, SessionWorkerState, WorkerVersions,
} from '../api/types.js';
import type { Database } from '../db/schema.js';
import { enqueue } from '../db/jobs.js';
import { BACKFILL_PRIORITY } from './backfill.js';
import { isDrumTrack } from './drums.js';
import { openRegion } from './identify.js';

// What the worker writes now: RUN_VERSION and BEATS_VERSION in
// worker/livetrak_worker/jobs.py. Keep in step with it (control.test.ts reads
// that file and fails when they differ). Constants rather than the highest
// version stored: right after the worker's version goes up nothing is stored
// at the new one yet, and every session would still look current.
export const WORKER_VERSIONS: WorkerVersions = { run: 4, beats: 2 };

// A session an admin asked for by name goes before everything else in the
// queue (a fresh upload is 10, the worker's own identify-session 5, a bulk run 0).
export const MANUAL_PRIORITY = 20;

export const SESSION_JOB_TYPES: readonly SessionJobType[] = ['analyze-session', 'identify-session'];

const iso = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();
const isoOrNull = (d: Date | string | null): string | null => d === null ? null : iso(d);
const infinity = sql<Date>`'infinity'::timestamptz`;
const now = sql<Date>`now()`;

// The session a job (by its table alias) is about: payload.sessionId when it
// is a plain id, else null.
export function jobSessionId(alias: string): RawBuilder<number | null> {
    const payload = sql.ref(`${alias}.payload`);
    return sql<number | null>`case when jsonb_typeof(${payload}->'sessionId') = 'number'
        and ${payload}->>'sessionId' ~ '^[0-9]{1,9}$' then (${payload}->>'sessionId')::int end`;
}

// --- state ------------------------------------------------------------------

type SessionRow = {
    id: number, folder: string, title: string | null, recordedAt: Date | string | null,
    runVersion: number | null, runAt: Date | string | null, beatsVersion: number | null,
    fingerprintsAt: Date | string | null, confirmed: number, openCount: number, suggested: number,
};
type JobRow = {
    id: number, type: SessionJobType, status: 'queued' | 'running' | 'done' | 'failed', sessionId: number,
    attempts: number, maxAttempts: number, lastError: string | null, lockedAt: Date | string | null,
    held: boolean, waiting: boolean,
};

function jobState(j: JobRow): SessionJobState | null {
    if (j.status === 'running' || j.status === 'failed')
        return j.status;
    if (j.status === 'done')
        return null;
    return j.held ? 'held' : j.waiting ? 'waiting' : 'queued';
}

// Every session's analysis state (or one session's), newest folder first, in
// three queries whatever the number of sessions.
export async function sessionStates(db: Kysely<Database>, sessionId?: number): Promise<SessionWorkerState[]> {
    const onlySession = (column: string) => sessionId === undefined ? sql`true` : sql`${sql.ref(column)} = ${sessionId}`;
    const [sessions, tracks, jobs] = await Promise.all([
        sql<SessionRow>`
            select s.id, s.folder, s.title, s.recorded_at,
                   run.version as run_version, run.created_at as run_at, beats.version as beats_version,
                   fp.at as fingerprints_at,
                   coalesce(r.confirmed, 0) as confirmed, coalesce(r.open_count, 0) as open_count,
                   coalesce(r.suggested, 0) as suggested
              from sessions s
              left join analysis run on run.session_id = s.id and run.kind = 'analysis-run'
                                    and run.track_id is null and run.region_id is null
              left join analysis beats on beats.session_id = s.id and beats.kind = 'beats'
                                      and beats.track_id is null and beats.region_id is null
              left join (select session_id, max(computed_at) as at from session_fingerprints group by session_id) fp
                     on fp.session_id = s.id
              left join (
                  select r.session_id,
                         count(*) filter (where r.rejected_at is null and r.confirmed_at is not null
                                            and r.song_id is not null)::int as confirmed,
                         count(*) filter (where ${openRegion('r')})::int as open_count,
                         count(*) filter (where ${openRegion('r')} and g.song_id is not null
                                            and g.confidence >= g.min_confidence)::int as suggested
                    from regions r
                    left join region_suggestions g on g.region_id = r.id
                   group by r.session_id) r on r.session_id = s.id
             where ${onlySession('s.id')}
             order by s.folder desc`.execute(db),
        sql<{ sessionId: number, name: string }>`
            select t.session_id, t.name from tracks t where ${onlySession('t.session_id')}`.execute(db),
        // per session and type: the running job, else the queued one, else the latest
        sql<JobRow>`
            select distinct on (p.sid, j.type)
                   j.id, j.type, j.status, p.sid as session_id, j.attempts, j.max_attempts, j.last_error, j.locked_at,
                   j.run_after = 'infinity' as held, j.run_after > now() as waiting
              from jobs j
             cross join lateral (select ${jobSessionId('j')} as sid) p
             where j.type in ('analyze-session', 'identify-session') and p.sid is not null and ${onlySession('p.sid')}
             order by p.sid, j.type, (j.status = 'running') desc, (j.status = 'queued') desc, j.id desc`.execute(db),
    ]);

    const trackCounts = new Map<number, { tracks: number, drums: number }>();
    for (const t of tracks.rows) {
        const c = trackCounts.get(t.sessionId) ?? { tracks: 0, drums: 0 };
        c.tracks++;
        if (isDrumTrack(t.name))
            c.drums++;
        trackCounts.set(t.sessionId, c);
    }
    const sessionJobs = new Map<number, SessionJob[]>();
    for (const j of jobs.rows) {
        const state = jobState(j);
        if (state === null)
            continue;
        const list = sessionJobs.get(j.sessionId) ?? [];
        list.push({
            id: j.id, type: j.type, state, attempts: j.attempts, maxAttempts: j.maxAttempts,
            lastError: j.lastError, lockedAt: isoOrNull(j.lockedAt),
        });
        sessionJobs.set(j.sessionId, list);
    }
    return sessions.rows.map(s => ({
        id: s.id,
        folder: s.folder,
        title: s.title,
        recordedAt: isoOrNull(s.recordedAt),
        trackCount: trackCounts.get(s.id)?.tracks ?? 0,
        drumTracks: trackCounts.get(s.id)?.drums ?? 0,
        analysis: s.runVersion === null || s.runAt === null ? null
            : { version: s.runVersion, at: iso(s.runAt), current: s.runVersion >= WORKER_VERSIONS.run },
        beats: s.beatsVersion === null ? null : { version: s.beatsVersion, current: s.beatsVersion >= WORKER_VERSIONS.beats },
        fingerprints: s.fingerprintsAt === null ? null : { at: iso(s.fingerprintsAt) },
        regions: { confirmed: s.confirmed, open: s.openCount, suggested: s.suggested },
        jobs: sessionJobs.get(s.id) ?? [],
    }));
}

// --- bulk runs ----------------------------------------------------------------

const emptyPlan = (): BulkPlan => ({ queue: 0, release: 0, alreadyQueued: 0, running: 0, noDrums: 0, noRegions: 0, done: 0 });

export type Picked = {
    plan: BulkPlan,
    // sessions to queue a job for, in queue order (newest first)
    queue: number[],
    // held or waiting jobs to make ready
    release: number[],
};

// The session's job of that type that hasn't finished.
const activeJob = (s: SessionWorkerState, type: SessionJobType): SessionJob | undefined =>
    s.jobs.find(j => j.type === type && j.state !== 'failed');

// What its job, if it has one, means for a session the run is for.
function byJob(job: SessionJob | undefined): 'running' | 'release' | 'alreadyQueued' | null {
    if (!job)
        return null;
    return job.state === 'running' ? 'running' : job.state === 'queued' ? 'alreadyQueued' : 'release';
}

function pick(states: SessionWorkerState[], type: SessionJobType, decide: (s: SessionWorkerState) => keyof BulkPlan): Picked {
    const picked: Picked = { plan: emptyPlan(), queue: [], release: [] };
    for (const s of states) {
        const what = decide(s);
        picked.plan[what]++;
        if (what === 'queue')
            picked.queue.push(s.id);
        else if (what === 'release')
            picked.release.push(activeJob(s, type)!.id);
    }
    return picked;
}

export function isOutdated(s: SessionWorkerState): boolean {
    return s.analysis !== null && (!s.analysis.current || s.beats === null || !s.beats.current);
}

// What "analyse these sessions" does for each session. A session that has a
// held job gets that job released, drums named or not: someone queued it.
export function planAnalyze(states: SessionWorkerState[], scope: AnalyzeScope, withoutDrums = false): Picked {
    return pick(states, 'analyze-session', s => {
        const inScope = scope === 'all' || (scope === 'unanalysed' ? s.analysis === null : isOutdated(s));
        if (!inScope)
            return 'done';
        return byJob(activeJob(s, 'analyze-session')) ?? (s.drumTracks === 0 && !withoutDrums ? 'noDrums' : 'queue');
    });
}

// Sessions without a region are left out, as by `npm run identify`: the
// worker queues them itself once it has analysed them.
export function planIdentify(states: SessionWorkerState[], scope: IdentifyScope): Picked {
    return pick(states, 'identify-session', s => {
        if (s.regions.confirmed + s.regions.open === 0)
            return 'noRegions';
        if (scope === 'missing' && s.fingerprints !== null)
            return 'done';
        return byJob(activeJob(s, 'identify-session')) ?? 'queue';
    });
}

export function plans(states: SessionWorkerState[]) {
    return {
        analyze: {
            unanalysed: planAnalyze(states, 'unanalysed').plan,
            outdated: planAnalyze(states, 'outdated').plan,
            all: planAnalyze(states, 'all').plan,
        },
        analyzeWithoutDrums: {
            unanalysed: planAnalyze(states, 'unanalysed', true).plan,
            outdated: planAnalyze(states, 'outdated', true).plan,
            all: planAnalyze(states, 'all', true).plan,
        },
        identify: {
            missing: planIdentify(states, 'missing').plan,
            all: planIdentify(states, 'all').plan,
        },
    };
}

const dedupeKey = (type: SessionJobType, sessionId: number) => `${type}:${sessionId}`;

// run_after = now() for those of `jobIds` that are queued and not ready. Returns how many.
async function releaseJobs(db: Kysely<Database>, jobIds: number[], priority?: number): Promise<number> {
    if (jobIds.length === 0)
        return 0;
    const result = await db.updateTable('jobs')
        .set(eb => ({
            runAfter: now,
            updatedAt: now,
            ...(priority === undefined ? {} : { priority: eb.fn<number>('greatest', ['priority', eb.val(priority)]) }),
        }))
        .where('id', 'in', jobIds)
        .where('status', '=', 'queued')
        .where('runAfter', '>', now)
        .executeTakeFirst();
    return Number(result.numUpdatedRows);
}

// Reads the state and writes the jobs in one transaction: the counts returned
// are what was done, not what the page last saw.
async function runPlan(db: Kysely<Database>, type: SessionJobType, choose: (states: SessionWorkerState[]) => Picked): Promise<BulkPlan> {
    return db.transaction().execute(async trx => {
        const picked = choose(await sessionStates(trx));
        const plan = { ...picked.plan };
        if (picked.queue.length > 0) {
            // one insert, in queue order: ids, and with them the order the worker takes them in, follow it
            const inserted = await trx.insertInto('jobs')
                .values(picked.queue.map(sessionId => ({
                    type,
                    payload: JSON.stringify({ sessionId }),
                    priority: BACKFILL_PRIORITY,
                    dedupeKey: dedupeKey(type, sessionId),
                })))
                .onConflict(oc => oc.column('dedupeKey').where('status', 'in', ['queued', 'running']).doNothing())
                .returning('id')
                .execute();
            plan.queue = inserted.length;
            plan.alreadyQueued += picked.queue.length - inserted.length;
        }
        plan.release = await releaseJobs(trx, picked.release);
        plan.alreadyQueued += picked.release.length - plan.release;
        return plan;
    });
}

export function bulkAnalyze(db: Kysely<Database>, scope: AnalyzeScope, withoutDrums = false): Promise<BulkPlan> {
    return runPlan(db, 'analyze-session', states => planAnalyze(states, scope, withoutDrums));
}

export function bulkIdentify(db: Kysely<Database>, scope: IdentifyScope): Promise<BulkPlan> {
    return runPlan(db, 'identify-session', states => planIdentify(states, scope));
}

// Held jobs become ready: all of them, those of one type, or the first
// `limit` in the order the worker takes them (priority, then oldest).
export async function releaseHeld(db: Kysely<Database>, opts: { type?: string, limit?: number } = {}): Promise<number> {
    return db.transaction().execute(async trx => {
        // Picked first, then updated by id: as a subquery of the update, a
        // `limit` may be evaluated more than once and release more than it says.
        let q = trx.selectFrom('jobs').select('id')
            .where('status', '=', 'queued')
            .where('runAfter', '=', infinity);
        if (opts.type !== undefined)
            q = q.where('type', '=', opts.type);
        q = q.orderBy('priority', 'desc').orderBy('id');
        if (opts.limit !== undefined)
            q = q.limit(opts.limit);
        const picked = await q.forUpdate().execute();
        return releaseJobs(trx, picked.map(j => j.id));
    });
}

// The pause button: every queued job that isn't held yet becomes held (all, or
// one type). Running jobs carry on to their end.
export async function holdQueued(db: Kysely<Database>, opts: { type?: string } = {}): Promise<number> {
    let q = db.updateTable('jobs')
        .set({ runAfter: infinity, updatedAt: now })
        .where('status', '=', 'queued')
        .where('runAfter', '<>', infinity);
    if (opts.type !== undefined)
        q = q.where('type', '=', opts.type);
    return Number((await q.executeTakeFirst()).numUpdatedRows);
}

// --- one session ----------------------------------------------------------------

// Queues one session's job, or releases the one it has. Null: no such session.
export async function queueSessionJob(
    db: Kysely<Database>,
    sessionId: number,
    request: SessionJobRequest,
): Promise<{ result: SessionJobResult, jobId: number | null } | null> {
    const { type } = request;
    return db.transaction().execute(async trx => {
        const [state] = await sessionStates(trx, sessionId);
        if (!state)
            return null;
        // the session's unfinished jobs of this type, locked: the queued one first
        // (identify-session can have one running and the next one queued)
        const active = await trx.selectFrom('jobs as j')
            .select(['j.id', 'j.status'])
            .select(sql<boolean>`j.run_after > now()`.as('notReady'))
            .where('j.type', '=', type)
            .where('j.status', 'in', ['queued', 'running'])
            .where(jobSessionId('j'), '=', sessionId)
            .orderBy(sql`j.status = 'queued'`, 'desc').orderBy('j.id')
            .forUpdate()
            .execute();
        const queued = active.find(j => j.status === 'queued');
        if (queued) {
            if (!queued.notReady)
                return { result: 'already queued' as const, jobId: queued.id };
            const released = await releaseJobs(trx, [queued.id], MANUAL_PRIORITY);
            return { result: released === 1 ? 'released' as const : 'already queued' as const, jobId: queued.id };
        }
        if (active.length > 0)
            return { result: 'running' as const, jobId: active[0]!.id };

        if (type === 'analyze-session') {
            if (state.analysis !== null && !request.force)
                return { result: 'already analysed' as const, jobId: null };
            if (state.drumTracks === 0 && !request.withoutDrums)
                return { result: 'no drums' as const, jobId: null };
        } else if (state.fingerprints !== null && !request.force) {
            return { result: 'already identified' as const, jobId: null };
        }
        const jobId = await enqueue(trx, type, { sessionId }, { dedupeKey: dedupeKey(type, sessionId), priority: MANUAL_PRIORITY });
        // null: someone queued it between the two statements
        return { result: jobId === null ? 'already queued' as const : 'queued' as const, jobId };
    });
}

// --- one job ------------------------------------------------------------------

export type JobActionOutcome =
    | { ok: true, body: JobActionResponse }
    | { ok: false, status: 404 | 409, error: string };

// release: a queued job that is held or waiting becomes ready.
// hold: a queued job becomes held.
// retry: a failed job is queued again with its attempts back at 0.
// cancel: a queued job (held or not) is deleted.
// A running job is never touched: the worker has it, and stopping the work is
// the worker's to do.
export async function jobAction(db: Kysely<Database>, id: number, action: JobAction): Promise<JobActionOutcome> {
    return db.transaction().execute(async trx => {
        let changed: number;
        if (action === 'release') {
            changed = await releaseJobs(trx, [id]);
        } else if (action === 'hold') {
            changed = Number((await trx.updateTable('jobs')
                .set({ runAfter: infinity, updatedAt: now })
                .where('id', '=', id).where('status', '=', 'queued').where('runAfter', '<>', infinity)
                .executeTakeFirst()).numUpdatedRows);
        } else if (action === 'retry') {
            changed = Number((await trx.updateTable('jobs')
                .set({ status: 'queued', attempts: 0, runAfter: now, finishedAt: null, lockedBy: null, lockedAt: null, updatedAt: now })
                .where('id', '=', id).where('status', '=', 'failed')
                // its dedupe key is free: nothing newer is queued or running for the same thing
                .where(sql<boolean>`not exists (select 1 from jobs o where o.dedupe_key = jobs.dedupe_key
                                                   and o.status in ('queued', 'running'))`)
                .executeTakeFirst()).numUpdatedRows);
        } else {
            changed = Number((await trx.deleteFrom('jobs')
                .where('id', '=', id).where('status', '=', 'queued')
                .executeTakeFirst()).numDeletedRows);
        }
        if (changed === 1) {
            const result = ({ release: 'released', hold: 'held', retry: 'queued again', cancel: 'cancelled' } as const)[action];
            return { ok: true as const, body: { id, result } };
        }

        const job = await trx.selectFrom('jobs').select(['status'])
            .select(sql<boolean>`run_after = 'infinity'`.as('held'))
            .select(sql<boolean>`run_after > now()`.as('notReady'))
            .where('id', '=', id).executeTakeFirst();
        if (!job)
            return { ok: false as const, status: 404 as const, error: 'no such job (it may have been cancelled)' };
        let error: string;
        if (job.status === 'running')
            error = 'the job is running: a running job is left to the worker';
        else if (action === 'retry')
            error = job.status === 'failed'
                ? 'a newer job for the same thing is already queued or running'
                : `the job is ${job.status}, only a failed job can be retried`;
        else if (job.status !== 'queued')
            error = `the job is ${job.status} already`;
        else if (action === 'release')
            error = 'the job is ready already: it runs when its turn comes';
        else
            error = 'the job is held already';
        return { ok: false as const, status: 409 as const, error };
    });
}
