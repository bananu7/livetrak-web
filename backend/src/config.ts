// Environment configuration, read once at startup.

import { DEFAULT_STREAM_RANGE_BYTES } from './files.js';
import { DEFAULT_SLOW_REQUEST_MS } from './slowLog.js';
import { defaultSongCoversDir, defaultSongFilesDir } from './songFiles.js';

// What anything that talks to the database through Better Auth needs: the
// server, and the users script.
export type AuthConfig = {
    databaseUrl: string,
    authSecret: string,
    publicUrl: string,
    // extra reverse proxies in front of Traefik, if any (see AuthOptions.trustedProxies)
    trustedProxies: string[],
};

export type Config = AuthConfig & {
    port: number,
    // directory holding the session folders: BAIT/ on the shared Longhorn volume
    sessionRoot: string,
    // staging area for uploads; must be on the same file system as sessionRoot
    uploadDir: string,
    // song attachments (sheet music, tabs); SONG_FILES_DIR, by default next to uploadDir
    songFilesDir: string,
    // apply pending migrations before serving
    migrateOnStart: boolean,
    // cache for downloaded song covers; by default next to uploadDir, on the same volume
    songCoversDir: string,
    // contact (URL or email) sent in the User-Agent of requests to MusicBrainz
    // and the cover sources; null turns metadata lookups off
    metadataContact: string | null,
    // requests that take at least this many ms are logged (slowLog.ts); 0 turns that off
    slowRequestMs: number,
    // most bytes in one answer to an <audio> element's range request (files.ts); 0: no limit
    streamRangeBytes: number,
};

function required(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name];
    if (!value)
        throw new Error(`${name} is not set`);
    return value;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
    const authSecret = required(env, 'AUTH_SECRET');
    if (authSecret.length < 32)
        throw new Error('AUTH_SECRET must be at least 32 characters');
    return {
        databaseUrl: required(env, 'DATABASE_URL'),
        authSecret,
        publicUrl: required(env, 'PUBLIC_URL'),
        trustedProxies: (env.TRUSTED_PROXIES ?? '').split(',').map(s => s.trim()).filter(Boolean),
    };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const uploadDir = required(env, 'UPLOAD_DIR');
    const metadataContact = env.METADATA_CONTACT?.trim() || null;
    // it goes into an HTTP header as it is
    if (metadataContact !== null && !/^[\x21-\x7e]{3,200}$/.test(metadataContact))
        throw new Error('METADATA_CONTACT must be a URL or an email address (printable ASCII, no spaces)');
    const slowRequestMs = Number(env.SLOW_REQUEST_MS || DEFAULT_SLOW_REQUEST_MS);
    if (!Number.isFinite(slowRequestMs) || slowRequestMs < 0)
        throw new Error('SLOW_REQUEST_MS must be a number of milliseconds (0 turns the slow request log off)');
    const streamRangeBytes = Number(env.STREAM_RANGE_BYTES || DEFAULT_STREAM_RANGE_BYTES);
    if (!Number.isInteger(streamRangeBytes) || streamRangeBytes < 0)
        throw new Error('STREAM_RANGE_BYTES must be a whole number of bytes (0 serves ranges without a limit)');
    return {
        ...loadAuthConfig(env),
        port: Number(env.PORT ?? 8080),
        sessionRoot: required(env, 'SESSION_ROOT'),
        uploadDir,
        songFilesDir: env.SONG_FILES_DIR || defaultSongFilesDir(uploadDir),
        migrateOnStart: env.MIGRATE_ON_START !== '0',
        songCoversDir: env.SONG_COVERS_DIR || defaultSongCoversDir(uploadDir),
        metadataContact,
        slowRequestMs,
        streamRangeBytes,
    };
}
