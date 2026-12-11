// Queues `identify-session` jobs for the analysis worker (worker/): the job
// stores a session's audio fingerprints and a song suggestion for each of its
// regions that has no confirmed song (worker/livetrak_worker/identify_job.py).
//
// When one is queued:
// - by the worker itself, when it has analysed a session;
// - here, when a person changes what a song is known by (the takes: confirmed
//   regions with a song), for every session whose suggestions depend on that;
// - here, when an unlabelled region is drawn or moved, for its session;
// - by hand: `npm run identify` (queueIdentify below).
// Nothing queues one at startup or in a migration.
//
// A label change only reaches sessions that already have fingerprints: it
// refreshes suggestions (seconds, no audio) and never starts fingerprinting
// the archive.

import { type Kysely, type RawBuilder, sql } from 'kysely';
import type { Database } from '../db/schema.js';
import { enqueue } from '../db/jobs.js';
import { BACKFILL_PRIORITY } from './backfill.js';

// above the archive backfill of analyze-session (0), below a fresh upload's
// analysis (10); the worker queues with the same (jobs.py IDENTIFY_PRIORITY)
export const IDENTIFY_PRIORITY = 5;
// A job queued by an edit waits this long, and edits in the meantime queue
// nothing more (same dedupe key): a run of labelling is one job per session.
// The worker gives the key up when the job starts, so an edit made while it
// runs queues the next one.
export const EDIT_DELAY_SECONDS = 30;

const dedupeKey = (sessionId: number) => `identify-session:${sessionId}`;

// A region (by its table alias) that may have a suggestion: not rejected, and
// without a song that a person confirmed. The worker has the same rule
// (db.py OPEN_REGION).
export function openRegion(alias: string): RawBuilder<boolean> {
    const r = sql.ref(alias);
    return sql<boolean>`(${r}.rejected_at is null and not (${r}.confirmed_at is not null and ${r}.song_id is not null))`;
}

// A take: what a song is known by.
export function isTake(r: { songId: number | null, confirmedAt: unknown, rejectedAt?: unknown }): boolean {
    return r.songId !== null && r.confirmedAt !== null && (r.rejectedAt ?? null) === null;
}

// Queues one session, whatever its state. False if it was queued already.
export async function queueSessionIdentify(
    db: Kysely<Database>,
    sessionId: number,
    opts: { priority?: number, delaySeconds?: number } = {},
): Promise<boolean> {
    const id = await enqueue(db, 'identify-session', { sessionId }, {
        dedupeKey: dedupeKey(sessionId),
        priority: opts.priority ?? IDENTIFY_PRIORITY,
        runAfter: opts.delaySeconds ? new Date(Date.now() + opts.delaySeconds * 1000) : undefined,
    });
    return id !== null;
}

// After an edit. `takesChanged`: a take was added, removed, moved or given
// another song, so every suggestion may come out differently: all sessions
// that have fingerprints and a region to suggest for, and `sessionId`.
// Otherwise only `sessionId` (an unlabelled region was drawn or moved).
// Sessions without fingerprints are left alone. Returns how many were queued.
export async function queueIdentifyAfterEdit(
    db: Kysely<Database>,
    edit: { sessionId: number | null, takesChanged: boolean },
): Promise<number> {
    const others = edit.takesChanged
        ? sql`exists (select 1 from regions r where r.session_id = s.id and ${openRegion('r')})`
        : sql`false`;
    const result = await sql`
        insert into jobs (type, payload, priority, dedupe_key, run_after)
        select 'identify-session', jsonb_build_object('sessionId', s.id), ${IDENTIFY_PRIORITY}::int,
               'identify-session:' || s.id, now() + make_interval(secs => ${EDIT_DELAY_SECONDS}::int)
          from sessions s
         where exists (select 1 from session_fingerprints f where f.session_id = s.id)
           and (s.id = ${edit.sessionId}::int or ${others})
        on conflict (dedupe_key) where status in ('queued', 'running') do nothing`.execute(db);
    return Number(result.numAffectedRows ?? 0);
}

export type IdentifyOptions = {
    // only these session folders (default: all)
    folders?: string[],
    // also sessions that have fingerprints already (their suggestions are computed again)
    force?: boolean,
};

// `done`: has fingerprints already; `noRegions`: nothing to suggest for and nothing to learn from
export type IdentifyCounts = { queued: number, alreadyQueued: number, done: number, noRegions: number };

// The deliberate backfill, newest sessions first. Sessions without any region
// are skipped: the worker queues them itself once it has analysed them.
export async function queueIdentify(db: Kysely<Database>, opts: IdentifyOptions = {}): Promise<IdentifyCounts> {
    let q = db.selectFrom('sessions')
        .select(['sessions.id'])
        .select(eb => eb.exists(eb.selectFrom('sessionFingerprints').select('sessionFingerprints.sessionId')
            .whereRef('sessionFingerprints.sessionId', '=', 'sessions.id')).as('fingerprinted'))
        .select(eb => eb.exists(eb.selectFrom('regions').select('regions.id')
            .whereRef('regions.sessionId', '=', 'sessions.id')
            .where('regions.rejectedAt', 'is', null)).as('hasRegions'))
        .orderBy('sessions.folder', 'desc');
    if (opts.folders?.length)
        q = q.where('sessions.folder', 'in', opts.folders);
    const counts: IdentifyCounts = { queued: 0, alreadyQueued: 0, done: 0, noRegions: 0 };
    for (const s of await q.execute()) {
        if (!s.hasRegions)
            counts.noRegions++;
        else if (s.fingerprinted && !opts.force)
            counts.done++;
        else if (await queueSessionIdentify(db, s.id, { priority: BACKFILL_PRIORITY }))
            counts.queued++;
        else
            counts.alreadyQueued++;
    }
    return counts;
}
