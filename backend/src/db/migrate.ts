import type { Kysely } from 'kysely';
import { type MigrationResultSet, Migrator } from 'kysely/migration';
import { migrations } from './migrations/index.js';

function migrator(db: Kysely<any>): Migrator {
    return new Migrator({
        db,
        provider: { getMigrations: async () => migrations },
    });
}

function check(set: MigrationResultSet): string[] {
    const applied = (set.results ?? [])
        .filter(r => r.status === 'Success')
        .map(r => `${r.direction === 'Up' ? 'applied' : 'reverted'} ${r.migrationName}`);
    if (set.error) {
        const failed = set.results?.find(r => r.status === 'Error');
        const what = failed ? `migration ${failed.migrationName} failed` : 'migration failed';
        throw new Error(`${what}: ${set.error instanceof Error ? set.error.message : String(set.error)}`, { cause: set.error });
    }
    return applied;
}

// Applies every pending migration, each in its own transaction. Returns a log line per migration.
export async function migrateToLatest(db: Kysely<any>): Promise<string[]> {
    return check(await migrator(db).migrateToLatest());
}

// Reverts the most recent migration. For development only.
export async function migrateDown(db: Kysely<any>): Promise<string[]> {
    return check(await migrator(db).migrateDown());
}
