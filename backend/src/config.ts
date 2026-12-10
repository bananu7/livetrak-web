// Environment configuration, read once at startup.

import { defaultSongFilesDir } from './songFiles.js';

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
    return {
        ...loadAuthConfig(env),
        port: Number(env.PORT ?? 8080),
        sessionRoot: required(env, 'SESSION_ROOT'),
        uploadDir,
        songFilesDir: env.SONG_FILES_DIR || defaultSongFilesDir(uploadDir),
        migrateOnStart: env.MIGRATE_ON_START !== '0',
    };
}
