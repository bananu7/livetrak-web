// Region tempo, read off the session beat map.
//
// The analysis worker tracks every beat of a session once and stores them in
// one session-level `analysis` row (kind 'beats', data.beats: seconds from the
// session start, ascending). A region's tempo is then a query over that row:
// the beats between its start and end, and BPM as 60 / the usual interval
// between them. So drawing, splitting, merging or dragging a region needs no
// job: the next read has the new tempo.
//
// The usual interval is the mean of the intervals within USUAL_WITHIN of the
// median one. The median picks them, because a region may span a pause (one
// long interval), a stretch the tracker skipped, or a join between the
// worker's chunks; the mean is taken over them, because the median alone is
// stuck on the steps beat times come in (tightness.ts, at intervalsBpm).
//
// Sessions analysed before the beat map existed have a `tempo` row per region
// instead (measured over the bounds the region had then). Those are used
// until the session is re-analysed (`npm run analyze -- --beats`); once a
// session has a beat map, its old tempo rows are ignored.

import { type RawBuilder, sql } from 'kysely';
import type { RegionTempo } from '../api/types.js';

// A tempo needs this many beats in the region (four intervals to take a median of).
export const MIN_BEATS = 5;
// The intervals a tempo is the mean of: those no further than this share of
// the median interval from it. Wide enough for the steps beat times come in
// (one is 7% of the shortest interval the worker tracks) and for a take that
// speeds up by a quarter from start to end; narrow enough to leave out a
// skipped beat (2x), a double-time tick (1/2), a tick at three to the beat's
// two (2/3, 3/2), and the other song when a region spans two. On the golden
// sessions anything from 0.08 to 0.25 measured the same.
export const USUAL_WITHIN = 0.15;

// SQL for a region's BPM (float8, 2 decimals, or null). `region` is the name
// or alias the regions table has in the query, e.g. 'regions' or 'r'.
export function regionBpm(region: string): RawBuilder<number | null> {
    const id = sql.ref(`${region}.id`);
    const sessionId = sql.ref(`${region}.sessionId`);
    const start = sql.ref(`${region}.startSeconds`);
    const end = sql.ref(`${region}.endSeconds`);
    const map = sql`bm.session_id = ${sessionId} and bm.kind = 'beats' and bm.track_id is null and bm.region_id is null`;
    return sql<number | null>`
        case when exists (select 1 from analysis bm where ${map}) then (
            with gaps as (
                select t - lag(t) over (order by t) as gap
                  from (select beat.value::float8 as t
                          from analysis bm
                         cross join lateral jsonb_array_elements_text(
                               case when jsonb_typeof(bm.data->'beats') = 'array' then bm.data->'beats' else '[]'::jsonb end
                               ) as beat(value)
                         where ${map}) beats
                 where t >= ${start} and t < ${end}
            ), middle as (
                select percentile_cont(0.5) within group (order by gap) as gap, count(*) as n
                  from gaps
                 where gap is not null
            )
            select round((60 / nullif(coalesce(
                       avg(gaps.gap) filter (where abs(gaps.gap - middle.gap) <= ${sql.lit(USUAL_WITHIN)} * middle.gap),
                       max(middle.gap)), 0))::numeric, 2)::float8
              from gaps cross join middle
             where gaps.gap is not null
            having max(middle.n) >= ${sql.lit(MIN_BEATS - 1)}
        ) else (
            select nullif((old.data->>'bpm')::float8, 0)
              from analysis old
             where old.region_id = ${id} and old.kind = 'tempo'
        ) end`;
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

// the beat times in a `beats` (or old `tempo`) row's data, ascending; [] if it has none
export function beatList(data: unknown): number[] {
    const beats = ((typeof data === 'object' && data !== null ? data : {}) as { beats?: unknown }).beats;
    return Array.isArray(beats) ? beats.filter(finite).sort((a, b) => a - b) : [];
}

// The beats of one region for the player's tempo line. `beatMap` is the
// session's `beats` row data, `oldTempo` the region's own `tempo` row data
// (either may be absent); `bpm` is what regionBpm() gave for the region.
// Both rows are the worker's free-form JSON, so they are read defensively.
export function regionTempo(
    region: { startSeconds: number, endSeconds: number, bpm: number | null },
    beatMap: unknown,
    oldTempo: unknown,
): RegionTempo {
    const bpm = finite(region.bpm) && region.bpm > 0 ? region.bpm : null;
    if (beatMap !== null && beatMap !== undefined)
        return { bpm, beats: beatList(beatMap).filter(t => t >= region.startSeconds && t < region.endSeconds) };
    return { bpm, beats: beatList(oldTempo) };
}
