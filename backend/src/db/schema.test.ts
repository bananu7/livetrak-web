import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, createUnmigratedTestDb } from '../test/db.js';
import { Migrator } from 'kysely/migration';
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
    session_fingerprints: ['session_id', 'kind', 'version', 'params', 'source', 'dimensions', 'window_count', 'vectors',
        'level_db', 'valid', 'track_level_db', 'seconds', 'computed_at'],
    region_suggestions: ['region_id', 'song_id', 'confidence', 'min_confidence', 'candidates', 'window_count', 'evidence',
        'start_seconds', 'end_seconds', 'group_id', 'grouped_at', 'identifier', 'identifier_version',
        'thresholds_version', 'training_as_of', 'computed_at'],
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

describe('migration 0009 (song suggestions)', () => {
    const before = '0008_song_original_bpm';
    const count = async (db: Kysely<Database>, table: string) =>
        Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)}`.execute(db)).rows[0]!.n);

    it('drops the empty embeddings table and starts no job', { timeout: 30_000 }, async () => {
        const db = await createUnmigratedTestDb();
        try {
            await new Migrator({ db, provider: { getMigrations: async () => migrations } }).migrateTo(before);
            expect(await count(db, 'embeddings')).toBe(0);
            expect(await migrateToLatest(db)).toEqual(['applied 0009_song_suggestions']);
            expect(Object.keys(await columns(db))).not.toContain('embeddings');
            expect(await count(db, 'jobs')).toBe(0);
        } finally {
            await db.destroy();
        }
    });

    it('refuses, and changes nothing, if embeddings has rows', { timeout: 30_000 }, async () => {
        const db = await createUnmigratedTestDb();
        try {
            await new Migrator({ db, provider: { getMigrations: async () => migrations } }).migrateTo(before);
            await sql`insert into sessions (folder) values ('260101_100000')`.execute(db);
            await sql`insert into regions (session_id, start_seconds, end_seconds, source)
                      select id, 0, 30, 'auto' from sessions`.execute(db);
            await sql`insert into embeddings (region_id, model, window_start_seconds, window_end_seconds, embedding)
                      select id, 'test', 0, 10, '[1,0,0]' from regions`.execute(db);
            await expect(migrateToLatest(db)).rejects.toThrow(/0009_song_suggestions failed: embeddings has 1 row\(s\): refusing to drop it/);
            expect(await count(db, 'embeddings')).toBe(1);
            expect(Object.keys(await columns(db))).not.toContain('session_fingerprints');
            // with the rows dealt with, it applies
            await sql`delete from embeddings`.execute(db);
            expect(await migrateToLatest(db)).toEqual(['applied 0009_song_suggestions']);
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

    it('stores fingerprints per session and a suggestion per region', async () => {
        const s = await db.insertInto('sessions').values({ folder: '261115_105433', recordedAt: null, title: null }).returning('id').executeTakeFirstOrThrow();
        const r = await db.insertInto('regions')
            .values({ sessionId: s.id, startSeconds: 0, endSeconds: 30, songId: null, source: 'auto', confidence: null, confirmedBy: null, confirmedAt: null })
            .returning('id').executeTakeFirstOrThrow();
        const song = await db.insertInto('songs').values({ title: 'Song B', notes: null }).returning('id').executeTakeFirstOrThrow();

        // two windows of three numbers, one mixed file
        const fingerprints = (vectors: Float32Array) => db.insertInto('sessionFingerprints').values({
            sessionId: s.id, kind: 'chroma', version: 1,
            params: JSON.stringify({ windowSeconds: 10, hopSeconds: 5 }), source: JSON.stringify([{ file: 'TRACK04.m4a', size: 1 }]),
            dimensions: 3, windowCount: 2,
            vectors: new Uint8Array(vectors.buffer), levelDb: new Uint8Array(8), valid: new Uint8Array([1, 0]),
            trackLevelDb: new Uint8Array(8), seconds: 1.5,
        }).execute();
        // the blobs must have the size the counts say
        await expect(fingerprints(new Float32Array(5))).rejects.toThrow();
        await fingerprints(new Float32Array([1, 0, 0, 0, 0, 0]));
        await expect(fingerprints(new Float32Array(6))).rejects.toThrow(); // one row per session and kind
        const stored = await db.selectFrom('sessionFingerprints').selectAll().executeTakeFirstOrThrow();
        expect(Array.from(new Float32Array(new Uint8Array(stored.vectors).buffer))).toEqual([1, 0, 0, 0, 0, 0]);
        expect(stored.params).toEqual({ windowSeconds: 10, hopSeconds: 5 });

        await db.insertInto('regionSuggestions').values({
            regionId: r.id, songId: song.id, confidence: 0.99, minConfidence: 0.984,
            candidates: JSON.stringify([{ songId: song.id, score: 0.8 }]), windowCount: 4,
            startSeconds: 0, endSeconds: 30, groupId: null, groupedAt: null,
            identifier: 'chroma-knn', identifierVersion: 1, thresholdsVersion: 1, trainingAsOf: new Date(),
        }).execute();
        await expect(db.insertInto('regionSuggestions').values({
            regionId: r.id, songId: null, confidence: 1.5, minConfidence: 0.984, windowCount: 0,
            startSeconds: 0, endSeconds: 30, groupId: null, groupedAt: null,
            identifier: 'chroma-knn', identifierVersion: 1, thresholdsVersion: 1, trainingAsOf: new Date(),
        }).execute()).rejects.toThrow();
        // a deleted song is no guess; a deleted region has no suggestion; a deleted session no fingerprints
        await db.deleteFrom('songs').where('id', '=', song.id).execute();
        expect(await db.selectFrom('regionSuggestions').select(['songId', 'evidence']).execute()).toEqual([{ songId: null, evidence: {} }]);
        await db.deleteFrom('sessions').where('id', '=', s.id).execute();
        expect(await db.selectFrom('regionSuggestions').selectAll().execute()).toEqual([]);
        expect(await db.selectFrom('sessionFingerprints').select('kind').execute()).toEqual([]);
        // group numbers come from a sequence
        const { rows } = await sql<{ a: number, b: number }>`select nextval('region_group_ids')::int as a, nextval('region_group_ids')::int as b`.execute(db);
        expect(rows[0]!.b).toBe(rows[0]!.a + 1);
    });
});
