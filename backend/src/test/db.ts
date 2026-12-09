// An in-process Postgres (PGlite, with pgvector) for tests, migrated to latest.
// PGlite is a single connection: fine for everything except real concurrency.

import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import type { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { createDbFromDialect } from '../db/connect.js';
import { migrateToLatest } from '../db/migrate.js';
import type { Database } from '../db/schema.js';

export async function createUnmigratedTestDb(): Promise<Kysely<Database>> {
    const pg = await PGlite.create({ extensions: { vector } });
    return createDbFromDialect(new PGliteDialect(pg));
}

export async function createTestDb(): Promise<Kysely<Database>> {
    const db = await createUnmigratedTestDb();
    await migrateToLatest(db);
    return db;
}
