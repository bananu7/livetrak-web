// The beat maps of several sessions at once, for the song page: a song's takes
// are spread over every session it was played in, and each take's tempo and
// tightness is read off that session's map.
//
// A map is 10-15 thousand numbers of JSON, and a song page may need sixty of
// them, so parsed maps are kept in memory. A map is the session-level `beats`
// row of `analysis`; the worker rewrites that row in place (an upsert that
// also sets created_at = now()), so the row's id and created_at together name
// one version of the beats. Each request asks for those two columns only (an
// index scan, no JSON), and fetches the data just for the maps it does not
// hold in that version. Nothing here can go stale: a re-analysed session has a
// new created_at and is read again.

import { type Kysely, sql } from 'kysely';
import type { Database } from '../db/schema.js';
import { beatList } from './beats.js';

// Maps kept per database; at ~100 KB each (Float64Array) this is about 30 MB at most.
export const MAX_CACHED_MAPS = 300;

type Cached = { createdAt: number, beats: Float64Array };

// per database handle, so that tests with their own databases don't share maps
const caches = new WeakMap<object, Map<number, Cached>>();

// The beats (seconds from the session start, ascending) of every one of these
// sessions that has a beat map, by session id. A session that isn't in the
// result has not been analysed with the beat tracker; one with an empty list
// has, and no beats were found.
export async function sessionBeatMaps(db: Kysely<Database>, sessionIds: number[]): Promise<Map<number, Float64Array>> {
    const out = new Map<number, Float64Array>();
    if (sessionIds.length === 0)
        return out;
    let cache = caches.get(db);
    if (!cache)
        caches.set(db, cache = new Map());

    const rows = await db.selectFrom('analysis')
        .select(['id', 'sessionId', 'createdAt'])
        .where('kind', '=', 'beats')
        .where('trackId', 'is', null)
        .where('regionId', 'is', null)
        .where('sessionId', 'in', sessionIds)
        .execute();

    const missing: number[] = [];
    for (const row of rows) {
        const hit = cache.get(row.id);
        if (hit && hit.createdAt === new Date(row.createdAt).getTime()) {
            // move it to the young end: the Map's order is the eviction order
            cache.delete(row.id);
            cache.set(row.id, hit);
            out.set(row.sessionId, hit.beats);
        } else {
            missing.push(row.id);
        }
    }

    if (missing.length > 0) {
        const loaded = await db.selectFrom('analysis')
            .select(['id', 'sessionId', 'createdAt'])
            .select(sql<unknown>`data->'beats'`.as('beats'))
            .where('id', 'in', missing)
            .execute();
        for (const row of loaded) {
            const beats = Float64Array.from(beatList({ beats: row.beats }));
            cache.delete(row.id);
            cache.set(row.id, { createdAt: new Date(row.createdAt).getTime(), beats });
            out.set(row.sessionId, beats);
        }
        for (const id of cache.keys()) {
            if (cache.size <= MAX_CACHED_MAPS)
                break;
            cache.delete(id);
        }
    }
    return out;
}
