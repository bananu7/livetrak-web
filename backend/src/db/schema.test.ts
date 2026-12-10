import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, createUnmigratedTestDb } from '../test/db.js';
import { migrateDown, migrateToLatest } from './migrate.js';
import { migrations } from './migrations/index.js';
import type { Database } from './schema.js';

// Every table and column of the Kysely types, in database (snake_case) form.
// Keep in step with schema.ts.
const EXPECTED: Record<string, string[]> = {
    users: ['id', 'name', 'email', 'email_verified', 'image', 'role', 'banned', 'ban_reason', 'ban_expires', 'created_at', 'updated_at', 'username'],
    auth_sessions: ['id', 'user_id', 'token', 'expires_at', 'ip_address', 'user_agent', 'impersonated_by', 'created_at', 'updated_at'],
    auth_accounts: ['id', 'user_id', 'account_id', 'provider_id', 'access_token', 'refresh_token', 'id_token', 'access_token_expires_at', 'refresh_token_expires_at', 'scope', 'password', 'created_at', 'updated_at'],
    auth_verifications: ['id', 'identifier', 'value', 'expires_at', 'created_at', 'updated_at'],
    sessions: ['id', 'folder', 'recorded_at', 'title', 'created_at', 'updated_at', 'golden_at', 'golden_by'],
    tracks: ['id', 'session_id', 'file', 'channel', 'channel_count', 'name', 'position', 'created_at', 'updated_at'],
    markers: ['id', 'session_id', 'marker_index', 'position_seconds', 'label'],
    songs: ['id', 'title', 'notes', 'created_at', 'updated_at', 'artist', 'release', 'year', 'mb_recording_id',
        'mb_release_id', 'cover_file', 'cover_mime', 'spotify_url', 'youtube_url', 'original_bpm'],
    song_attachments: ['id', 'song_id', 'filename', 'stored_name', 'mime_type', 'size', 'label', 'instrument', 'uploaded_by', 'created_at'],
    regions: ['id', 'session_id', 'start_seconds', 'end_seconds', 'song_id', 'source', 'confidence', 'confirmed_by', 'confirmed_at', 'created_at', 'updated_at', 'rejected_at', 'rejected_by'],
    notes: ['id', 'session_id', 'region_id', 'at_seconds', 'author_id', 'body', 'created_at', 'updated_at'],
    mixes: ['id', 'session_id', 'name', 'author_id', 'song_id', 'region_id', 'data', 'data_version', 'created_at', 'updated_at', 'at_seconds'],
    analysis: ['id', 'session_id', 'track_id', 'region_id', 'kind', 'version', 'data', 'blob', 'created_at'],
    embeddings: ['id', 'region_id', 'model', 'window_start_seconds', 'window_end_seconds', 'embedding', 'created_at'],
    jobs: ['id', 'type', 'payload', 'status', 'priority', 'attempts', 'max_attempts', 'run_after', 'dedupe_key', 'locked_by', 'locked_at', 'last_error', 'created_at', 'updated_at', 'finished_at'],
    uploads: ['id', 'folder', 'created_by', 'status', 'session_id', 'created_at', 'updated_at', 'finished_at'],
    upload_files: ['id', 'upload_id', 'name', 'size', 'received', 'updated_at'],
};

async function columns(db: Kysely<Database>): Promise<Record<string, string[]>> {
    // result keys come back camelCased by the plugin
    const { rows } = await sql<{ tableName: string, columnName: string }>`
        select table_name, column_name from information_schema.columns
        where table_schema = 'public' and table_name not like 'kysely_%'
        order by table_name, ordinal_position`.execute(db);
    const out: Record<string, string[]> = {};
    for (const r of rows)
        (out[r.tableName] ??= []).push(r.columnName);
    return out;
}

describe('migrations', () => {
    // Runs every migration up, down and up again against a fresh database:
    // ~5s on CI runners, so the default 5s timeout made it flaky.
    it('apply from scratch, are idempotent, and revert cleanly', { timeout: 30_000 }, async () => {
        const db = await createUnmigratedTestDb();
        try {
            // from the index, so adding a migration doesn't mean editing this test
            const names = Object.keys(migrations);
            const all = names.map(n => `applied ${n}`);
            expect(await migrateToLatest(db)).toEqual(all);
            expect(await migrateToLatest(db)).toEqual([]);
            for (const name of [...names].reverse())
                expect(await migrateDown(db)).toEqual([`reverted ${name}`]);
            expect(await columns(db)).toEqual({});
            expect(await migrateToLatest(db)).toEqual(all);
        } finally {
            await db.destroy();
        }
    });
});

describe('schema', () => {
    let db: Kysely<Database>;
    beforeAll(async () => { db = await createTestDb(); });
    afterAll(async () => { await db.destroy(); });

    it('matches the Kysely types exactly', async () => {
        const actual = await columns(db);
        expect(Object.keys(actual).sort()).toEqual(Object.keys(EXPECTED).sort());
        for (const [table, cols] of Object.entries(EXPECTED))
            expect(actual[table], table).toEqual(cols);
    });

    it('stores a session with tracks, markers, regions, notes and mixes', async () => {
        const user = await db.insertInto('users')
            .values({ id: 'u1', name: 'Bartek', email: 'b@example.com', image: null, banReason: null, banExpires: null })
            .returning(['id', 'role', 'emailVerified'])
            .executeTakeFirstOrThrow();
        expect(user).toEqual({ id: 'u1', role: 'listener', emailVerified: false });

        const session = await db.insertInto('sessions')
            .values({ folder: '261206_104345', recordedAt: '2026-12-06T10:43:45+01:00', title: null })
            .returningAll()
            .executeTakeFirstOrThrow();
        expect(session.recordedAt).toBeInstanceOf(Date);

        await db.insertInto('tracks').values([
            { sessionId: session.id, file: 'TRACK01.m4a', channel: 1, name: 'OHL', position: 0 },
            { sessionId: session.id, file: 'TRACK09_10.m4a', channel: 9, channelCount: 2, name: 'Keys', position: 1 },
            { sessionId: session.id, file: 'TRACK02.m4a', channel: 2, name: '2', position: null },
        ]).execute();
        await expect(db.insertInto('tracks')
            .values({ sessionId: session.id, file: 'TRACK01.m4a', channel: 1, name: 'dup', position: 2 })
            .execute()).rejects.toThrow();

        await db.insertInto('markers').values({ sessionId: session.id, markerIndex: 0, positionSeconds: 12.5, label: null }).execute();

        const song = await db.insertInto('songs').values({ title: 'Song A', notes: null }).returning('id').executeTakeFirstOrThrow();
        const region = await db.insertInto('regions')
            .values({ sessionId: session.id, startSeconds: 60, endSeconds: 300, songId: song.id, source: 'auto', confidence: 0.8, confirmedBy: null, confirmedAt: null })
            .returning('id')
            .executeTakeFirstOrThrow();
        await expect(db.insertInto('regions')
            .values({ sessionId: session.id, startSeconds: 300, endSeconds: 60, songId: null, source: 'manual', confidence: null, confirmedBy: null, confirmedAt: null })
            .execute()).rejects.toThrow();

        await db.insertInto('notes').values({ sessionId: session.id, regionId: region.id, atSeconds: 75, authorId: 'u1', body: 'Bridge too fast' }).execute();

        const mixData = { tracks: { TRACK01: { gain_db: -3, pan: 0, mute: false } } };
        await db.insertInto('mixes').values({ sessionId: session.id, name: 'Rough', authorId: 'u1', songId: null, regionId: null, data: JSON.stringify(mixData) }).execute();
        const mix = await db.selectFrom('mixes').selectAll().executeTakeFirstOrThrow();
        // nested JSON keys are stored and returned as written, not camelCased
        expect(mix.data).toEqual(mixData);
        expect(mix.dataVersion).toBe(1);

        // deleting the session takes everything with it
        await db.deleteFrom('sessions').where('id', '=', session.id).execute();
        for (const t of ['tracks', 'markers', 'regions', 'notes', 'mixes'] as const) {
            const { n } = await db.selectFrom(t).select(eb => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
            expect(Number(n), t).toBe(0);
        }
    });

    it('upserts analysis results per (kind, session, track, region)', async () => {
        const s = await db.insertInto('sessions').values({ folder: '261129_104535', recordedAt: null, title: null }).returning('id').executeTakeFirstOrThrow();
        const t = await db.insertInto('tracks').values({ sessionId: s.id, file: 'TRACK01.m4a', channel: 1, name: '1', position: 0 }).returning('id').executeTakeFirstOrThrow();

        const write = (blob: number[]) => db.insertInto('analysis')
            .values({ sessionId: s.id, trackId: t.id, regionId: null, kind: 'peaks', data: null, blob: new Uint8Array(blob) })
            .onConflict(oc => oc.columns(['kind', 'sessionId', 'trackId', 'regionId']).doUpdateSet(eb => ({ blob: eb.ref('excluded.blob') })))
            .execute();
        await write([1, 2, 3]);
        await write([4, 5]);
        // a session-level result (no track) is a separate row
        await db.insertInto('analysis').values({ sessionId: s.id, trackId: null, regionId: null, kind: 'peaks', data: JSON.stringify({ n: 1 }), blob: null }).execute();

        const rows = await db.selectFrom('analysis').select(['trackId', 'blob', 'data']).orderBy('id').execute();
        expect(rows).toHaveLength(2);
        expect(Array.from(rows[0].blob!)).toEqual([4, 5]);
        expect(rows[1]).toMatchObject({ trackId: null, data: { n: 1 } });
    });

    it('stores embeddings and ranks them by cosine distance', async () => {
        const s = await db.insertInto('sessions').values({ folder: '261115_105433', recordedAt: null, title: null }).returning('id').executeTakeFirstOrThrow();
        const r = await db.insertInto('regions')
            .values({ sessionId: s.id, startSeconds: 0, endSeconds: 30, songId: null, source: 'auto', confidence: null, confirmedBy: null, confirmedAt: null })
            .returning('id').executeTakeFirstOrThrow();
        await db.insertInto('embeddings').values([
            { regionId: r.id, model: 'test', windowStartSeconds: 0, windowEndSeconds: 10, embedding: '[1,0,0]' },
            { regionId: r.id, model: 'test', windowStartSeconds: 5, windowEndSeconds: 15, embedding: '[0,1,0]' },
        ]).execute();
        const nearest = await db.selectFrom('embeddings')
            .select(['windowStartSeconds', sql<number>`embedding <=> '[0.9,0.1,0]'`.as('distance')])
            .orderBy('distance')
            .execute();
        expect(nearest.map(n => n.windowStartSeconds)).toEqual([0, 5]);
    });
});
