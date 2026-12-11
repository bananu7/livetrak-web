// Song suggestions as the API returns them (RegionSuggestion): read from
// what the worker stored (migration 0009), never computed here.
//
// Two queries for any number of regions: the suggestions with their songs,
// then, only if some are in a group, the other takes of those groups.

import { type Kysely, sql } from 'kysely';
import type { GroupTake, RegionSuggestion, SuggestedRegion, SuggestedRegions, SuggestionEvidence } from '../api/types.js';
import type { Database } from '../db/schema.js';
import { openRegion } from './identify.js';

const iso = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();
const isoOrNull = (d: Date | string | null): string | null => d === null ? null : iso(d);
const numberOrNull = (x: unknown): number | null => typeof x === 'number' && Number.isFinite(x) ? x : null;

// A suggestion (alias s) that names a known song. The worker has the same rule (db.py KNOWN_SUGGESTION).
const KNOWN = sql<boolean>`(s.song_id is not null and s.confidence >= s.min_confidence)`;

type Row = {
    regionId: number,
    songId: number | null,
    songTitle: string | null,
    confidence: number | null,
    minConfidence: number,
    runnersUp: { songId: number, songTitle: string, score: number }[],
    windowCount: number,
    evidence: unknown,
    stale: boolean,
    groupId: number | null,
    identifier: string,
    identifierVersion: number,
    computedAt: Date | string,
};

type TakeRow = GroupTake & { groupId: number, recordedAt: Date | string | null };

// The worker's free-form JSON, read defensively.
export function toEvidence(data: unknown, windows: number): SuggestionEvidence {
    const e = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    const tracks = Array.isArray(e.tracks) ? e.tracks : [];
    return {
        windows,
        voteShare: numberOrNull(e.voteShare),
        windowShare: numberOrNull(e.windowShare),
        drumsShare: numberOrNull(e.drumsShare),
        pitchedActive: numberOrNull(e.pitchedActive),
        pitchedTotal: numberOrNull(e.pitchedTotal),
        tracks: tracks.flatMap(t => {
            const track = (typeof t === 'object' && t !== null ? t : {}) as Record<string, unknown>;
            return typeof track.file !== 'string' ? [] : [{
                file: track.file,
                name: typeof track.name === 'string' ? track.name : null,
                levelDb: numberOrNull(track.levelDb),
                loudDb: numberOrNull(track.loudDb),
                active: track.active === true,
            }];
        }),
    };
}

// The stored suggestion of each open region of one session, or of the regions
// given, by region id. A region the worker hasn't looked at is not in the map.
export async function regionSuggestions(
    db: Kysely<Database>,
    of: { sessionId: number } | { regionIds: number[] },
): Promise<Map<number, RegionSuggestion>> {
    if ('regionIds' in of && of.regionIds.length === 0)
        return new Map();
    const which = 'sessionId' in of ? sql`r.session_id = ${of.sessionId}` : sql`r.id = any(${of.regionIds}::int[])`;
    const { rows } = await sql<Row>`
        select s.region_id, s.song_id, song.title as song_title, s.confidence, s.min_confidence,
               s.window_count, s.evidence, s.group_id, s.identifier, s.identifier_version, s.computed_at,
               (s.start_seconds <> r.start_seconds or s.end_seconds <> r.end_seconds) as stale,
               (
                   select coalesce(jsonb_agg(jsonb_build_object(
                              'songId', other.id, 'songTitle', other.title, 'score', (c.value->>'score')::float8)
                              order by c.position), '[]'::jsonb)
                     from jsonb_array_elements(
                              case when jsonb_typeof(s.candidates) = 'array' then s.candidates else '[]'::jsonb end
                          ) with ordinality as c(value, position)
                     join songs other on other.id = case when jsonb_typeof(c.value->'songId') = 'number'
                                                         then (c.value->>'songId')::int end
                    where other.id is distinct from s.song_id
               ) as runners_up
          from region_suggestions s
          join regions r on r.id = s.region_id
          left join songs song on song.id = s.song_id
         where ${which} and ${openRegion('r')}`.execute(db);

    const groupIds = [...new Set(rows.flatMap(r => r.groupId === null ? [] : [r.groupId]))];
    const takes = groupIds.length === 0 ? [] : (await sql<TakeRow>`
        select s.group_id, r.id as region_id, r.session_id, ses.folder as session_folder, ses.title as session_title,
               ses.recorded_at, r.start_seconds, r.end_seconds
          from region_suggestions s
          join regions r on r.id = s.region_id
          join sessions ses on ses.id = r.session_id
         where s.group_id = any(${groupIds}::int[]) and ${openRegion('r')} and not ${KNOWN}
         order by ses.recorded_at desc nulls last, ses.folder desc, r.start_seconds, r.id`.execute(db)).rows;

    const out = new Map<number, RegionSuggestion>();
    for (const r of rows) {
        const known = r.songId !== null && r.confidence !== null && r.confidence >= r.minConfidence;
        const groupTakes = known || r.groupId === null ? [] : takes
            .filter(t => t.groupId === r.groupId && t.regionId !== r.regionId)
            .map(({ groupId: _, ...t }): GroupTake => ({ ...t, recordedAt: isoOrNull(t.recordedAt) }));
        const repeats = groupTakes.length > 0;
        out.set(r.regionId, {
            state: known ? 'known' : repeats ? 'repeats-unnamed' : 'none',
            songId: r.songId,
            songTitle: r.songTitle,
            confidence: r.confidence,
            minConfidence: r.minConfidence,
            runnersUp: r.runnersUp,
            evidence: toEvidence(r.evidence, r.windowCount),
            groupId: repeats ? r.groupId : null,
            groupTakes,
            stale: r.stale,
            identifier: r.identifier,
            identifierVersion: r.identifierVersion,
            computedAt: iso(r.computedAt),
        });
    }
    return out;
}

type KnownRow = Omit<SuggestedRegion, 'evidence' | 'recordedAt' | 'computedAt'> & {
    total: number,
    // null in the one row that only carries the total (nothing on this page)
    regionId: number | null,
    recordedAt: Date | string | null,
    computedAt: Date | string,
    windowCount: number,
    evidence: unknown,
};

// The open regions of all sessions whose suggestion names a known song, most
// confident first, a page at a time, and how many there are in all. One query.
export async function suggestedRegions(
    db: Kysely<Database>,
    page: { limit: number, offset: number },
): Promise<SuggestedRegions> {
    const { rows } = await sql<KnownRow>`
        with known as (
            select s.region_id, r.session_id, ses.folder as session_folder, ses.title as session_title, ses.recorded_at,
                   r.start_seconds, r.end_seconds, s.song_id, song.title as song_title, s.confidence, s.min_confidence,
                   s.window_count, s.evidence, s.computed_at,
                   (s.start_seconds <> r.start_seconds or s.end_seconds <> r.end_seconds) as stale
              from region_suggestions s
              join regions r on r.id = s.region_id
              join sessions ses on ses.id = r.session_id
              join songs song on song.id = s.song_id
             where ${openRegion('r')} and ${KNOWN}
        )
        select t.total, k.*
          from (select count(*)::int as total from known) t
          left join lateral (
              select * from known
               order by confidence desc, recorded_at desc nulls last, session_folder desc, start_seconds, region_id
               limit ${page.limit}::int offset ${page.offset}::int
          ) k on true`.execute(db);
    return {
        total: rows[0]?.total ?? 0,
        suggestions: rows.flatMap(({ total: _, windowCount, ...r }) => r.regionId === null ? [] : [{
            ...r,
            regionId: r.regionId,
            recordedAt: isoOrNull(r.recordedAt),
            computedAt: iso(r.computedAt),
            evidence: toEvidence(r.evidence, windowCount),
        }]),
    };
}

// Every group of unnamed regions with at least two takes, largest first.
export async function regionGroups(db: Kysely<Database>): Promise<{ groupId: number, takes: GroupTake[] }[]> {
    const { rows } = await sql<TakeRow>`
        select s.group_id, r.id as region_id, r.session_id, ses.folder as session_folder, ses.title as session_title,
               ses.recorded_at, r.start_seconds, r.end_seconds
          from region_suggestions s
          join regions r on r.id = s.region_id
          join sessions ses on ses.id = r.session_id
         where s.group_id is not null and ${openRegion('r')} and not ${KNOWN}
         order by ses.recorded_at desc nulls last, ses.folder desc, r.start_seconds, r.id`.execute(db);
    const groups = new Map<number, GroupTake[]>();
    for (const { groupId, ...t } of rows)
        groups.set(groupId, [...groups.get(groupId) ?? [], { ...t, recordedAt: isoOrNull(t.recordedAt) }]);
    return [...groups].filter(([, takes]) => takes.length > 1)
        .map(([groupId, takes]) => ({ groupId, takes }))
        .sort((a, b) => b.takes.length - a.takes.length || a.groupId - b.groupId);
}

// The open, not known members of a group: the regions naming it would label.
export async function groupMembers(db: Kysely<Database>, groupId: number): Promise<{ id: number, sessionId: number }[]> {
    const { rows } = await sql<{ id: number, sessionId: number }>`
        select r.id, r.session_id
          from region_suggestions s
          join regions r on r.id = s.region_id
         where s.group_id = ${groupId} and ${openRegion('r')} and not ${KNOWN}
         order by r.id`.execute(db);
    return rows;
}
