// Queues `region-tempo` jobs: the analysis worker measures one region's tempo.
// analyze-session only measures the auto regions it creates, so a region a
// person draws or reshapes (a split, a merge, a moved edge) needs its own job.

import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';
import { enqueue } from '../db/jobs.js';

// above fresh uploads (10): someone is looking at the region right now
export const REGION_TEMPO_PRIORITY = 20;

// Returns false if a job for the region is already queued or running; the
// worker re-checks the bounds when it finishes, so a later edit isn't lost.
export async function queueRegionTempo(db: Kysely<Database>, regionId: number): Promise<boolean> {
    const id = await enqueue(db, 'region-tempo', { regionId }, {
        dedupeKey: `region-tempo:${regionId}`,
        priority: REGION_TEMPO_PRIORITY,
    });
    return id !== null;
}

export type MissingTempoCounts = { queued: number, alreadyQueued: number };

// Every region without a tempo row (optionally only in these session folders),
// e.g. ones split or drawn before edits queued tempo jobs.
export async function queueMissingRegionTempo(db: Kysely<Database>, folders?: string[]): Promise<MissingTempoCounts> {
    let q = db.selectFrom('regions')
        .innerJoin('sessions', 'sessions.id', 'regions.sessionId')
        .select('regions.id')
        .where('regions.rejectedAt', 'is', null)
        .where(eb => eb.not(eb.exists(eb.selectFrom('analysis').select('analysis.id')
            .whereRef('analysis.regionId', '=', 'regions.id')
            .where('analysis.kind', '=', 'tempo'))))
        .orderBy('sessions.folder', 'desc')
        .orderBy('regions.startSeconds');
    if (folders?.length)
        q = q.where('sessions.folder', 'in', folders);
    const counts: MissingTempoCounts = { queued: 0, alreadyQueued: 0 };
    for (const r of await q.execute()) {
        if (await queueRegionTempo(db, r.id))
            counts.queued++;
        else
            counts.alreadyQueued++;
    }
    return counts;
}
