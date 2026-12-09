// Registers a session folder in the database. Implemented by phase 2c (the
// importer); the upload flow (2e) calls it once a finished upload has been
// moved into place. This file fixes the signature both sides build against.

import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';

export type ImportResult =
    | { kind: 'created', sessionId: number, tracks: number, markers: number }
    // already in the database: nothing changed (the DB owns its track assignments)
    | { kind: 'existing', sessionId: number }
    // not a session folder (wrong name, no track files)
    | { kind: 'skipped', reason: string };

// Idempotent. `folder` is a direct child of `sessionRoot`, e.g. 261206_104345.
export async function importSession(_db: Kysely<Database>, _sessionRoot: string, _folder: string): Promise<ImportResult> {
    throw new Error('importSession: not implemented yet (phase 2c)');
}
