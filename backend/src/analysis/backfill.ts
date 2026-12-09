// Queues `analyze-session` jobs for the analysis worker (worker/): the archive
// backfill, or re-running chosen sessions after the worker's algorithms change.

import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';
import { enqueue } from '../db/jobs.js';

// below fresh uploads (priority 10), so a new rehearsal isn't stuck behind the archive
export const BACKFILL_PRIORITY = 0;

export type BackfillOptions = {
    // only these session folders (default: all)
    folders?: string[],
    // also sessions the worker has already analysed (they have an analysis-run row)
    force?: boolean,
};

export type BackfillCounts = { queued: number, alreadyQueued: number, done: number };

// Newest sessions first: they're the ones people open.
export async function queueAnalysis(db: Kysely<Database>, opts: BackfillOptions = {}): Promise<BackfillCounts> {
    let q = db.selectFrom('sessions')
        .select(['sessions.id'])
        .select(eb => eb.exists(eb.selectFrom('analysis').select('analysis.id')
            .whereRef('analysis.sessionId', '=', 'sessions.id')
            .where('analysis.kind', '=', 'analysis-run')).as('analysed'))
        .orderBy('sessions.folder', 'desc');
    if (opts.folders?.length)
        q = q.where('sessions.folder', 'in', opts.folders);
    const counts: BackfillCounts = { queued: 0, alreadyQueued: 0, done: 0 };
    for (const s of await q.execute()) {
        if (s.analysed && !opts.force) {
            counts.done++;
            continue;
        }
        const id = await enqueue(db, 'analyze-session', { sessionId: s.id }, {
            dedupeKey: `analyze-session:${s.id}`,
            priority: BACKFILL_PRIORITY,
        });
        if (id === null)
            counts.alreadyQueued++;
        else
            counts.queued++;
    }
    return counts;
}
