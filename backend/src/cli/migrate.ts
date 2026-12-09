// Applies pending migrations: `npm run migrate` (DATABASE_URL must be set).
// `npm run migrate -- down` reverts the latest one, for development.

import { createDb } from '../db/connect.js';
import { migrateDown, migrateToLatest } from '../db/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
}

const db = createDb(url);
try {
    const lines = process.argv[2] === 'down' ? await migrateDown(db) : await migrateToLatest(db);
    console.log(lines.length > 0 ? lines.join('\n') : 'already up to date');
} catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
} finally {
    await db.destroy();
}
