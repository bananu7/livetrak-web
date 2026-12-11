// Song suggestions: acting on what the worker stored (analysis/suggestions.ts
// reads it; it is part of every SessionRegion). The worker never labels a
// region. The two POST routes are how a suggestion becomes a label, and both
// record it as the caller's own decision (confirmed_by), like any other edit.

import type { ApiError, NameGroupResult, RegionGroup, SuggestedRegions } from '../api/types.js';
import { openRegion, queueIdentifyAfterEdit } from '../analysis/identify.js';
import { groupMembers, regionGroups, suggestedRegions } from '../analysis/suggestions.js';
import { getSessionRegion } from '../db/regions.js';
import { getSong } from '../db/songs.js';
import { requireRole, currentUser, type RouteModule } from '../http.js';
import { Fields, jsonObject, parseId } from './input.js';

const bad = (errors: string[] | string) =>
    ({ error: 'invalid request', details: Array.isArray(errors) ? errors : [errors] });

// GET /api/suggestions: the archive has a few hundred sessions, so a page is
// plenty for a screen and the whole list is never one response.
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

// A whole number from the query string within min..max; `fallback` when absent, null when it isn't one.
function pageNumber(value: string | undefined, fallback: number, min: number, max: number): number | null {
    if (value === undefined)
        return fallback;
    if (!/^\d{1,10}$/.test(value))
        return null;
    const n = Number(value);
    return n >= min && n <= max ? n : null;
}

function isUniqueViolation(e: unknown): boolean {
    return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === '23505';
}

export const suggestionRoutes: RouteModule = (app, { db }) => {
    const editor = requireRole('editor');

    // "Looks right": the region gets the suggested song, confirmed by the
    // caller. The body names the song the caller saw, so a suggestion that
    // changed in the meantime is not accepted blind.
    app.post('/api/regions/:id/suggestion/accept', editor, async c => {
        const id = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (id === null || body === null)
            return c.json(bad(id === null ? 'invalid region id' : 'expected a JSON object'), 400);
        const f = new Fields(body, ['songId']);
        const songId = f.id('songId');
        if (f.errors.length > 0)
            return c.json(bad(f.errors), 400);

        const row = await db.selectFrom('regions as r')
            .leftJoin('regionSuggestions as s', 's.regionId', 'r.id')
            .select(['r.sessionId', 's.songId as suggested'])
            .where('r.id', '=', id)
            .where(openRegion('r'))
            .executeTakeFirst();
        if (!row)
            return c.json({ error: 'no such region without a confirmed song' } satisfies ApiError, 404);
        if (row.suggested !== songId)
            return c.json({ error: 'that is not what is suggested for this region (any more)' } satisfies ApiError, 409);
        const user = currentUser(c);
        const updated = await db.updateTable('regions as r')
            .set({ songId, confirmedBy: user.id, confirmedAt: new Date(), updatedAt: new Date() })
            .where('r.id', '=', id)
            .where(openRegion('r'))
            .returning('r.id')
            .executeTakeFirst();
        if (!updated)
            return c.json({ error: 'the region was changed meanwhile' } satisfies ApiError, 409);
        await queueIdentifyAfterEdit(db, { sessionId: row.sessionId, takesChanged: true });
        return c.json(await getSessionRegion(db, id));
    });

    // Every region with a known suggestion, across sessions, for the review
    // page: a page of them (one query), most confident first.
    app.get('/api/suggestions', requireRole('listener'), async c => {
        const limit = pageNumber(c.req.query('limit'), DEFAULT_PAGE, 1, MAX_PAGE);
        const offset = pageNumber(c.req.query('offset'), 0, 0, 2 ** 31 - 1);
        if (limit === null || offset === null)
            return c.json(bad(limit === null ? `limit: expected 1..${MAX_PAGE}` : 'offset: expected a whole number, 0 or more'), 400);
        return c.json(await suggestedRegions(db, { limit, offset }) satisfies SuggestedRegions);
    });

    app.get('/api/region-groups', requireRole('listener'), async c =>
        c.json(await regionGroups(db) satisfies RegionGroup[]));

    // Names a whole group: picks or creates the song and labels the group's
    // takes with it (all of them, or the ones listed), confirmed by the caller.
    app.post('/api/region-groups/:id/name', editor, async c => {
        const groupId = parseId(c.req.param('id'));
        const body = await jsonObject(c);
        if (groupId === null || body === null)
            return c.json(bad(groupId === null ? 'invalid group id' : 'expected a JSON object'), 400);
        const f = new Fields(body, ['songId', 'title', 'regionIds']);
        const songId = f.has('songId') ? f.id('songId') : undefined;
        const title = f.string('title', { max: 200, optional: true });
        if ((songId === undefined) === (title === undefined) && f.errors.length === 0)
            f.errors.push('give either songId or title');
        const wanted = f.raw('regionIds');
        if (wanted !== undefined && !(Array.isArray(wanted) && wanted.length > 0
            && wanted.every(x => typeof x === 'number' && parseId(String(x)) !== null)))
            f.errors.push('regionIds: expected a non-empty array of ids');
        if (f.errors.length > 0)
            return c.json(bad(f.errors), 400);

        const members = await groupMembers(db, groupId);
        if (members.length === 0)
            return c.json({ error: 'no such group' } satisfies ApiError, 404);
        const ids = wanted === undefined ? members.map(m => m.id) : wanted as number[];
        const stray = ids.filter(id => !members.some(m => m.id === id));
        if (stray.length > 0)
            return c.json(bad(`regionIds: not in this group: ${stray.join(', ')}`), 400);
        if (songId !== undefined && !await getSong(db, songId))
            return c.json(bad('songId: no such song'), 400);

        const user = currentUser(c);
        let result: { songId: number, regionIds: number[] };
        try {
            result = await db.transaction().execute(async trx => {
                const song = songId ?? (await trx.insertInto('songs')
                    .values({ title: title!, notes: null })
                    .returning('id')
                    .executeTakeFirstOrThrow()).id;
                // only regions that are still open: a label someone confirmed meanwhile stays
                const labelled = await trx.updateTable('regions as r')
                    .set({ songId: song, confirmedBy: user.id, confirmedAt: new Date(), updatedAt: new Date() })
                    .where('r.id', 'in', ids)
                    .where(openRegion('r'))
                    .returning('r.id')
                    .execute();
                return { songId: song, regionIds: labelled.map(r => r.id).sort((a, b) => a - b) };
            });
        } catch (e) {
            if (isUniqueViolation(e))
                return c.json({ error: 'a song with that title exists' } satisfies ApiError, 409);
            throw e;
        }
        if (result.regionIds.length > 0)
            await queueIdentifyAfterEdit(db, { sessionId: null, takesChanged: true });
        return c.json({ song: (await getSong(db, result.songId))!, regionIds: result.regionIds } satisfies NameGroupResult);
    });
};
