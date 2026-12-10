// Read API for one song: its takes (regions labelled with it) across all
// sessions, and the notes left on them.

import { sql } from 'kysely';
import type { ApiError, SongDetail, SongNote, SongTake } from '../api/types.js';
import { SONG_METADATA_COLUMNS, songMetadata } from '../db/songs.js';
import { regionBpm } from '../analysis/beats.js';
import { songLengths, takeType } from '../analysis/takeType.js';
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

        const [takes, notes] = await Promise.all([
            db.selectFrom('regions as r')
                .innerJoin('sessions as s', 's.id', 'r.sessionId')
                .leftJoin(songLengths('lengths'), 'lengths.songId', 'r.songId')
                .select([
                    'lengths.typicalSeconds',
                    'r.id as regionId', 'r.sessionId', 's.folder as sessionFolder', 's.title as sessionTitle',
                    's.recordedAt', 'r.startSeconds', 'r.endSeconds', 'r.source', 'r.confirmedAt',
                ])
                .select(regionBpm('r').as('bpm'))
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

        const body: SongDetail = {
            id: song.id,
            title: song.title,
            notes: song.notes,
            ...songMetadata(song),
            typicalSeconds: takes[0]?.typicalSeconds ?? null,
            takes: takes.map(({ confirmedAt, typicalSeconds: _, ...t }): SongTake => ({
                ...t, recordedAt: iso(t.recordedAt), bpm: t.bpm ?? null, confirmed: confirmedAt !== null,
                // every take has a song, so the type is never null here
                takeType: t.takeType ?? 'full',
            })),
            sessionNotes,
        };
        return c.json(body);
    });
};
