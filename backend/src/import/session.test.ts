import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../db/schema.js';
import { createTestDb } from '../test/db.js';
import { fakeZdt } from '../test/zdt.js';
import { importAll } from './scan.js';
import { importSession } from './session.js';

const L12_FILES = ['TRACK01.m4a', 'TRACK02.m4a', 'TRACK03.m4a', 'TRACK09_10.m4a', 'TRACK11_12.m4a'];

type Fixture = {
    files?: string[],
    // written as JSON unless already a string
    tracksJson?: unknown,
    zdt?: Uint8Array,
};

describe('session import', () => {
    let db: Kysely<Database>;
    let root: string;

    beforeAll(async () => { db = await createTestDb(); });
    afterAll(async () => { await db.destroy(); });
    beforeEach(async () => {
        await db.deleteFrom('sessions').execute();
        root = await mkdtemp(path.join(tmpdir(), 'livetrak-import-'));
    });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });

    async function folder(name: string, f: Fixture = {}): Promise<void> {
        const dir = path.join(root, name);
        await mkdir(dir);
        for (const file of f.files ?? L12_FILES)
            await writeFile(path.join(dir, file), 'x');
        if (f.tracksJson !== undefined)
            await writeFile(path.join(dir, 'tracks.json'), typeof f.tracksJson === 'string' ? f.tracksJson : JSON.stringify(f.tracksJson));
        if (f.zdt)
            await writeFile(path.join(dir, 'PRJDATA.ZDT'), f.zdt);
    }

    async function tracksOf(name: string) {
        return db.selectFrom('tracks')
            .innerJoin('sessions', 'sessions.id', 'tracks.sessionId')
            .select(['tracks.file', 'tracks.channel', 'tracks.channelCount', 'tracks.name', 'tracks.position'])
            .where('sessions.folder', '=', name)
            .orderBy('tracks.channel')
            .orderBy('tracks.file')
            .execute();
    }

    // visible tracks in mixer order, as "file=name"
    async function mixerOf(name: string): Promise<string[]> {
        const tracks = (await tracksOf(name)).filter(t => t.position !== null);
        tracks.sort((a, b) => a.position! - b.position!);
        return tracks.map(t => `${t.file}=${t.name}`);
    }

    it('creates a session with default names, channels and stereo files', async () => {
        await folder('190801_200000', { files: [...L12_FILES, 'TRACK01.peaks.dat', 'TRACK09_10.peaks-overview.dat'] });
        const result = await importSession(db, root, '190801_200000');
        expect(result).toMatchObject({ kind: 'created', tracks: 5, markers: 0 });

        expect(await tracksOf('190801_200000')).toEqual([
            { file: 'TRACK01.m4a', channel: 1, channelCount: 1, name: '1', position: 0 },
            { file: 'TRACK02.m4a', channel: 2, channelCount: 1, name: '2', position: 1 },
            { file: 'TRACK03.m4a', channel: 3, channelCount: 1, name: '3', position: 2 },
            { file: 'TRACK09_10.m4a', channel: 9, channelCount: 2, name: '9/10', position: 3 },
            { file: 'TRACK11_12.m4a', channel: 11, channelCount: 2, name: '11/12', position: 4 },
        ]);
        const session = await db.selectFrom('sessions').selectAll().executeTakeFirstOrThrow();
        expect(session.folder).toBe('190801_200000');
        expect(session.title).toBeNull();
    });

    it('stores recorded_at from the folder name in Warsaw time, across DST', async () => {
        await folder('250715_193000');
        await folder('251210_193000');
        await importAll(db, root, () => {});
        const rows = await db.selectFrom('sessions').select(['folder', 'recordedAt']).orderBy('folder').execute();
        expect(rows.map(r => [r.folder, r.recordedAt?.toISOString()])).toEqual([
            ['250715_193000', '2025-07-15T17:30:00.000Z'],
            ['251210_193000', '2025-12-10T18:30:00.000Z'],
        ]);
    });

    it('skips entries that are not sessions', async () => {
        await mkdir(path.join(root, 'older'));
        await mkdir(path.join(root, 'nagrania'));
        await mkdir(path.join(root, 'utwory'));
        await writeFile(path.join(root, 'IMG_0001.heic'), 'x');
        await writeFile(path.join(root, '240101_120000'), 'a file, not a folder');
        await folder('240102_120000', { files: ['TRACK01.peaks.dat', 'notes.txt'] });

        expect(await importSession(db, root, 'older')).toEqual({ kind: 'skipped', reason: 'not a session folder name' });
        expect(await importSession(db, root, '240101_120000')).toEqual({ kind: 'skipped', reason: 'not a directory' });
        expect(await importSession(db, root, '240102_120000')).toEqual({ kind: 'skipped', reason: 'no track files' });
        expect(await importSession(db, root, '240103_120000')).toEqual({ kind: 'skipped', reason: 'not a directory' });

        const lines: string[] = [];
        expect(await importAll(db, root, l => lines.push(l))).toEqual({ created: 0, existing: 0, skipped: 6, failed: 0 });
        expect(lines).toContain('older: skipped (not a session folder name)');
        expect(await db.selectFrom('sessions').select('id').execute()).toEqual([]);
    });

    it('uses the folder\'s own tracks.json over a template; unlisted files are hidden', async () => {
        await folder('240101_120000', { tracksJson: [{ url: 'TRACK01.m4a', name: 'template' }] });
        await folder('240108_120000', {
            tracksJson: [
                { url: 'TRACK09_10.m4a', name: 'Keys' },
                { url: 'TRACK07.m4a', name: 'not here' },
                { url: 'TRACK01.m4a', name: 'OHL' },
                { url: 'TRACK01.m4a', name: 'duplicate' },
                { url: 'TRACK02.m4a', name: '  ' },
            ],
        });
        await importAll(db, root, () => {});

        expect(await mixerOf('240108_120000')).toEqual(['TRACK09_10.m4a=Keys', 'TRACK01.m4a=OHL', 'TRACK02.m4a=2']);
        const hidden = (await tracksOf('240108_120000')).filter(t => t.position === null);
        expect(hidden.map(t => `${t.file}=${t.name}`)).toEqual(['TRACK03.m4a=3', 'TRACK11_12.m4a=11/12']);
    });

    it('carries names forward from the closest earlier session', async () => {
        await folder('240101_120000', {
            tracksJson: [
                { url: 'TRACK09_10.m4a', name: 'Keys' },
                { url: 'TRACK01.m4a', name: 'Kick' },
                { url: 'TRACK02.m4a', name: 'Bass' },
            ],
        });
        // no tracks.json: takes 240101's list
        await folder('240108_120000');
        // invalid tracks.json is ignored; a file new here is appended
        await folder('240115_120000', { files: [...L12_FILES, 'TRACK05.m4a'], tracksJson: '{ not json' });
        // a template entry whose file is missing here is dropped
        await folder('240122_120000', { files: ['TRACK01.m4a', 'TRACK02.m4a'] });

        // imported newest first on purpose: importAll sorts oldest first
        const counts = await importAll(db, root, () => {}, { folders: ['240122_120000', '240115_120000', '240108_120000', '240101_120000'] });
        expect(counts).toEqual({ created: 4, existing: 0, skipped: 0, failed: 0 });

        // tracks hidden in the template (TRACK03, TRACK11_12) stay hidden
        expect(await mixerOf('240108_120000')).toEqual(['TRACK09_10.m4a=Keys', 'TRACK01.m4a=Kick', 'TRACK02.m4a=Bass']);
        const hidden = (await tracksOf('240108_120000')).filter(t => t.position === null);
        expect(hidden.map(t => `${t.file}=${t.name}`)).toEqual(['TRACK03.m4a=3', 'TRACK11_12.m4a=11/12']);
        // a file new here (TRACK05) is appended, visible
        expect(await mixerOf('240115_120000')).toEqual([
            'TRACK09_10.m4a=Keys', 'TRACK01.m4a=Kick', 'TRACK02.m4a=Bass', 'TRACK05.m4a=5',
        ]);
        expect(await mixerOf('240122_120000')).toEqual(['TRACK01.m4a=Kick', 'TRACK02.m4a=Bass']);
    });

    it('uses names edited in the DB as the template, not the earlier folder\'s file', async () => {
        await folder('240101_120000');
        await importSession(db, root, '240101_120000');
        await db.updateTable('tracks').set({ name: 'Snare' }).where('file', '=', 'TRACK02.m4a').execute();
        await folder('240108_120000');
        await importSession(db, root, '240108_120000');
        expect(await mixerOf('240108_120000')).toContain('TRACK02.m4a=Snare');
    });

    it('reads markers from PRJDATA.ZDT and tolerates a bad one', async () => {
        await folder('240101_120000', { zdt: fakeZdt([44100, 2646000, 22050]) });
        await folder('240108_120000', { zdt: new Uint8Array(40) });
        await folder('240115_120000', { zdt: fakeZdt([44100, 88200], 0x05D0 + 12) });

        expect(await importSession(db, root, '240101_120000')).toMatchObject({ kind: 'created', markers: 3 });
        expect(await importSession(db, root, '240108_120000')).toMatchObject({ kind: 'created', markers: 0 });
        expect(await importSession(db, root, '240115_120000')).toMatchObject({ kind: 'created', markers: 1 });

        const markers = await db.selectFrom('markers')
            .innerJoin('sessions', 'sessions.id', 'markers.sessionId')
            .select(['markers.markerIndex', 'markers.positionSeconds', 'markers.label'])
            .where('sessions.folder', '=', '240101_120000')
            .orderBy('markers.markerIndex')
            .execute();
        expect(markers).toEqual([
            { markerIndex: 0, positionSeconds: 1, label: null },
            { markerIndex: 1, positionSeconds: 60, label: null },
            { markerIndex: 2, positionSeconds: 0.5, label: null },
        ]);
    });

    it('is idempotent and never overwrites what the DB owns', async () => {
        await folder('240101_120000', { tracksJson: [{ url: 'TRACK01.m4a', name: 'OHL' }], zdt: fakeZdt([44100]) });
        await folder('240108_120000');
        await mkdir(path.join(root, 'older'));
        expect(await importAll(db, root, () => {})).toEqual({ created: 2, existing: 0, skipped: 1, failed: 0 });

        await db.updateTable('tracks').set({ name: 'renamed', position: null }).where('file', '=', 'TRACK01.m4a').execute();
        await writeFile(path.join(root, '240101_120000', 'tracks.json'), JSON.stringify([{ url: 'TRACK02.m4a', name: 'new' }]));
        const before = await db.selectFrom('tracks').selectAll().orderBy('id').execute();
        const sessionsBefore = await db.selectFrom('sessions').selectAll().orderBy('id').execute();

        expect(await importAll(db, root, () => {})).toEqual({ created: 0, existing: 2, skipped: 1, failed: 0 });
        expect(await importSession(db, root, '240101_120000')).toEqual({ kind: 'existing', sessionId: sessionsBefore[0].id });
        expect(await db.selectFrom('tracks').selectAll().orderBy('id').execute()).toEqual(before);
        expect(await db.selectFrom('sessions').selectAll().orderBy('id').execute()).toEqual(sessionsBefore);
        expect(await db.selectFrom('markers').select('id').execute()).toHaveLength(1);
    });

    it('settles two importers racing on one folder', async () => {
        await folder('240101_120000');
        const results = await Promise.all([
            importSession(db, root, '240101_120000'),
            importSession(db, root, '240101_120000'),
        ]);
        expect(results.map(r => r.kind).sort()).toEqual(['created', 'existing']);
        expect(await db.selectFrom('sessions').select('id').execute()).toHaveLength(1);
        expect(await db.selectFrom('tracks').select('id').execute()).toHaveLength(5);
    });

    it('treats a session inserted after its existence check as existing', async () => {
        await folder('240101_120000');
        // PGlite runs queries in order on one connection: the importer's check
        // goes first, this insert lands while it reads the folder.
        const importing = importSession(db, root, '240101_120000');
        const other = await db.insertInto('sessions').values({ folder: '240101_120000' }).returning('id').executeTakeFirstOrThrow();
        expect(await importing).toEqual({ kind: 'existing', sessionId: other.id });
        expect(await db.selectFrom('tracks').select('id').execute()).toEqual([]);
    });

    it('imports a single folder on request', async () => {
        await folder('240101_120000');
        await folder('240108_120000');
        expect(await importAll(db, root, () => {}, { folders: ['240108_120000'] }))
            .toEqual({ created: 1, existing: 0, skipped: 0, failed: 0 });
        expect((await db.selectFrom('sessions').select('folder').execute()).map(s => s.folder)).toEqual(['240108_120000']);
    });

    it('dry run reports what would happen and writes nothing', async () => {
        await folder('240101_120000', { zdt: fakeZdt([44100]) });
        await folder('240108_120000');
        await mkdir(path.join(root, 'utwory'));
        await folder('240115_120000');
        await importSession(db, root, '240115_120000');

        const lines: string[] = [];
        const counts = await importAll(db, root, l => lines.push(l), { dryRun: true });
        expect(counts).toEqual({ created: 2, existing: 1, skipped: 1, failed: 0 });
        expect(lines).toContain('240101_120000: created (5 tracks, 1 markers)');

        expect((await db.selectFrom('sessions').select('folder').execute()).map(s => s.folder)).toEqual(['240115_120000']);
        expect(await db.selectFrom('markers').select('id').execute()).toEqual([]);
        expect(await db.selectFrom('tracks').select('id').execute()).toHaveLength(5);
    });
});
