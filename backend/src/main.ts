import { mkdir } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createAuth } from './auth.js';
import { loadConfig } from './config.js';
import { createDb } from './db/connect.js';
import { migrateToLatest } from './db/migrate.js';
import { createMetadata } from './metadata/client.js';
import { cleanupOrphanSongFiles } from './songFiles.js';
import { cleanupStaleUploads } from './upload/batches.js';

const config = loadConfig();
const db = createDb(config.databaseUrl);

if (config.migrateOnStart) {
    for (const line of await migrateToLatest(db))
        console.log(line);
}

const auth = createAuth(db, {
    secret: config.authSecret,
    baseURL: config.publicUrl,
    trustedProxies: config.trustedProxies,
});
// Song attachments get their own directory on the volume. Not fatal if it
// can't be made now: an upload tries again, and reports the error.
await mkdir(config.songFilesDir, { recursive: true })
    .catch(e => console.error(`could not create ${config.songFilesDir}`, e));
// The cover cache is made here so a volume we can't write to shows up at
// startup, not at the first cover; covers are an extra, so it isn't fatal.
await mkdir(config.songCoversDir, { recursive: true })
    .catch(e => console.error(`can't create the cover cache ${config.songCoversDir}`, e));
if (config.metadataContact === null)
    console.log('METADATA_CONTACT is not set: MusicBrainz search and cover downloads are off');

const app = createApp({
    db, auth,
    sessionRoot: config.sessionRoot,
    uploadDir: config.uploadDir,
    songFilesDir: config.songFilesDir,
    coversDir: config.songCoversDir,
    metadata: config.metadataContact === null ? null : createMetadata({ contact: config.metadataContact }),
    slowRequestMs: config.slowRequestMs,
    streamRangeBytes: config.streamRangeBytes,
});

const server = serve({ fetch: app.fetch, port: config.port }, info => {
    console.log(`listening on :${info.port}`);
});

// Abandoned uploads (untouched for a week) would otherwise fill the volume;
// so would the files of deleted songs' attachments.
async function cleanupUploads() {
    try {
        const aborted = await cleanupStaleUploads(db, config.uploadDir);
        if (aborted.length > 0)
            console.log(`aborted stale uploads ${aborted.join(', ')}`);
    } catch (e) {
        console.error('upload cleanup failed', e);
    }
    try {
        const removed = await cleanupOrphanSongFiles(db, config.songFilesDir);
        if (removed > 0)
            console.log(`removed ${removed} song files no attachment points at`);
    } catch (e) {
        console.error('song file cleanup failed', e);
    }
}
void cleanupUploads();
const cleanupTimer = setInterval(cleanupUploads, 3600_000);
cleanupTimer.unref();

function shutdown() {
    clearInterval(cleanupTimer);
    server.close(() => {
        db.destroy().finally(() => process.exit(0));
    });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
