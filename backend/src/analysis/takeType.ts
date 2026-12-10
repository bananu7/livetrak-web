// Take type: is a region labelled with a song a full take, a partial one, or a
// false start?
//
// Nothing is stored and no audio is analysed: the answer is read off the
// regions' bounds, so labelling, splitting or dragging a region changes it on
// the next read (the same idea as the session beat map, analysis/beats.ts).
//
// The rule, per song:
//
// 1. The song's typical length is taken from its confirmed takes (regions
//    labelled with it that a person confirmed; rejected regions never count).
//    With fewer than MIN_CONFIRMED_TAKES (3) of them, all its labelled takes
//    are used instead, confirmed or not: one or two confirmed takes say too
//    little (the only confirmed one may well be a false start).
// 2. Short takes must not drag that length down (a song the band keeps
//    restarting has more false starts than full takes), so it is not a plain
//    median: first the 75th percentile of the lengths is found, then the
//    typical length is the median of the takes at least half that long. Full
//    takes are the long ones, so this holds until three takes in four are
//    short; one over-long region (two songs glued together) barely moves it.
// 3. A take at least FULL_TAKE_RATIO (half) of the typical length is `full`.
//    A shorter one is a `false-start` if it is under FALSE_START_SECONDS
//    (30 s), else `partial`.
//
// What follows from it:
// - a song with a single take: that take is the typical length, so it is full;
// - a very short song (a 40 s intro piece): its 40 s takes are full, and a
//   25 s take of it is too (more than half); under 30 s only means "false
//   start" for a take that is also under half the song;
// - a region without a song has no take type (null).

import { type AliasedRawBuilder, type RawBuilder, sql } from 'kysely';
import type { TakeType } from '../api/types.js';

// a take at least this share of the song's typical length is a full take
export const FULL_TAKE_RATIO = 0.5;
// a take that isn't full and is shorter than this is a false start, not a partial take
export const FALSE_START_SECONDS = 30;
// where the long takes are looked for: see step 2 above
export const ANCHOR_PERCENTILE = 0.75;
// with fewer confirmed takes than this, unconfirmed ones count towards the typical length too
export const MIN_CONFIRMED_TAKES = 3;

export type SongLengths = { songId: number, typicalSeconds: number };

// A derived table with one row per song that has takes: its typical take
// length (steps 1 and 2). One pass over the labelled regions, for any number
// of songs; join it on the song id.
export function songLengths<A extends string>(alias: A): AliasedRawBuilder<SongLengths, A> {
    return sql<SongLengths>`(
        with pool as (
            select song_id, len
              from (select song_id, end_seconds - start_seconds as len,
                           confirmed_at is not null as confirmed,
                           count(confirmed_at) over (partition by song_id) as confirmed_takes
                      from regions
                     where song_id is not null and rejected_at is null) takes
             where confirmed or confirmed_takes < ${sql.lit(MIN_CONFIRMED_TAKES)}
        ), anchor as (
            select song_id, percentile_cont(${sql.lit(ANCHOR_PERCENTILE)}) within group (order by len) as long_len
              from pool
             group by song_id
        )
        select pool.song_id, percentile_cont(0.5) within group (order by pool.len)::float8 as typical_seconds
          from pool
          join anchor on anchor.song_id = pool.song_id
         where pool.len >= ${sql.lit(FULL_TAKE_RATIO)} * anchor.long_len
         group by pool.song_id
    )`.as(alias);
}

// SQL for a region's take type (step 3). `region` is the name or alias of the
// regions table in the query, `lengths` that of the songLengths() table joined
// on the region's song. Null for a region without a song.
export function takeType(region: string, lengths: string): RawBuilder<TakeType | null> {
    const songId = sql.ref(`${region}.songId`);
    const len = sql`(${sql.ref(`${region}.endSeconds`)} - ${sql.ref(`${region}.startSeconds`)})`;
    const typical = sql.ref(`${lengths}.typicalSeconds`);
    return sql<TakeType | null>`
        case when ${songId} is null then null
             when ${typical} is null or ${len} >= ${sql.lit(FULL_TAKE_RATIO)} * ${typical} then 'full'
             when ${len} < ${sql.lit(FALSE_START_SECONDS)} then 'false-start'
             else 'partial' end`;
}
