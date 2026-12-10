// Song metadata from outside: searching MusicBrainz for a song's original
// recording, and its cover (downloaded once, cached on our volume, served
// from here). Nothing is looked up or changed unless an editor asks: the
// search only lists candidates, and saving a pick is a PATCH /api/songs/:id.

import { readFile } from 'node:fs/promises';
import type { Context } from 'hono';
import type { ApiError, MetadataSearch, SongWithCoverSource } from '../api/types.js';
import { getSong } from '../db/songs.js';
import { type AppEnv, requireRole, type RouteModule } from '../http.js';
import { coverPath, findCover, removeCover, storeCover } from '../metadata/covers.js';
import { searchRecordings } from '../metadata/musicbrainz.js';
import { UpstreamError } from '../metadata/outbound.js';
import { parseId } from './input.js';

type Ctx = Context<AppEnv>;

const notConfigured = (c: Ctx) => c.json({
    error: 'metadata lookups are not configured (METADATA_CONTACT is not set on the backend)',
} satisfies ApiError, 503);

// 504 if the other site was too slow, 503 if it (or our queue to it) is busy, 502 for anything else it did wrong
function upstreamFailure(c: Ctx, e: UpstreamError) {
    const status = e.kind === 'timeout' ? 504 : e.kind === 'busy' ? 503 : 502;
    return c.json({ error: e.message } satisfies ApiError, status);
}

export const metadataRoutes: RouteModule = (app, { db, metadata, coversDir }) => {
    const editor = requireRole('editor');

    app.get('/api/metadata/search', editor, async c => {
        const title = (c.req.query('title') ?? '').trim();
        const artist = (c.req.query('artist') ?? '').trim();
        if (title === '' || title.length > 200 || artist.length > 200)
            return c.json({ error: 'invalid request', details: ['title: expected 1 to 200 characters; artist: at most 200'] }, 400);
        if (!metadata)
            return notConfigured(c);
        try {
            const candidates = await metadata.musicbrainz(() =>
                searchRecordings(metadata.outbound, title, artist === '' ? null : artist));
            return c.json({ candidates } satisfies MetadataSearch);
        } catch (e) {
            if (e instanceof UpstreamError)
                return upstreamFailure(c, e);
            throw e;
        }
    });

    // Looks for the song's cover (by its MusicBrainz release, else by artist +
    // title), downloads it and makes it the song's cover.
    app.post('/api/songs/:id/cover', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json({ error: 'invalid song id' } satisfies ApiError, 400);
        const song = await db.selectFrom('songs')
            .select(['title', 'artist', 'mbReleaseId', 'coverFile'])
            .where('id', '=', id)
            .executeTakeFirst();
        if (!song)
            return c.json({ error: 'not found' } satisfies ApiError, 404);
        if (!metadata)
            return notConfigured(c);
        if (!song.mbReleaseId && !song.artist)
            return c.json({ error: 'the song needs an artist or a MusicBrainz release before a cover can be found' } satisfies ApiError, 409);

        let found;
        try {
            found = await findCover(metadata.outbound, song);
        } catch (e) {
            if (e instanceof UpstreamError)
                return upstreamFailure(c, e);
            throw e;
        }
        if (!found)
            return c.json({ error: 'no cover found' } satisfies ApiError, 404);

        const stored = await storeCover(coversDir, found);
        const updated = await db.updateTable('songs')
            .set({ coverFile: stored.file, coverMime: stored.mime, updatedAt: new Date() })
            .where('id', '=', id)
            .returning('id')
            .executeTakeFirst();
        if (!updated) {
            // the song was deleted while we were downloading
            await removeCover(coversDir, stored.file);
            return c.json({ error: 'not found' } satisfies ApiError, 404);
        }
        await removeCover(coversDir, song.coverFile);
        return c.json({ ...(await getSong(db, id))!, coverSource: found.source } satisfies SongWithCoverSource);
    });

    app.delete('/api/songs/:id/cover', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json({ error: 'invalid song id' } satisfies ApiError, 400);
        const song = await db.selectFrom('songs').select('coverFile').where('id', '=', id).executeTakeFirst();
        if (!song)
            return c.json({ error: 'not found' } satisfies ApiError, 404);
        await db.updateTable('songs')
            .set({ coverFile: null, coverMime: null, updatedAt: new Date() })
            .where('id', '=', id)
            .execute();
        await removeCover(coversDir, song.coverFile);
        return c.body(null, 204);
    });

    // The cached image. Its URL changes with the cover (?v=), so it is cached
    // for a year; `private` because it sits behind the login like everything else.
    app.get('/api/songs/:id/cover', requireRole('listener'), async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return c.json({ error: 'invalid song id' } satisfies ApiError, 400);
        const song = await db.selectFrom('songs').select('coverFile').where('id', '=', id).executeTakeFirst();
        const cover = song?.coverFile ? coverPath(coversDir, song.coverFile) : null;
        if (!cover)
            return c.json({ error: 'not found' } satisfies ApiError, 404);

        const etag = `"${cover.version}"`;
        const headers = {
            // the type is one of three image types we recognised by content when
            // downloading; nosniff keeps a browser from reading it as anything else
            'Content-Type': cover.mime,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Cache-Control': 'private, max-age=31536000, immutable',
            ETag: etag,
        };
        if (c.req.header('if-none-match') === etag)
            return c.body(null, 304, headers);
        let bytes;
        try {
            bytes = await readFile(cover.path);
        } catch {
            return c.json({ error: 'not found' } satisfies ApiError, 404);
        }
        return c.body(bytes, 200, { ...headers, 'Content-Length': String(bytes.byteLength) });
    });
};
