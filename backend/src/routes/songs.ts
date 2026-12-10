// Read API for one song: its takes (regions labelled with it) across all
// sessions, and the notes left on them.

import { sql } from 'kysely';
import type { ApiError, SongDetail, SongNote, SongTake } from '../api/types.js';
import { SONG_METADATA_COLUMNS, songMetadata } from '../db/songs.js';
import { sessionBeatMaps } from '../analysis/beatMaps.js';
import { songStats, tempoPercent, tempoReference } from '../analysis/songStats.js';
import { songLengths, takeType } from '../analysis/takeType.js';
import { intervalsBetween, intervalsBpm, tightness } from '../analysis/tightness.js';
import { requireRole, type RouteModule } from '../http.js';
import { parseId } from './input.js';

function iso(d: Date | string): string;
function iso(d: Date | string | null): string | null;
function iso(d: Date | string | null): string | null {
    if (d === null)
        return null;
    return (d instanceof Date ? d : new Date(d)).toISOString();
}

export const songRoutes: RouteModule = (app, { db }) => {
    app.get('/api/songs/:id', requireRole('listener'), async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json({ error: 'invalid song id' } satisfies ApiError, 400);
        const song = await db.selectFrom('songs')
            .select(['songs.id', 'songs.title', 'songs.notes', ...SONG_METADATA_COLUMNS])
            .where('songs.id', '=', id)
            .executeTakeFirst();
        if (!song)
            return c.json({ error: 'not found' } satisfies ApiError, 404);

        // The song's typical take length, which its takes are typed against.
        // Read once and handed to the takes query as a one-row table: joined
        // per take instead, the planner worked the lengths of every song out
        // again for each of them (half a second for a song with 130 takes).
        const typicalSeconds = (await db.selectFrom(songLengths('lengths'))
            .select('lengths.typicalSeconds')
            .where('lengths.songId', '=', id)
            .executeTakeFirst())?.typicalSeconds ?? null;

        const [takes, notes] = await Promise.all([
            db.selectFrom('regions as r')
                .innerJoin('sessions as s', 's.id', 'r.sessionId')
                .innerJoin(sql<{ typicalSeconds: number | null }>`(select ${typicalSeconds}::float8 as typical_seconds)`.as('lengths'), join => join.onTrue())
                .select([
                    'r.id as regionId', 'r.sessionId', 's.folder as sessionFolder', 's.title as sessionTitle',
                    's.recordedAt', 'r.startSeconds', 'r.endSeconds', 'r.source', 'r.confirmedAt',
                ])
                // the tempo measured for the region before session beat maps
                // existed; used only if its session has no beat map (analysis/beats.ts)
                .select(sql<number | null>`(
                    select nullif((old.data->>'bpm')::float8, 0)
                      from analysis old
                     where old.region_id = r.id and old.kind = 'tempo')`.as('oldBpm'))
                .select(takeType('r', 'lengths').as('takeType'))
                .where('r.songId', '=', id)
                // a rejected region can't hold a song label (check constraint); said here too
                .where('r.rejectedAt', 'is', null)
                .orderBy(sql`s.recorded_at desc nulls last`)
                .orderBy('s.folder', 'desc')
                .orderBy('r.startSeconds')
                .orderBy('r.id')
                .execute(),
            // A note joins the take it's attached to, or, when it's attached to
            // no region, every take of this song whose span holds its time.
            // Overlapping takes could match one note twice; the earliest wins below.
            db.selectFrom('notes as n')
                .innerJoin('regions as r', join => join
                    .onRef('r.sessionId', '=', 'n.sessionId')
                    .on('r.songId', '=', id)
                    .on(eb => eb.or([
                        eb('n.regionId', '=', eb.ref('r.id')),
                        eb.and([
                            eb('n.regionId', 'is', null),
                            eb('n.atSeconds', '>=', eb.ref('r.startSeconds')),
                            eb('n.atSeconds', '<', eb.ref('r.endSeconds')),
                        ]),
                    ])))
                .innerJoin('sessions as s', 's.id', 'n.sessionId')
                .leftJoin('users as u', 'u.id', 'n.authorId')
                .select([
                    'n.id', 'n.sessionId', 's.folder as sessionFolder', 's.title as sessionTitle', 's.recordedAt',
                    'r.id as regionId', 'n.atSeconds', 'n.authorId', 'u.name as authorName', 'n.body',
                    'n.createdAt', 'n.updatedAt',
                ])
                .orderBy(sql`s.recorded_at desc nulls last`)
                .orderBy('s.folder', 'desc')
                .orderBy('r.startSeconds')
                .orderBy('r.id')
                .orderBy(sql`coalesce(n.at_seconds, r.start_seconds)`)
                .orderBy('n.createdAt')
                .orderBy('n.id')
                .execute(),
        ]);

        const seen = new Set<number>();
        const sessionNotes: SongNote[] = [];
        for (const n of notes) {
            if (seen.has(n.id))
                continue;
            seen.add(n.id);
            sessionNotes.push({ ...n, recordedAt: iso(n.recordedAt), createdAt: iso(n.createdAt), updatedAt: iso(n.updatedAt) });
        }

        // Tempo and tightness of each take, read off its session's beat map.
        // The maps come parsed from memory after the first request
        // (analysis/beatMaps.ts), and a take is a binary search in one, so
        // this stays cheap for a song with a hundred takes in sixty sessions.
        const beatMaps = await sessionBeatMaps(db, [...new Set(takes.map(t => t.sessionId))]);
        const measured = takes.map(({ confirmedAt, oldBpm, ...t }) => {
            const beats = beatMaps.get(t.sessionId);
            const intervals = beats ? intervalsBetween(beats, t.startSeconds, t.endSeconds) : null;
            return {
                ...t,
                recordedAt: iso(t.recordedAt),
                bpm: intervals ? intervalsBpm(intervals) : oldBpm ?? null,
                confirmed: confirmedAt !== null,
                // every take has a song, so the type is never null here
                takeType: t.takeType ?? 'full',
                tightness: intervals ? tightness(intervals) : null,
            };
        });
        const reference = tempoReference(song.originalBpm, measured);

        const body: SongDetail = {
            id: song.id,
            title: song.title,
            notes: song.notes,
            ...songMetadata(song),
            typicalSeconds,
            takes: measured.map((t): SongTake => ({ ...t, ...tempoPercent(t.bpm, reference) })),
            stats: songStats(measured, reference),
            sessionNotes,
        };
        return c.json(body);
    });
};
