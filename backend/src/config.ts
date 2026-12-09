// Environment configuration, read once at startup.

export type Config = {
    databaseUrl: string,
    port: number,
    // directory holding the session folders: BAIT/ on the shared Longhorn volume
    sessionRoot: string,
    // staging area for uploads; must be on the same file system as sessionRoot
    uploadDir: string,
    authSecret: string,
    publicUrl: string,
    // apply pending migrations before serving
    migrateOnStart: boolean,
};

function required(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name];
    if (!value)
        throw new Error(`${name} is not set`);
    return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const authSecret = required(env, 'AUTH_SECRET');
    if (authSecret.length < 32)
        throw new Error('AUTH_SECRET must be at least 32 characters');
    return {
        databaseUrl: required(env, 'DATABASE_URL'),
        port: Number(env.PORT ?? 8080),
        sessionRoot: required(env, 'SESSION_ROOT'),
        uploadDir: required(env, 'UPLOAD_DIR'),
        authSecret,
        publicUrl: required(env, 'PUBLIC_URL'),
        migrateOnStart: env.MIGRATE_ON_START !== '0',
    };
}
