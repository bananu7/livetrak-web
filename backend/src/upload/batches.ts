// Upload batches: a session folder uploaded file by file (over tus, see
// src/routes/uploads.ts), then moved into the session root in one rename.
//
//   POST /api/uploads ----> open --(all files complete) finish--> finished
//                            |
//                            +--abort / stale cleanup--> aborted
//
// Staged files live in UPLOAD_DIR/<upload id>/<folder>/<file>, so finishing is
// a single rename of UPLOAD_DIR/<id>/<folder> to SESSION_ROOT/<folder>: the
// session folder appears complete or not at all. That needs UPLOAD_DIR on the
// same file system as SESSION_ROOT.

import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Kysely, sql } from 'kysely';
import { NEW_SESSION_PRIORITY, queueSessionAnalysis } from '../analysis/backfill.js';
import type { Database, Upload, UploadFile } from '../db/schema.js';
import { importSession } from '../import/session.js';

// The recorder's project folder name: YYMMDD_HHMMSS
export const FOLDER_RE = /^\d{6}_\d{6}$/;
// What a session folder may contain. Anything else is refused, which also
// rules out path tricks in file names.
export const FILE_RE = /^(TRACK\d+(_\d+)?\.(m4a|wav|mp3|flac|ogg|aac)|PRJDATA\.ZDT|tracks\.json)$/;
const TRACK_RE = /^TRACK/;
// A long stereo WAV is ~2 GB; anything bigger is a mistake.
export const MAX_FILE_SIZE = 4 * 1024 ** 3;
export const MAX_FILES = 64;
export const STALE_AFTER_MS = 7 * 24 * 3600 * 1000;

// An error with the HTTP status the route should answer with.
export class UploadError extends Error {
    constructor(readonly status: 400 | 404 | 409 | 500, message: string, readonly details?: unknown) {
        super(message);
    }
}

export type Declaration = { folder: string, files: { name: string, size: number }[] };

export function parseDeclaration(body: unknown): Declaration {
    const b = body as { folder?: unknown, files?: unknown } | null;
    if (!b || typeof b !== 'object')
        throw new UploadError(400, 'expected { folder, files: [{ name, size }] }');
    if (typeof b.folder !== 'string' || !FOLDER_RE.test(b.folder))
        throw new UploadError(400, 'folder must look like YYMMDD_HHMMSS');
    if (!Array.isArray(b.files) || b.files.length === 0 || b.files.length > MAX_FILES)
        throw new UploadError(400, `files must list 1 to ${MAX_FILES} files`);
    const seen = new Set<string>();
    const files = b.files.map((f: unknown) => {
        const { name, size } = (f ?? {}) as { name?: unknown, size?: unknown };
        if (typeof name !== 'string' || !FILE_RE.test(name))
            throw new UploadError(400, `not a session file: ${String(name)}`);
        if (seen.has(name))
            throw new UploadError(400, `listed twice: ${name}`);
        seen.add(name);
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_SIZE)
            throw new UploadError(400, `bad size for ${name}`);
        return { name, size };
    });
    if (!files.some(f => TRACK_RE.test(f.name)))
        throw new UploadError(400, 'no TRACK files');
    return { folder: b.folder, files };
}

export function stagingDir(uploadDir: string, uploadId: number): string {
    return join(uploadDir, String(uploadId));
}

export function stagedFolder(uploadDir: string, upload: Pick<Upload, 'id' | 'folder'>): string {
    return join(stagingDir(uploadDir, upload.id), upload.folder);
}

export function stagedFile(uploadDir: string, upload: Pick<Upload, 'id' | 'folder'>, name: string): string {
    return join(stagedFolder(uploadDir, upload), name);
}

async function exists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return false;
        throw e;
    }
}

// Bytes on disk for a staged file; 0 if it is missing.
export async function stagedSize(path: string): Promise<number> {
    try {
        return (await stat(path)).size;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return 0;
        throw e;
    }
}

async function assertFolderFree(db: Kysely<Database>, sessionRoot: string, folder: string): Promise<void> {
    if (await exists(join(sessionRoot, folder)))
        throw new UploadError(409, `session folder ${folder} already exists`);
    const session = await db.selectFrom('sessions').select('id').where('folder', '=', folder).executeTakeFirst();
    if (session)
        throw new UploadError(409, `session ${folder} already exists`);
}

export async function createBatch(
    db: Kysely<Database>, dirs: { sessionRoot: string, uploadDir: string }, userId: string, decl: Declaration,
): Promise<Upload> {
    await assertFolderFree(db, dirs.sessionRoot, decl.folder);
    const open = await db.selectFrom('uploads').select('id')
        .where('folder', '=', decl.folder).where('status', '=', 'open').executeTakeFirst();
    if (open)
        throw new UploadError(409, `${decl.folder} is already being uploaded`);

    let upload: Upload;
    try {
        upload = await db.transaction().execute(async trx => {
            const u = await trx.insertInto('uploads')
                .values({ folder: decl.folder, createdBy: userId, sessionId: null, finishedAt: null })
                .returningAll()
                .executeTakeFirstOrThrow();
            await trx.insertInto('uploadFiles')
                .values(decl.files.map(f => ({ uploadId: u.id, name: f.name, size: f.size })))
                .execute();
            return u;
        });
    } catch (e) {
        // the partial unique index on open folders: someone else got there first
        if ((e as { code?: string }).code === '23505')
            throw new UploadError(409, `${decl.folder} is already being uploaded`);
        throw e;
    }

    // Empty files up front, so the offset of every declared file is just its size on disk.
    const folder = stagedFolder(dirs.uploadDir, upload);
    await mkdir(folder, { recursive: true });
    for (const f of decl.files)
        await writeFile(join(folder, f.name), '', { flag: 'a' });
    return upload;
}

export type FileProgress = { id: number, name: string, size: number, received: number };
export type BatchProgress = {
    id: number, folder: string, status: Upload['status'], sessionId: number | null,
    createdAt: Date, updatedAt: Date, files: FileProgress[],
};

export async function batchFiles(db: Kysely<Database>, uploadId: number): Promise<UploadFile[]> {
    return db.selectFrom('uploadFiles').selectAll().where('uploadId', '=', uploadId).orderBy('name').execute();
}

// Progress per file. For open batches it is read from disk, which survives a
// crash in the middle of a write; the DB column may lag behind.
export async function batchProgress(db: Kysely<Database>, uploadDir: string, upload: Upload): Promise<BatchProgress> {
    const files = await batchFiles(db, upload.id);
    const out: FileProgress[] = [];
    for (const f of files) {
        const size = Number(f.size);
        let received: number;
        if (upload.status === 'open')
            received = await stagedSize(stagedFile(uploadDir, upload, f.name));
        else if (upload.status === 'finished')
            received = size;
        else
            received = 0;
        out.push({ id: f.id, name: f.name, size, received });
    }
    return {
        id: upload.id, folder: upload.folder, status: upload.status, sessionId: upload.sessionId,
        createdAt: upload.createdAt, updatedAt: upload.updatedAt, files: out,
    };
}

// Moves a complete batch into the session root, imports it and queues its
// analysis. Safe to call again after a failure at any step, or after success
// (returns the same session id).
export async function finishBatch(
    db: Kysely<Database>, dirs: { sessionRoot: string, uploadDir: string }, upload: Upload,
): Promise<number> {
    if (upload.status === 'finished') {
        if (upload.sessionId === null)
            throw new UploadError(409, 'the session of this upload was deleted');
        return upload.sessionId;
    }
    if (upload.status === 'aborted')
        throw new UploadError(409, 'upload was aborted');

    const staged = stagedFolder(dirs.uploadDir, upload);
    const target = join(dirs.sessionRoot, upload.folder);

    // Only finish moves the staged folder away, so if it is gone and the
    // target exists, an earlier finish got as far as the rename.
    const alreadyMoved = !(await exists(staged)) && await exists(target);
    if (!alreadyMoved) {
        const incomplete: { name: string, size: number, received: number }[] = [];
        for (const f of await batchFiles(db, upload.id)) {
            const size = Number(f.size);
            const received = await stagedSize(join(staged, f.name));
            if (received !== size)
                incomplete.push({ name: f.name, size, received });
        }
        if (incomplete.length > 0)
            throw new UploadError(409, 'some files are incomplete', { incomplete });

        await assertFolderFree(db, dirs.sessionRoot, upload.folder);
        await mkdir(dirs.sessionRoot, { recursive: true });
        try {
            // Fails if the target appeared since the check and has content.
            // (An empty directory would be replaced; nothing is lost then.)
            await rename(staged, target);
        } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR')
                throw new UploadError(409, `session folder ${upload.folder} already exists`);
            throw e;
        }
    }

    const result = await importSession(db, dirs.sessionRoot, upload.folder);
    if (result.kind === 'skipped')
        throw new UploadError(500, `import skipped ${upload.folder}: ${result.reason}`);
    const sessionId = result.sessionId;

    // a fresh upload goes ahead of the backfill; without a drum track named it
    // waits until an editor names them (the session's track list)
    await queueSessionAnalysis(db, sessionId, { priority: NEW_SESSION_PRIORITY });

    await db.updateTable('uploads')
        .set({ status: 'finished', sessionId, finishedAt: sql<Date>`now()`, updatedAt: sql<Date>`now()` })
        .where('id', '=', upload.id)
        .where('status', '=', 'open')
        .execute();
    await rm(stagingDir(dirs.uploadDir, upload.id), { recursive: true, force: true });
    return sessionId;
}

// Deletes the staged files. Aborting twice is fine; a finished batch can't be aborted.
export async function abortBatch(db: Kysely<Database>, uploadDir: string, upload: Upload): Promise<void> {
    if (upload.status === 'finished')
        throw new UploadError(409, 'upload is already finished');
    await db.updateTable('uploads')
        .set({ status: 'aborted', updatedAt: sql<Date>`now()` })
        .where('id', '=', upload.id)
        .where('status', '=', 'open')
        .execute();
    await rm(stagingDir(uploadDir, upload.id), { recursive: true, force: true });
}

// Aborts open batches nobody has written to for `maxAgeMs`, and removes
// staging directories that belong to no open batch (left behind by a crash).
// Returns the ids of the batches it aborted.
export async function cleanupStaleUploads(db: Kysely<Database>, uploadDir: string, maxAgeMs = STALE_AFTER_MS): Promise<number[]> {
    // List the directory before reading the open batches: a batch created in
    // between is then either not listed or already in the DB, never deleted.
    let entries: string[];
    try {
        entries = await readdir(uploadDir);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return [];
        throw e;
    }

    const stale = await db.selectFrom('uploads').selectAll()
        .where('status', '=', 'open')
        .where('updatedAt', '<', sql<Date>`now() - make_interval(secs => ${maxAgeMs / 1000})`)
        .execute();
    for (const upload of stale)
        await abortBatch(db, uploadDir, upload);

    const open = new Set((await db.selectFrom('uploads').select('id').where('status', '=', 'open').execute()).map(r => String(r.id)));
    for (const name of entries) {
        if (/^\d+$/.test(name) && !open.has(name))
            await rm(join(uploadDir, name), { recursive: true, force: true });
    }
    return stale.map(u => u.id);
}
