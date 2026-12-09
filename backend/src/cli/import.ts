// Registers session folders from the volume: `npm run import`.
// Needs only DATABASE_URL and SESSION_ROOT (not the server's full config), and
// a migrated database.
//
//   npm run import                         every folder under SESSION_ROOT
//   npm run import -- --folder 261206_104345   just that one (repeatable)
//   npm run import -- --dry-run            report what would be imported, write nothing

import { parseArgs } from 'node:util';
import { createDb } from '../db/connect.js';
import { importAll } from '../import/scan.js';

function args() {
    try {
        return parseArgs({
            options: {
                folder: { type: 'string', multiple: true },
                'dry-run': { type: 'boolean', default: false },
            },
        }).values;
    } catch (e) {
        console.error(`${e instanceof Error ? e.message : e}\nusage: import [--folder YYMMDD_HHMMSS]... [--dry-run]`);
        process.exit(2);
    }
}

const values = args();

const url = process.env.DATABASE_URL;
const sessionRoot = process.env.SESSION_ROOT;
if (!url || !sessionRoot) {
    console.error(`${url ? 'SESSION_ROOT' : 'DATABASE_URL'} is not set`);
    process.exit(1);
}

const dryRun = values['dry-run'];
const db = createDb(url);
try {
    const counts = await importAll(db, sessionRoot, line => console.log(line), { folders: values.folder, dryRun });
    console.log(`${dryRun ? 'dry run, nothing written: ' : ''}${counts.created} created, ${counts.existing} already imported, ${counts.skipped} skipped, ${counts.failed} failed`);
    if (counts.failed > 0)
        process.exitCode = 1;
} catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
} finally {
    await db.destroy();
}
