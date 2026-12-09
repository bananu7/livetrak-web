import { CamelCasePlugin, type Dialect, Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './schema.js';

// camelCase in TypeScript, snake_case in Postgres. JSON column contents
// (mix data, job payloads) are left exactly as stored.
export function camelCase(): CamelCasePlugin {
    return new CamelCasePlugin({ maintainNestedObjectKeys: true });
}

export function createDbFromDialect(dialect: Dialect): Kysely<Database> {
    return new Kysely<Database>({ dialect, plugins: [camelCase()] });
}

export function createDb(connectionString: string): Kysely<Database> {
    const pool = new pg.Pool({ connectionString, max: 10 });
    return createDbFromDialect(new PostgresDialect({ pool }));
}
