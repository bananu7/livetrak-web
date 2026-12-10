// Queues `analyze-session` jobs for the analysis worker (worker/): the archive
// backfill, or re-running chosen sessions after the worker's algorithms change.
//
// Only sessions with a drum track (by name) are queued: the worker finds the
// songs on the drums, and guesses badly without them. Naming the drum tracks
// (PUT /api/sessions/:id/tracks) queues the session then.

import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';
import { enqueue } from '../db/jobs.js';
import { drumTrackIds } from './drums.js';

// below fresh uploads (priority 10), so a new rehearsal isn't stuck behind the archive
export const BACKFILL_PRIORITY = 0;
// a fresh upload, or a session whose drum tracks were just named
export const NEW_SESSION_PRIORITY = 10;

export type QueueResult = 'queued' | 'already queued' | 'no drums';

// Queues one session's analysis, unless it has no drum track (`withoutDrums`
// overrides that).
export async function queueSessionAnalysis(
    db: Kysely<Database>,
    sessionId: number,
    opts: { priority: number, withoutDrums?: boolean },
): Promise<QueueResult> {
    if (!opts.withoutDrums && (await drumTrackIds(db, sessionId)).length === 0)
        return 'no drums';
    const id = await enqueue(db, 'analyze-session', { sessionId }, {
        dedupeKey: `analyze-session:${sessionId}`,
        priority: opts.priority,
    });
    return id === null ? 'already queued' : 'queued';
}

export type BackfillOptions = {
    // only these session folders (default: all)
    folders?: string[],
    // also sessions the worker has already analysed (they have an analysis-run row)
    force?: boolean,
    // also sessions with no drum track named
    withoutDrums?: boolean,
    // instead of unanalysed sessions: analysed ones that have no beat map yet
    // (analysed before the worker tracked the whole session's beats)
    missingBeats?: boolean,
};

// `done`: sessions the run had nothing to do for (analysed; with missingBeats: have a beat map)
export type BackfillCounts = { queued: number, alreadyQueued: number, done: number, noDrums: number };

// Newest sessions first: they're the ones people open.
export async function queueAnalysis(db: Kysely<Database>, opts: BackfillOptions = {}): Promise<BackfillCounts> {
    let q = db.selectFrom('sessions')
        .select(['sessions.id'])
        .select(eb => eb.exists(eb.selectFrom('analysis').select('analysis.id')
            .whereRef('analysis.sessionId', '=', 'sessions.id')
            .where('analysis.kind', '=', 'analysis-run')).as('analysed'))
        .select(eb => eb.exists(eb.selectFrom('analysis').select('analysis.id')
            .whereRef('analysis.sessionId', '=', 'sessions.id')
            .where('analysis.kind', '=', 'beats')).as('hasBeats'))
        .orderBy('sessions.folder', 'desc');
    if (opts.folders?.length)
        q = q.where('sessions.folder', 'in', opts.folders);
    const counts: BackfillCounts = { queued: 0, alreadyQueued: 0, done: 0, noDrums: 0 };
    for (const s of await q.execute()) {
        // `done` = nothing to do for this run: analysed already, or (missingBeats)
        // it has its beat map
        if (opts.missingBeats) {
            if (!s.analysed)
                continue;
            if (s.hasBeats) {
                counts.done++;
                continue;
            }
        } else if (s.analysed && !opts.force) {
            counts.done++;
            continue;
        }
        const result = await queueSessionAnalysis(db, s.id, { priority: BACKFILL_PRIORITY, withoutDrums: opts.withoutDrums });
        if (result === 'queued')
            counts.queued++;
        else if (result === 'already queued')
            counts.alreadyQueued++;
        else
            counts.noDrums++;
    }
    return counts;
}
