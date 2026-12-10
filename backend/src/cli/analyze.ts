// Queues sessions for the analysis worker: `npm run analyze`.
// Needs only DATABASE_URL and a migrated database.
//
//   npm run analyze                              every session not analysed yet
//   npm run analyze -- --folder 261206_104345    just that one (repeatable)
//   npm run analyze -- --force                   also sessions already analysed
//   npm run analyze -- --without-drums           also sessions with no drum track named
//   npm run analyze -- --beats [--folder ...]    instead: sessions analysed before the worker
//                                                tracked the session's beats (no beat map yet)

import { parseArgs } from 'node:util';
import { queueAnalysis } from '../analysis/backfill.js';
import { createDb } from '../db/connect.js';

function args() {
    try {
        return parseArgs({
            options: {
                folder: { type: 'string', multiple: true },
                force: { type: 'boolean', default: false },
                'without-drums': { type: 'boolean', default: false },
                beats: { type: 'boolean', default: false },
            },
        }).values;
    } catch (e) {
        console.error(`${e instanceof Error ? e.message : e}\nusage: analyze [--folder YYMMDD_HHMMSS]... [--force] [--without-drums] | [--beats] [--without-drums]`);
        process.exit(2);
    }
}

const values = args();
if (values.beats && values.force) {
    console.error('--beats and --force do not go together: --force alone redoes sessions, beat map included');
    process.exit(2);
}
const url = process.env.DATABASE_URL;
if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
}

const db = createDb(url);
try {
    if (values.beats) {
        const c = await queueAnalysis(db, { folders: values.folder, withoutDrums: values['without-drums'], missingBeats: true });
        console.log(`${c.queued} analysed sessions without a beat map queued, ${c.alreadyQueued} already queued, `
            + `${c.done} have one, ${c.noDrums} skipped with no drum track named (--without-drums to include them)`);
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
