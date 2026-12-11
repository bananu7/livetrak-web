// Queues sessions for the worker's song identification: `npm run identify`.
// Needs only DATABASE_URL and a migrated database. Nothing else starts
// identification for sessions that were analysed before it existed.
//
//   npm run identify                              every session with regions and no fingerprints yet
//   npm run identify -- --folder 260101_100000    just that one (repeatable)
//   npm run identify -- --force                   also sessions that have fingerprints: their
//                                                 suggestions are computed again (the fingerprints
//                                                 only if the worker's version of them changed)

import { parseArgs } from 'node:util';
import { queueIdentify } from '../analysis/identify.js';
import { createDb } from '../db/connect.js';

function args() {
    try {
        return parseArgs({
            options: {
                folder: { type: 'string', multiple: true },
                force: { type: 'boolean', default: false },
            },
        }).values;
    } catch (e) {
        console.error(`${e instanceof Error ? e.message : e}\nusage: identify [--folder YYMMDD_HHMMSS]... [--force]`);
        process.exit(2);
    }
}

const values = args();
const url = process.env.DATABASE_URL;
if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
}

const db = createDb(url);
try {
    const c = await queueIdentify(db, { folders: values.folder, force: values.force });
    console.log(`${c.queued} queued, ${c.alreadyQueued} already queued, ${c.done} have fingerprints (use --force to redo), `
        + `${c.noRegions} skipped with no regions (the worker queues them when it has analysed them)`);
} catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
} finally {
    await db.destroy();
}
