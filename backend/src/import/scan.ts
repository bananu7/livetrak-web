// Imports every session folder under the session root, oldest first so that
// each session's track names can serve as the template for the next.

import { readdir } from 'node:fs/promises';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../db/schema.js';
import { type ImportResult, importSession } from './session.js';

export type ImportCounts = { created: number, existing: number, skipped: number, failed: number };

export type ImportOptions = {
    // only these folders (still in name order) instead of the whole root
    folders?: string[],
    // run everything in a transaction that is rolled back: reports what would happen
    dryRun?: boolean,
};

export async function importAll(
    db: Kysely<Database>,
    sessionRoot: string,
    log: (line: string) => void,
    options: ImportOptions = {},
): Promise<ImportCounts> {
    // YYMMDD_HHMMSS names sort chronologically
    const folders = [...(options.folders ?? await readdir(sessionRoot))].sort();
    const counts: ImportCounts = { created: 0, existing: 0, skipped: 0, failed: 0 };

    const record = (folder: string, result: ImportResult | Error) => {
        if (result instanceof Error) {
            counts.failed++;
            log(`${folder}: failed: ${result.message}`);
            return;
        }
        counts[result.kind]++;
        switch (result.kind) {
            case 'created':
                log(`${folder}: created (${result.tracks} tracks, ${result.markers} markers)`);
                break;
            case 'existing':
                break; // the common case on a re-scan; counted only
            case 'skipped':
                log(`${folder}: skipped (${result.reason})`);
                break;
        }
    };

    if (!options.dryRun) {
        // one transaction per folder: a bad folder doesn't undo the others
        for (const folder of folders)
            record(folder, await importSession(db, sessionRoot, folder).catch(toError));
        return counts;
    }

    // Dry run: imports happen inside one transaction, so later folders see
    // earlier ones as templates exactly as in a real run, then it all rolls
    // back. A savepoint per folder keeps one failure from aborting the rest.
    // (Plain SQL savepoints: Kysely's savepoint API isn't in every driver, e.g. PGlite's.)
    const trx = await db.startTransaction().execute();
    try {
        for (const folder of folders) {
            await sql`savepoint import_folder`.execute(trx);
            const result = await importSession(trx, sessionRoot, folder).catch(toError);
            await (result instanceof Error
                ? sql`rollback to savepoint import_folder`
                : sql`release savepoint import_folder`).execute(trx);
            record(folder, result);
        }
    } finally {
        await trx.rollback().execute();
    }
    return counts;
}

function toError(e: unknown): Error {
    return e instanceof Error ? e : new Error(String(e));
}
