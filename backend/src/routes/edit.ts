// Edit API (phase 2f): session title, track assignments and order, songs,
// regions, notes, mixes and mix templates. Writes need the editor role.
//
// Who may change what (decided 2026-12-09): everyone sees everything; any
// editor may change sessions, tracks, songs, regions and mixes (mixes are
// shared, the band's common workspace); a note can be changed only by its
// author or an admin, since it's someone's own words.

import type { Context } from 'hono';
import type { Kysely } from 'kysely';
import type {
    ApiError, MixTemplate, RejectedRegion, SessionGolden, SessionMix, SessionNote, SessionRegion, SessionTrack, Song, WithUnmatched,
} from '../api/types.js';
import { NEW_SESSION_PRIORITY, queueSessionAnalysis } from '../analysis/backfill.js';
import { drumTrackIds, isDrumTrack } from '../analysis/drums.js';
import { queueRegionTempo } from '../analysis/regionTempo.js';
import { regionQuery, toSessionRegion } from '../db/regions.js';
import type { Database } from '../db/schema.js';
import { type AppEnv, currentUser, hasRole, requireRole, type RouteModule } from '../http.js';
import { MIX_DATA_VERSION, type MixData, parseMixData, rekeyChannels } from '../mix/format.js';
import { Fields, jsonObject, parseId } from './input.js';

type Ctx = Context<AppEnv>;

const bad = (c: Ctx, errors: string[] | string) =>
    c.json({ error: 'invalid request', details: Array.isArray(errors) ? errors : [errors] }, 400);
const notFound = (c: Ctx, what = 'not found') => c.json({ error: what } satisfies ApiError, 404);
const conflict = (c: Ctx, error: string) => c.json({ error } satisfies ApiError, 409);

function isUniqueViolation(e: unknown): boolean {
    return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === '23505';
}

const iso = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString();

export const editRoutes: RouteModule = (app, { db }) => {
    const editor = requireRole('editor');

    // --- sessions ---------------------------------------------------------------

    app.patch('/api/sessions/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid session id' : 'expected a JSON object');
        const f = new Fields(body, ['title']);
        const title = f.nullableString('title', 200);
        if (!f.has('title'))
            f.errors.push('title: missing');
        if (f.errors.length > 0)
            return bad(c, f.errors);
        const row = await db.updateTable('sessions')
            .set({ title: title ?? null, updatedAt: new Date() })
            .where('id', '=', id)
            .returning(['id', 'title'])
            .executeTakeFirst();
        return row ? c.json(row) : notFound(c);
    });

    // Golden = an admin has checked the session by hand from end to end (every
    // song labelled, bounds right, no false regions). The evaluation harness
    // treats golden sessions as ground truth, hence admin only.
    const setGolden = (golden: boolean) => async (c: Ctx) => {
        const id = parseId(c.req.param('id') ?? '');
        if (id === null)
            return bad(c, 'invalid session id');
        const row = await db.updateTable('sessions')
            .set(golden
                // marking a golden session again keeps who and when
                ? eb => ({
                    goldenAt: eb.fn.coalesce('goldenAt', eb.val(new Date())),
                    goldenBy: eb.fn.coalesce('goldenBy', eb.val(currentUser(c).id)),
                    updatedAt: new Date(),
                })
                : { goldenAt: null, goldenBy: null, updatedAt: new Date() })
            .where('id', '=', id)
            .returning(['id', 'goldenAt'])
            .executeTakeFirst();
        if (!row)
            return notFound(c);
        return c.json({ id: row.id, goldenAt: row.goldenAt === null ? null : iso(row.goldenAt) } satisfies SessionGolden);
    };
    app.put('/api/sessions/:id/golden', requireRole('admin'), setGolden(true));
    app.delete('/api/sessions/:id/golden', requireRole('admin'), setGolden(false));

    // The whole track list at once: names, order and which are hidden. Sending
    // the complete list (rather than moves) keeps concurrent edits from
    // producing duplicate or missing positions.
    app.put('/api/sessions/:id/tracks', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid session id' : 'expected a JSON object');
        const f = new Fields(body, ['tracks']);
        const list = f.raw('tracks');
        if (!Array.isArray(list))
            return bad(c, [...f.errors, 'tracks: expected an array']);

        const items: { id: number, name: string, hidden: boolean }[] = [];
        list.forEach((item, i) => {
            if (typeof item !== 'object' || item === null || Array.isArray(item)) {
                f.errors.push(`tracks[${i}]: expected an object`);
                return;
            }
            const t = new Fields(item as Record<string, unknown>, ['id', 'name', 'hidden']);
            const entry = { id: t.id('id'), name: t.string('name', { max: 100 }), hidden: t.boolean('hidden', { optional: true }) ?? false };
            f.errors.push(...t.errors.map(e => `tracks[${i}].${e}`));
            items.push(entry);
        });
        if (f.errors.length > 0)
            return bad(c, f.errors);

        const drumsBefore = await drumTrackIds(db, id);
        const result = await db.transaction().execute(async trx => {
            // lock the session's tracks so two saves serialize
            const existing = await trx.selectFrom('tracks').select('id').where('sessionId', '=', id).forUpdate().execute();
            if (existing.length === 0) {
                const session = await trx.selectFrom('sessions').select('id').where('id', '=', id).executeTakeFirst();
                if (!session)
                    return 'not found' as const;
            }
            const want = new Set(existing.map(t => t.id));
            const got = items.map(t => t.id);
            if (got.length !== want.size || new Set(got).size !== got.length || got.some(t => !want.has(t)))
                return 'mismatch' as const;
            let position = 0;
            for (const t of items) {
                await trx.updateTable('tracks')
                    .set({ name: t.name, position: t.hidden ? null : position++, updatedAt: new Date() })
                    .where('id', '=', t.id)
                    .execute();
            }
            return 'ok' as const;
        });
        if (result === 'not found')
            return notFound(c);
        if (result === 'mismatch')
            return bad(c, 'tracks: must list every track of the session exactly once');
        // The worker finds songs on the drums: naming them (or changing which
        // they are) is what gets a session analysed, or analysed again.
        const drumsAfter = await drumTrackIds(db, id);
        if (drumsAfter.length > 0 && drumsAfter.join() !== drumsBefore.join())
            await queueSessionAnalysis(db, id, { priority: NEW_SESSION_PRIORITY });
        return c.json(await sessionTracks(db, id));
    });

    // --- songs ----------------------------------------------------------------------

    app.get('/api/songs', requireRole('listener'), async c => {
        const rows = await db.selectFrom('songs')
            .leftJoin('regions', 'regions.songId', 'songs.id')
            .select(['songs.id', 'songs.title', 'songs.notes'])
            .select(eb => eb.fn.count<string>('regions.id').as('regionCount'))
            .groupBy('songs.id')
            .orderBy('songs.title')
            .execute();
        return c.json(rows.map((r): Song => ({ ...r, regionCount: Number(r.regionCount) })));
    });

    app.post('/api/songs', editor, async c => {
        const body = await jsonObject(c);
        if (body === null)
            return bad(c, 'expected a JSON object');
        const f = new Fields(body, ['title', 'notes']);
        const title = f.string('title', { max: 200 });
        const notes = f.nullableString('notes', 10_000);
        if (f.errors.length > 0)
            return bad(c, f.errors);
        try {
            const row = await db.insertInto('songs')
                .values({ title, notes: notes ?? null })
                .returning(['id', 'title', 'notes'])
                .executeTakeFirstOrThrow();
            return c.json({ ...row, regionCount: 0 } satisfies Song, 201);
        } catch (e) {
            if (isUniqueViolation(e))
                return conflict(c, 'a song with that title exists');
            throw e;
        }
    });

    app.patch('/api/songs/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid song id' : 'expected a JSON object');
        const f = new Fields(body, ['title', 'notes']);
        const title = f.string('title', { max: 200, optional: true });
        const notes = f.nullableString('notes', 10_000);
        if (f.errors.length > 0)
            return bad(c, f.errors);
        try {
            const row = await db.updateTable('songs')
                .set({
                    ...(title !== undefined ? { title } : {}),
                    ...(notes !== undefined ? { notes } : {}),
                    updatedAt: new Date(),
                })
                .where('id', '=', id)
                .returning('id')
                .executeTakeFirst();
            if (!row)
                return notFound(c);
        } catch (e) {
            if (isUniqueViolation(e))
                return conflict(c, 'a song with that title exists');
            throw e;
        }
        const songs = await db.selectFrom('songs')
            .leftJoin('regions', 'regions.songId', 'songs.id')
            .select(['songs.id', 'songs.title', 'songs.notes'])
            .select(eb => eb.fn.count<string>('regions.id').as('regionCount'))
            .where('songs.id', '=', id)
            .groupBy('songs.id')
            .executeTakeFirstOrThrow();
        return c.json({ ...songs, regionCount: Number(songs.regionCount) } satisfies Song);
    });

    // regions keep their bounds; they just lose the song label
    app.delete('/api/songs/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid song id');
        const r = await db.deleteFrom('songs').where('id', '=', id).executeTakeFirst();
        return r.numDeletedRows > 0n ? c.body(null, 204) : notFound(c);
    });

    // --- regions --------------------------------------------------------------------

    app.post('/api/sessions/:id/regions', editor, async c => {
        const sessionId = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (sessionId === null || body === null)
            return bad(c, sessionId === null ? 'invalid session id' : 'expected a JSON object');
        const f = new Fields(body, ['startSeconds', 'endSeconds', 'songId']);
        const startSeconds = f.seconds('startSeconds', {});
        const endSeconds = f.seconds('endSeconds', {});
        const songId = f.nullableId('songId') ?? null;
        if (f.errors.length === 0 && endSeconds <= startSeconds)
            f.errors.push('endSeconds: must be after startSeconds');
        if (f.errors.length > 0)
            return bad(c, f.errors);
        if (!await exists(db, 'sessions', sessionId))
            return notFound(c);
        if (songId !== null && !await exists(db, 'songs', songId))
            return bad(c, 'songId: no such song');
        const user = currentUser(c);
        const row = await db.insertInto('regions')
            .values({
                sessionId, startSeconds, endSeconds, songId, source: 'manual', confidence: null,
                // drawn by a person: confirmed by definition
                confirmedBy: user.id, confirmedAt: new Date(),
            })
            .returning('id')
            .executeTakeFirstOrThrow();
        await queueRegionTempo(db, row.id);
        return c.json(await region(db, row.id), 201);
    });

    // Any edit of bounds or song by a person confirms the region (it's no longer
    // just the worker's guess); `confirm: true` confirms it as it is,
    // `confirm: false` withdraws the confirmation.
    app.patch('/api/regions/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid region id' : 'expected a JSON object');
        const f = new Fields(body, ['startSeconds', 'endSeconds', 'songId', 'confirm']);
        const startSeconds = f.seconds('startSeconds', { optional: true });
        const endSeconds = f.seconds('endSeconds', { optional: true });
        const songId = f.nullableId('songId');
        const confirm = f.boolean('confirm', { optional: true });
        if (f.errors.length > 0)
            return bad(c, f.errors);

        // a rejected region is gone as far as edits go: restore it first
        const current = await db.selectFrom('regions').select(['startSeconds', 'endSeconds'])
            .where('id', '=', id).where('rejectedAt', 'is', null).executeTakeFirst();
        if (!current)
            return notFound(c);
        if ((endSeconds ?? current.endSeconds) <= (startSeconds ?? current.startSeconds))
            return bad(c, 'endSeconds: must be after startSeconds');
        if (songId !== undefined && songId !== null && !await exists(db, 'songs', songId))
            return bad(c, 'songId: no such song');

        const edited = startSeconds !== undefined || endSeconds !== undefined || songId !== undefined;
        const confirmed = confirm ?? (edited ? true : undefined);
        const user = currentUser(c);
        await db.updateTable('regions')
            .set({
                ...(startSeconds !== undefined ? { startSeconds } : {}),
                ...(endSeconds !== undefined ? { endSeconds } : {}),
                ...(songId !== undefined ? { songId } : {}),
                ...(confirmed === true ? { confirmedBy: user.id, confirmedAt: new Date() } : {}),
                ...(confirmed === false ? { confirmedBy: null, confirmedAt: null } : {}),
                updatedAt: new Date(),
            })
            .where('id', '=', id)
            .execute();
        // the old tempo was measured over the old bounds (e.g. the whole span before a split)
        if ((startSeconds !== undefined && startSeconds !== current.startSeconds)
            || (endSeconds !== undefined && endSeconds !== current.endSeconds))
            await queueRegionTempo(db, id);
        return c.json(await region(db, id));
    });

    // A real delete, for mistakes (a region drawn by accident, a duplicate):
    // the row is gone and the worker may propose that span again. For "this
    // isn't a song", reject it instead (below).
    app.delete('/api/regions/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid region id');
        const r = await db.deleteFrom('regions').where('id', '=', id).executeTakeFirst();
        return r.numDeletedRows > 0n ? c.body(null, 204) : notFound(c);
    });

    // "Not a song" (a jam, noodling, talking, tuning): the region disappears
    // from every normal read but its row stays, as a negative example for the
    // analysis and so the worker doesn't propose the same span again. It loses
    // what made it a take: the song label, and its mixes and notes are detached
    // (they stay in the session; a detached song mix is just a saved mix, a
    // detached note keeps its time). Restoring doesn't bring those back.
    app.post('/api/regions/:id/reject', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid region id');
        const user = currentUser(c);
        const found = await db.transaction().execute(async trx => {
            const row = await trx.updateTable('regions')
                .set({ rejectedAt: new Date(), rejectedBy: user.id, songId: null, updatedAt: new Date() })
                .where('id', '=', id)
                .where('rejectedAt', 'is', null)
                .returning('id')
                .executeTakeFirst();
            if (!row)
                return false;
            await trx.updateTable('mixes').set({ regionId: null, updatedAt: new Date() }).where('regionId', '=', id).execute();
            await trx.updateTable('notes').set({ regionId: null, updatedAt: new Date() }).where('regionId', '=', id).execute();
            return true;
        });
        return found ? c.body(null, 204) : notFound(c);
    });

    // Back to an ordinary, unlabelled region, confirmed by whoever restored it
    // (a person looked at it), so re-analysis leaves it alone.
    app.post('/api/regions/:id/restore', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid region id');
        const row = await db.updateTable('regions')
            .set({ rejectedAt: null, rejectedBy: null, confirmedBy: currentUser(c).id, confirmedAt: new Date(), updatedAt: new Date() })
            .where('id', '=', id)
            .where('rejectedAt', 'is not', null)
            .returning('id')
            .executeTakeFirst();
        if (!row)
            return notFound(c);
        await queueRegionTempo(db, id);
        return c.json(await region(db, id));
    });

    app.get('/api/sessions/:id/rejected-regions', requireRole('listener'), async c => {
        const sessionId = parseId(c.req.param('id'));
        if (sessionId === null)
            return bad(c, 'invalid session id');
        if (!await exists(db, 'sessions', sessionId))
            return notFound(c);
        const rows = await db.selectFrom('regions')
            .leftJoin('users', 'users.id', 'regions.rejectedBy')
            .select([
                'regions.id', 'regions.startSeconds', 'regions.endSeconds', 'regions.source',
                'regions.rejectedAt', 'regions.rejectedBy', 'users.name as rejectedByName',
            ])
            .where('regions.sessionId', '=', sessionId)
            .where('regions.rejectedAt', 'is not', null)
            .orderBy('regions.startSeconds')
            .orderBy('regions.id')
            .execute();
        return c.json(rows.map((r): RejectedRegion => ({ ...r, rejectedAt: iso(r.rejectedAt!) })));
    });

    // --- notes ------------------------------------------------------------------------

    app.post('/api/sessions/:id/notes', editor, async c => {
        const sessionId = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (sessionId === null || body === null)
            return bad(c, sessionId === null ? 'invalid session id' : 'expected a JSON object');
        const f = new Fields(body, ['body', 'atSeconds', 'regionId']);
        const text = f.string('body', { max: 10_000 });
        const atSeconds = f.nullableSeconds('atSeconds') ?? null;
        const regionId = f.nullableId('regionId') ?? null;
        if (f.errors.length > 0)
            return bad(c, f.errors);
        if (!await exists(db, 'sessions', sessionId))
            return notFound(c);
        if (regionId !== null && !await regionInSession(db, regionId, sessionId))
            return bad(c, 'regionId: no such region in this session');
        const row = await db.insertInto('notes')
            .values({ sessionId, body: text, atSeconds, regionId, authorId: currentUser(c).id })
            .returning('id')
            .executeTakeFirstOrThrow();
        return c.json(await note(db, row.id), 201);
    });

    app.patch('/api/notes/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid note id' : 'expected a JSON object');
        const f = new Fields(body, ['body', 'atSeconds', 'regionId']);
        const text = f.string('body', { max: 10_000, optional: true });
        const atSeconds = f.nullableSeconds('atSeconds');
        const regionId = f.nullableId('regionId');
        if (f.errors.length > 0)
            return bad(c, f.errors);
        const current = await db.selectFrom('notes').select(['authorId', 'sessionId']).where('id', '=', id).executeTakeFirst();
        if (!current)
            return notFound(c);
        if (!mayChangeNote(c, current.authorId))
            return c.json({ error: 'only the author or an admin can change a note' } satisfies ApiError, 403);
        if (regionId !== undefined && regionId !== null && !await regionInSession(db, regionId, current.sessionId))
            return bad(c, 'regionId: no such region in this session');
        await db.updateTable('notes')
            .set({
                ...(text !== undefined ? { body: text } : {}),
                ...(atSeconds !== undefined ? { atSeconds } : {}),
                ...(regionId !== undefined ? { regionId } : {}),
                updatedAt: new Date(),
            })
            .where('id', '=', id)
            .execute();
        return c.json(await note(db, id));
    });

    app.delete('/api/notes/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid note id');
        const current = await db.selectFrom('notes').select('authorId').where('id', '=', id).executeTakeFirst();
        if (!current)
            return notFound(c);
        if (!mayChangeNote(c, current.authorId))
            return c.json({ error: 'only the author or an admin can delete a note' } satisfies ApiError, 403);
        await db.deleteFrom('notes').where('id', '=', id).execute();
        return c.body(null, 204);
    });

    // --- mixes and templates ---------------------------------------------------------------

    app.get('/api/mix-templates', requireRole('listener'), async c => {
        const rows = await mixQuery(db).where('mixes.sessionId', 'is', null).orderBy('mixes.name').execute();
        return c.json(rows.map(toTemplate));
    });

    app.post('/api/sessions/:id/mixes', editor, async c => {
        const sessionId = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (sessionId === null || body === null)
            return bad(c, sessionId === null ? 'invalid session id' : 'expected a JSON object');
        const f = new Fields(body, ['name', 'data', 'atSeconds', 'songId', 'regionId']);
        const name = f.string('name', { max: 200 });
        const atSeconds = f.nullableSeconds('atSeconds') ?? null;
        const songId = f.nullableId('songId') ?? null;
        const regionId = f.nullableId('regionId') ?? null;
        const parsed = parseMixData(f.raw('data'));
        if (!parsed.ok)
            f.errors.push(...parsed.errors);
        if (f.errors.length > 0 || !parsed.ok)
            return bad(c, f.errors);
        if (!await exists(db, 'sessions', sessionId))
            return notFound(c);
        const refs = await checkMixRefs(db, sessionId, parsed.data, songId, regionId);
        if (refs.length > 0)
            return bad(c, refs);
        try {
            const row = await db.insertInto('mixes')
                .values({
                    sessionId, name, atSeconds, songId, regionId, authorId: currentUser(c).id,
                    data: JSON.stringify(parsed.data), dataVersion: MIX_DATA_VERSION,
                })
                .returning('id')
                .executeTakeFirstOrThrow();
            return c.json(toSessionMix(await mixQuery(db).where('mixes.id', '=', row.id).executeTakeFirstOrThrow()), 201);
        } catch (e) {
            if (isUniqueViolation(e))
                return conflict(c, 'another snapshot is pinned at that time');
            throw e;
        }
    });

    app.patch('/api/mixes/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid mix id' : 'expected a JSON object');
        const current = await db.selectFrom('mixes').select('sessionId').where('id', '=', id).executeTakeFirst();
        if (!current)
            return notFound(c);
        const isTemplate = current.sessionId === null;
        const f = new Fields(body, isTemplate ? ['name', 'data'] : ['name', 'data', 'atSeconds', 'songId', 'regionId']);
        const name = f.string('name', { max: 200, optional: true });
        const atSeconds = f.nullableSeconds('atSeconds');
        const songId = f.nullableId('songId');
        const regionId = f.nullableId('regionId');
        let data: MixData | undefined;
        if (f.has('data')) {
            const parsed = parseMixData(f.raw('data'));
            if (parsed.ok)
                data = parsed.data;
            else
                f.errors.push(...parsed.errors);
        }
        if (f.errors.length > 0)
            return bad(c, f.errors);
        if (!isTemplate) {
            const refs = await checkMixRefs(db, current.sessionId!, data ?? null,
                songId === undefined ? null : songId, regionId === undefined ? null : regionId);
            if (refs.length > 0)
                return bad(c, refs);
        }
        try {
            await db.updateTable('mixes')
                .set({
                    ...(name !== undefined ? { name } : {}),
                    ...(data !== undefined ? { data: JSON.stringify(data), dataVersion: MIX_DATA_VERSION } : {}),
                    ...(atSeconds !== undefined ? { atSeconds } : {}),
                    ...(songId !== undefined ? { songId } : {}),
                    ...(regionId !== undefined ? { regionId } : {}),
                    updatedAt: new Date(),
                })
                .where('id', '=', id)
                .execute();
        } catch (e) {
            if (isUniqueViolation(e))
                return conflict(c, 'another snapshot is pinned at that time');
            throw e;
        }
        const row = await mixQuery(db).where('mixes.id', '=', id).executeTakeFirstOrThrow();
        return c.json(isTemplate ? toTemplate(row) : toSessionMix(row));
    });

    app.delete('/api/mixes/:id', editor, async c => {
        const id = parseId(c.req.param('id'));
        if (id === null)
            return bad(c, 'invalid mix id');
        const r = await db.deleteFrom('mixes').where('id', '=', id).executeTakeFirst();
        return r.numDeletedRows > 0n ? c.body(null, 204) : notFound(c);
    });

    // Session mix -> template: channels re-keyed from track file to track name.
    app.post('/api/mixes/:id/template', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return bad(c, id === null ? 'invalid mix id' : 'expected a JSON object');
        const f = new Fields(body, ['name']);
        const name = f.string('name', { max: 200 });
        if (f.errors.length > 0)
            return bad(c, f.errors);
        const mix = await db.selectFrom('mixes').select(['sessionId', 'data']).where('id', '=', id).executeTakeFirst();
        if (!mix)
            return notFound(c);
        if (mix.sessionId === null)
            return bad(c, 'that mix is already a template');
        const parsed = parseMixData(mix.data);
        if (!parsed.ok)
            return conflict(c, 'the stored mix is not in the current format');
        const tracks = await db.selectFrom('tracks').select(['file', 'name']).where('sessionId', '=', mix.sessionId).execute();
        const nameOf = new Map(tracks.map(t => [t.file, t.name]));
        const { data, unmatched } = rekeyChannels(parsed.data, file => nameOf.get(file));
        const row = await db.insertInto('mixes')
            .values({ sessionId: null, name, authorId: currentUser(c).id, songId: null, regionId: null, atSeconds: null, data: JSON.stringify(data), dataVersion: MIX_DATA_VERSION })
            .returning('id')
            .executeTakeFirstOrThrow();
        const template = toTemplate(await mixQuery(db).where('mixes.id', '=', row.id).executeTakeFirstOrThrow());
        return c.json({ ...template, unmatched } satisfies WithUnmatched<MixTemplate>, 201);
    });

    // Template -> new session mix: channels re-keyed from track name to file.
    // Visible tracks win when a name occurs twice.
    app.post('/api/sessions/:id/mixes/from-template', editor, async c => {
        const sessionId = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (sessionId === null || body === null)
            return bad(c, sessionId === null ? 'invalid session id' : 'expected a JSON object');
        const f = new Fields(body, ['templateId', 'name', 'atSeconds']);
        const templateId = f.id('templateId');
        const name = f.string('name', { max: 200, optional: true });
        const atSeconds = f.nullableSeconds('atSeconds') ?? null;
        if (f.errors.length > 0)
            return bad(c, f.errors);
        if (!await exists(db, 'sessions', sessionId))
            return notFound(c);
        const template = await db.selectFrom('mixes').select(['name', 'data']).where('id', '=', templateId).where('sessionId', 'is', null).executeTakeFirst();
        if (!template)
            return bad(c, 'templateId: no such template');
        const parsed = parseMixData(template.data);
        if (!parsed.ok)
            return conflict(c, 'the stored template is not in the current format');
        const tracks = await db.selectFrom('tracks').select(['file', 'name', 'position']).where('sessionId', '=', sessionId)
            .orderBy(eb => eb.case().when('position', 'is', null).then(1).else(0).end())
            .orderBy('position')
            .execute();
        const fileOf = new Map<string, string>();
        for (const t of tracks)
            if (!fileOf.has(t.name))
                fileOf.set(t.name, t.file);
        const { data, unmatched } = rekeyChannels(parsed.data, n => fileOf.get(n));
        try {
            const row = await db.insertInto('mixes')
                .values({
                    sessionId, name: name ?? template.name, atSeconds, songId: null, regionId: null,
                    authorId: currentUser(c).id, data: JSON.stringify(data), dataVersion: MIX_DATA_VERSION,
                })
                .returning('id')
                .executeTakeFirstOrThrow();
            const mix = toSessionMix(await mixQuery(db).where('mixes.id', '=', row.id).executeTakeFirstOrThrow());
            return c.json({ ...mix, unmatched } satisfies WithUnmatched<SessionMix>, 201);
        } catch (e) {
            if (isUniqueViolation(e))
                return conflict(c, 'another snapshot is pinned at that time');
            throw e;
        }
    });
};

function mayChangeNote(c: Ctx, authorId: string | null): boolean {
    const user = currentUser(c);
    return authorId === user.id || hasRole(user, 'admin');
}

async function exists(db: Kysely<Database>, table: 'sessions' | 'songs', id: number): Promise<boolean> {
    return (await db.selectFrom(table).select('id').where('id', '=', id).executeTakeFirst()) !== undefined;
}

async function regionInSession(db: Kysely<Database>, regionId: number, sessionId: number): Promise<boolean> {
    const row = await db.selectFrom('regions').select('id')
        .where('id', '=', regionId).where('sessionId', '=', sessionId).where('rejectedAt', 'is', null)
        .executeTakeFirst();
    return row !== undefined;
}

// A session mix's channel keys must be that session's track files; its song
// and region must exist (the region in the same session).
async function checkMixRefs(db: Kysely<Database>, sessionId: number, data: MixData | null, songId: number | null, regionId: number | null): Promise<string[]> {
    const errors: string[] = [];
    if (data) {
        const files = new Set((await db.selectFrom('tracks').select('file').where('sessionId', '=', sessionId).execute()).map(t => t.file));
        for (const key of Object.keys(data.channels))
            if (!files.has(key))
                errors.push(`data.channels[${JSON.stringify(key)}]: no such track in this session`);
    }
    if (songId !== null && !await exists(db, 'songs', songId))
        errors.push('songId: no such song');
    if (regionId !== null && !await regionInSession(db, regionId, sessionId))
        errors.push('regionId: no such region in this session');
    return errors;
}

async function sessionTracks(db: Kysely<Database>, sessionId: number): Promise<SessionTrack[]> {
    const rows = await db.selectFrom('tracks')
        .select(['id', 'file', 'channel', 'channelCount', 'name', 'position'])
        .select(eb => eb.exists(eb.selectFrom('analysis').select('analysis.id')
            .whereRef('analysis.trackId', '=', 'tracks.id')
            .where('analysis.kind', '=', 'peaks-overview')).as('hasPeaks'))
        .where('sessionId', '=', sessionId)
        .orderBy(eb => eb.case().when('position', 'is', null).then(1).else(0).end())
        .orderBy('position')
        .orderBy('file')
        .execute();
    return rows.map(t => ({ ...t, hasPeaks: Boolean(t.hasPeaks), hidden: t.position === null, drums: isDrumTrack(t.name) }));
}

async function region(db: Kysely<Database>, id: number): Promise<SessionRegion> {
    return toSessionRegion(await regionQuery(db).where('regions.id', '=', id).executeTakeFirstOrThrow());
}

async function note(db: Kysely<Database>, id: number): Promise<SessionNote> {
    const n = await db.selectFrom('notes')
        .leftJoin('users', 'users.id', 'notes.authorId')
        .select(['notes.id', 'notes.regionId', 'notes.atSeconds', 'notes.authorId', 'users.name as authorName', 'notes.body', 'notes.createdAt', 'notes.updatedAt'])
        .where('notes.id', '=', id)
        .executeTakeFirstOrThrow();
    return { ...n, createdAt: iso(n.createdAt), updatedAt: iso(n.updatedAt) };
}

function mixQuery(db: Kysely<Database>) {
    return db.selectFrom('mixes')
        .leftJoin('users', 'users.id', 'mixes.authorId')
        .select([
            'mixes.id', 'mixes.name', 'mixes.authorId', 'users.name as authorName', 'mixes.songId', 'mixes.regionId',
            'mixes.atSeconds', 'mixes.dataVersion', 'mixes.data', 'mixes.createdAt', 'mixes.updatedAt',
        ]);
}

type MixRow = Awaited<ReturnType<ReturnType<typeof mixQuery>['executeTakeFirstOrThrow']>>;

function toSessionMix(m: MixRow): SessionMix {
    return { ...m, createdAt: iso(m.createdAt), updatedAt: iso(m.updatedAt) };
}

function toTemplate(m: MixRow): MixTemplate {
    return {
        id: m.id, name: m.name, authorId: m.authorId, authorName: m.authorName,
        data: m.data as MixData, createdAt: iso(m.createdAt), updatedAt: iso(m.updatedAt),
    };
}
