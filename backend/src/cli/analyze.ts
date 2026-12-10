// Queues sessions for the analysis worker: `npm run analyze`.
// Needs only DATABASE_URL and a migrated database.
//
//   npm run analyze                              every session not analysed yet
//   npm run analyze -- --folder 261206_104345    just that one (repeatable)
//   npm run analyze -- --force                   also sessions already analysed
//   npm run analyze -- --without-drums           also sessions with no drum track named
//   npm run analyze -- --tempo [--folder ...]    instead: tempo for regions that have none
//                                                (e.g. split or drawn by hand)

import { parseArgs } from 'node:util';
import { queueAnalysis } from '../analysis/backfill.js';
import { queueMissingRegionTempo } from '../analysis/regionTempo.js';
import { createDb } from '../db/connect.js';

function args() {
    try {
        return parseArgs({
            options: {
                folder: { type: 'string', multiple: true },
                force: { type: 'boolean', default: false },
                'without-drums': { type: 'boolean', default: false },
                tempo: { type: 'boolean', default: false },
            },
        }).values;
    } catch (e) {
        console.error(`${e instanceof Error ? e.message : e}\nusage: analyze [--folder YYMMDD_HHMMSS]... [--force] [--without-drums] | [--tempo]`);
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
    if (values.tempo) {
        const c = await queueMissingRegionTempo(db, values.folder);
        console.log(`${c.queued} regions queued for tempo, ${c.alreadyQueued} already queued`);
    } else {
        const c = await queueAnalysis(db, { folders: values.folder, force: values.force, withoutDrums: values['without-drums'] });
        console.log(`${c.queued} queued, ${c.alreadyQueued} already queued, ${c.done} already analysed (use --force to redo), `
            + `${c.noDrums} skipped with no drum track named (name them in the player, or --without-drums)`);
    }
} catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
} finally {
    await db.destroy();
}
