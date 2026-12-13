// Read API for the player: the session list, one session with everything about
// it, and the files in its folder (audio streamed with range support).

import { regionBpm, regionTempo } from '../analysis/beats.js';
import { isDrumTrack } from '../analysis/drums.js';
import { regionSuggestions } from '../analysis/suggestions.js';
import { sql } from 'kysely';
import type {
    ApiError, SessionDetail, SessionMarker, SessionMix, SessionNote, SessionSummary, SessionTrack,
} from '../api/types.js';
import { DEFAULT_STREAM_RANGE_BYTES, contentType, listServableFiles, resolveFileInFolder, resolveSessionFolder, serveFile } from '../files.js';
import { regionQuery, toSessionRegion } from '../db/regions.js';
import { requireRole, type RouteModule } from '../http.js';

const MAX_ID = 2 ** 31 - 1; // Postgres integer

// The :id parameter as a positive integer, or null if it isn't one.
function parseId(value: string): number | null {
    if (!/^\d{1,10}$/.test(value))
        return null;
    const id = Number(value);
    return id >= 1 && id <= MAX_ID ? id : null;
}

function iso(d: Date | string): string;
function iso(d: Date | string | null): string | null;
function iso(d: Date | string | null): string | null {
    if (d === null)
        return null;
    return (d instanceof Date ? d : new Date(d)).toISOString();
}

const badId = (): ApiError => ({ error: 'invalid session id' });
const notFound = (): ApiError => ({ error: 'not found' });

export const sessionRoutes: RouteModule = (app, { db, sessionRoot, streamRangeBytes = DEFAULT_STREAM_RANGE_BYTES }) => {
    app.get('/api/sessions', requireRole('listener'), async c => {
        const rows = await db.selectFrom('sessions as s')
            .select(['s.id', 's.folder', 's.recordedAt', 's.title', 's.goldenAt'])
            .select(eb => [
                eb.selectFrom('tracks').whereRef('tracks.sessionId', '=', 's.id')
                    .select(eb.fn.countAll<string>().as('n')).as('trackCount'),
                eb.selectFrom('regions').whereRef('regions.sessionId', '=', 's.id')
                    .where('regions.rejectedAt', 'is', null)
                    .select(eb.fn.countAll<string>().as('n')).as('regionCount'),
                eb.selectFrom('notes').whereRef('notes.sessionId', '=', 's.id')
                    .select(eb.fn.countAll<string>().as('n')).as('noteCount'),
                // a subquery rather than a join, so the counts above aren't multiplied
                sql<string[] | null>`(
                    select array_agg(distinct songs.title order by songs.title)
                    from regions join songs on songs.id = regions.song_id
                    where regions.session_id = s.id
                )`.as('songTitles'),
                // the longest track, from the worker's overview peaks (their JSON
                // carries sampleRate, samplesPerPixel and length in pixels); null
                // until the worker has run. CASE guards the casts against odd JSON.
                sql<number | null>`(
                    select max(case
                        when jsonb_typeof(a.data->'length') = 'number'
                            and jsonb_typeof(a.data->'samplesPerPixel') = 'number'
                            and jsonb_typeof(a.data->'sampleRate') = 'number'
                            and (a.data->>'sampleRate')::float8 > 0
                        then (a.data->>'length')::float8 * (a.data->>'samplesPerPixel')::float8
                            / (a.data->>'sampleRate')::float8
                    end)
                    from analysis a
                    where a.session_id = s.id and a.kind = 'peaks-overview' and a.track_id is not null
                )`.as('durationSeconds'),
            ])
            .orderBy(sql`s.recorded_at desc nulls last`)
            .orderBy('s.folder', 'desc')
            .execute();

        const body: SessionSummary[] = rows.map(r => ({
            id: r.id,
            folder: r.folder,
            recordedAt: iso(r.recordedAt),
            title: r.title,
            goldenAt: iso(r.goldenAt),
            trackCount: Number(r.trackCount ?? 0),
            regionCount: Number(r.regionCount ?? 0),
            noteCount: Number(r.noteCount ?? 0),
            songTitles: r.songTitles ?? [],
            durationSeconds: r.durationSeconds === null ? null : Number(r.durationSeconds),
        }));
        return c.json(body);
    });

    app.get('/api/sessions/:id', requireRole('listener'), async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json(badId(), 400);
        const session = await db.selectFrom('sessions')
            .select(['id', 'folder', 'recordedAt', 'title', 'goldenAt'])
            .where('id', '=', id)
            .executeTakeFirst();
        if (!session)
            return c.json(notFound(), 404);

        const [tracks, markers, regions, notes, mixes, folderPath, suggestions] = await Promise.all([
            db.selectFrom('tracks')
                .select(['id', 'file', 'channel', 'channelCount', 'name', 'position'])
                .select(eb => eb.exists(eb.selectFrom('analysis').select('analysis.id')
                    .whereRef('analysis.trackId', '=', 'tracks.id')
                    .where('analysis.kind', '=', 'peaks-overview')).as('hasPeaks'))
                .where('sessionId', '=', id)
                .orderBy(sql`position asc nulls last`)
                .orderBy('file')
                .execute(),
            db.selectFrom('markers')
                .select(['id', 'markerIndex', 'positionSeconds', 'label'])
                .where('sessionId', '=', id)
                .orderBy('markerIndex')
                .execute(),
            regionQuery(db)
                .where('regions.sessionId', '=', id)
                .orderBy('regions.startSeconds')
                .orderBy('regions.id')
                .execute(),
            db.selectFrom('notes')
                .leftJoin('users', 'users.id', 'notes.authorId')
                .select([
                    'notes.id', 'notes.regionId', 'notes.atSeconds', 'notes.authorId',
                    'users.name as authorName', 'notes.body', 'notes.createdAt', 'notes.updatedAt',
                ])
                .where('notes.sessionId', '=', id)
                .orderBy('notes.createdAt')
                .orderBy('notes.id')
                .execute(),
            db.selectFrom('mixes')
                .leftJoin('users', 'users.id', 'mixes.authorId')
                .select([
                    'mixes.id', 'mixes.name', 'mixes.authorId', 'users.name as authorName',
                    'mixes.songId', 'mixes.regionId', 'mixes.atSeconds', 'mixes.dataVersion', 'mixes.data',
                    'mixes.createdAt', 'mixes.updatedAt',
                ])
                .where('mixes.sessionId', '=', id)
                .orderBy('mixes.createdAt', 'desc')
                .orderBy('mixes.id', 'desc')
                .execute(),
            resolveSessionFolder(sessionRoot, session.folder),
            // the worker's stored song suggestions: read for the whole session at once
            regionSuggestions(db, { sessionId: id }),
        ]);

        const body: SessionDetail = {
            id: session.id,
            folder: session.folder,
            recordedAt: iso(session.recordedAt),
            title: session.title,
            goldenAt: iso(session.goldenAt),
            tracks: tracks.map((t): SessionTrack => ({ ...t, hasPeaks: Boolean(t.hasPeaks), hidden: t.position === null, drums: isDrumTrack(t.name) })),
            markers: markers satisfies SessionMarker[],
            regions: regions.map(r => toSessionRegion(r, suggestions.get(r.id) ?? null)),
            notes: notes.map((n): SessionNote => ({ ...n, createdAt: iso(n.createdAt), updatedAt: iso(n.updatedAt) })),
            mixes: mixes.map((m): SessionMix => ({ ...m, createdAt: iso(m.createdAt), updatedAt: iso(m.updatedAt) })),
            files: folderPath ? await listServableFiles(folderPath) : [],
        };
        return c.json(body);
    });

    // GET and HEAD (Hono routes HEAD to GET handlers; serveFile skips the body).
    app.get('/api/sessions/:id/files/:name', requireRole('listener'), async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json(badId(), 400);
        // Hono has already percent-decoded the name; the whitelist admits no
        // separators or dots beyond the extension, so nothing else gets through.
        const name = c.req.param('name');
        const session = await db.selectFrom('sessions').select('folder').where('id', '=', id).executeTakeFirst();
        if (!session)
            return c.json(notFound(), 404);
        const folderPath = await resolveSessionFolder(sessionRoot, session.folder);
        const path = folderPath && await resolveFileInFolder(folderPath, name);
        if (!path)
            return c.json(notFound(), 404);
        // ?stream=1 is how the player's <audio> elements ask (fileUrl's sibling
        // streamUrl in the web app): their ranges are answered a slice at a time.
        // Anything else that reads this route gets its ranges whole.
        const sliced = c.req.query('stream') === '1' && contentType(name).startsWith('audio/');
        return serveFile(c.req.raw, path, name, { maxRangeBytes: sliced ? streamRangeBytes : 0 });
    });

    // The beats inside a region, for the player's tempo line: read off the
    // session's beat map by the region's bounds as they are now (analysis/beats.ts).
    app.get('/api/regions/:id/tempo', requireRole('listener'), async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json({ error: 'invalid region id' } satisfies ApiError, 400);
        const row = await db.selectFrom('regions')
            .leftJoin('analysis as beatMap', join => join
                .onRef('beatMap.sessionId', '=', 'regions.sessionId')
                .on('beatMap.kind', '=', 'beats')
                .on('beatMap.trackId', 'is', null)
                .on('beatMap.regionId', 'is', null))
            // from before the beat map: used until the session is analysed again
            .leftJoin('analysis as oldTempo', join => join
                .onRef('oldTempo.regionId', '=', 'regions.id')
                .on('oldTempo.kind', '=', 'tempo'))
            .select(['regions.startSeconds', 'regions.endSeconds', 'beatMap.id as beatMapId',
                'beatMap.data as beatMap', 'oldTempo.data as oldTempo'])
            .select(regionBpm('regions').as('bpm'))
            .where('regions.id', '=', id)
            .where('regions.rejectedAt', 'is', null)
            .executeTakeFirst();
        if (!row)
            return c.json(notFound(), 404);
        // a beat map row with no data still means "analysed, no beats", not "use the old row"
        return c.json(regionTempo(row, row.beatMapId === null ? null : row.beatMap ?? {}, row.oldTempo));
    });

    // Waveform peaks computed by the analysis worker (audiowaveform v2 .dat,
    // 8-bit mono): `overview` (16384 samples per pixel) or `full` (1024).
    app.get('/api/sessions/:id/tracks/:trackId/peaks/:resolution', requireRole('listener'), async c => {
        const id = parseId(c.req.param('id'));
        const trackId = parseId(c.req.param('trackId'));
        const kind = PEAKS_KINDS[c.req.param('resolution')];
        if (id === null || trackId === null || kind === undefined)
            return c.json({ error: 'invalid request' } satisfies ApiError, 400);
        const row = await db.selectFrom('analysis')
            .innerJoin('tracks', 'tracks.id', 'analysis.trackId')
            .select(['analysis.id', 'analysis.version', 'analysis.createdAt', 'analysis.blob'])
            .where('tracks.sessionId', '=', id)
            .where('analysis.trackId', '=', trackId)
            .where('analysis.kind', '=', kind)
            .executeTakeFirst();
        if (!row?.blob)
            return c.json(notFound(), 404);
        // recomputing replaces the row's blob and created_at, which changes the tag
        const etag = `"p${row.id}-${row.version}-${new Date(row.createdAt).getTime()}"`;
        const headers = { etag, 'cache-control': 'private, no-cache' };
        if (c.req.header('if-none-match') === etag)
            return c.body(null, 304, headers);
        return c.body(new Uint8Array(row.blob), 200, { ...headers, 'content-type': 'application/octet-stream' });
    });
};

const PEAKS_KINDS: Record<string, string> = { overview: 'peaks-overview', full: 'peaks' };
