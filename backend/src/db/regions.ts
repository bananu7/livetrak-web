// Regions as the API returns them (SessionRegion), shared by the read and edit
// routes: the song title, and the tempo the analysis worker found, if any.

import { type Kysely, sql } from 'kysely';
import type { SessionRegion } from '../api/types.js';
import type { Database } from './schema.js';

export function regionQuery(db: Kysely<Database>) {
    return db.selectFrom('regions')
        .leftJoin('songs', 'songs.id', 'regions.songId')
        // rejected ("not a song") regions are in no normal read
        .where('regions.rejectedAt', 'is', null)
        .select([
            'regions.id', 'regions.startSeconds', 'regions.endSeconds', 'regions.songId',
            'songs.title as songTitle', 'regions.source', 'regions.confidence',
            'regions.confirmedBy', 'regions.confirmedAt',
        ])
        .select(eb => eb.selectFrom('analysis')
            .select(sql<number | null>`(analysis.data->>'bpm')::float8`.as('bpm'))
            .whereRef('analysis.regionId', '=', 'regions.id')
            .where('analysis.kind', '=', 'tempo')
            .as('bpm'));
}

type RegionRow = Awaited<ReturnType<ReturnType<typeof regionQuery>['executeTakeFirstOrThrow']>>;

export function toSessionRegion(r: RegionRow): SessionRegion {
    const confirmedAt = r.confirmedAt === null ? null
        : (r.confirmedAt instanceof Date ? r.confirmedAt : new Date(r.confirmedAt)).toISOString();
    return { ...r, bpm: r.bpm ?? null, confirmedAt };
}
