// Regions as the API returns them (SessionRegion), shared by the read and edit
// routes: the song title, and the tempo read off the session's beat map
// (analysis/beats.ts), if the worker has analysed the session, and whether a
// labelled region is a full take of its song (analysis/takeType.ts). The
// worker's song suggestion (analysis/suggestions.ts) is read separately, for
// all the regions at once, and handed to toSessionRegion.

import type { Kysely } from 'kysely';
import { regionBpm } from '../analysis/beats.js';
import { regionSuggestions } from '../analysis/suggestions.js';
import { songLengths, takeType } from '../analysis/takeType.js';
import type { RegionSuggestion, SessionRegion } from '../api/types.js';
import type { Database } from './schema.js';

export function regionQuery(db: Kysely<Database>) {
    return db.selectFrom('regions')
        .leftJoin('songs', 'songs.id', 'regions.songId')
        // the song's typical take length, for the take type (analysis/takeType.ts)
        .leftJoin(songLengths('lengths'), 'lengths.songId', 'regions.songId')
        // rejected ("not a song") regions are in no normal read
        .where('regions.rejectedAt', 'is', null)
        .select([
            'regions.id', 'regions.startSeconds', 'regions.endSeconds', 'regions.songId',
            'songs.title as songTitle', 'regions.source', 'regions.confidence',
            'regions.confirmedBy', 'regions.confirmedAt',
        ])
        .select(regionBpm('regions').as('bpm'))
        .select(takeType('regions', 'lengths').as('takeType'));
}

type RegionRow = Awaited<ReturnType<ReturnType<typeof regionQuery>['executeTakeFirstOrThrow']>>;

export function toSessionRegion(r: RegionRow, suggestion: RegionSuggestion | null = null): SessionRegion {
    const confirmedAt = r.confirmedAt === null ? null
        : (r.confirmedAt instanceof Date ? r.confirmedAt : new Date(r.confirmedAt)).toISOString();
    return { ...r, bpm: r.bpm ?? null, confirmedAt, suggestion };
}

// One region as the API returns it, suggestion included.
export async function getSessionRegion(db: Kysely<Database>, id: number): Promise<SessionRegion> {
    const [row, suggestions] = await Promise.all([
        regionQuery(db).where('regions.id', '=', id).executeTakeFirstOrThrow(),
        regionSuggestions(db, { regionIds: [id] }),
    ]);
    return toSessionRegion(row, suggestions.get(id) ?? null);
}
