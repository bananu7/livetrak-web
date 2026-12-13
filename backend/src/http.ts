// Shared HTTP plumbing: the app's context type, the session middleware and role checks.
// Route modules live in src/routes/ and export a RouteModule.

import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { Kysely } from 'kysely';
import type { Auth } from './auth.js';
import type { Database, Role } from './db/schema.js';
import type { Metadata } from './metadata/client.js';

export type AuthUser = Auth['$Infer']['Session']['user'];
export type AuthSession = Auth['$Infer']['Session']['session'];

export type AppEnv = {
    Variables: {
        // null when the request carries no valid session cookie
        user: AuthUser | null,
        session: AuthSession | null,
    },
};

export type AppDeps = {
    db: Kysely<Database>,
    auth: Auth,
    // directory holding the session folders (BAIT/ on the volume)
    sessionRoot: string,
    // where uploads are staged before they become a session folder; same file system as sessionRoot
    uploadDir: string,
    // where downloaded song covers are cached (SONG_COVERS_DIR)
    coversDir: string,
    // for looking songs up on MusicBrainz and fetching covers; null when
    // METADATA_CONTACT isn't set, and those endpoints then answer 503
    metadata: Metadata | null,
    // where song attachments are stored; default: inside uploadDir (defaultSongFilesDir)
    songFilesDir?: string,
    // requests at least this slow get a log line (slowLog.ts); 0 = none. Default 500
    slowRequestMs?: number,
    // most bytes in one answer to an <audio> element's range request; 0 = no
    // limit. Default DEFAULT_STREAM_RANGE_BYTES (files.ts)
    streamRangeBytes?: number,
};

export type AppType = Hono<AppEnv>;

// A route module adds its routes to the app. Register it in app.ts.
export type RouteModule = (app: AppType, deps: AppDeps) => void;

// Each role can do everything the roles below it can:
//   listener: play sessions, read everything
//   editor:   + upload, edit track assignments, notes, regions, mixes
//   admin:    + manage users
const LEVEL: Record<Role, number> = { listener: 0, editor: 1, admin: 2 };

export function hasRole(user: Pick<AuthUser, 'role'> | null, min: Role): boolean {
    if (!user)
        return false;
    const level = LEVEL[user.role as Role];
    return level !== undefined && level >= LEVEL[min];
}

// Resolves the session cookie on every request into c.var.user / c.var.session.
export function sessionMiddleware(auth: Auth): MiddlewareHandler<AppEnv> {
    return async (c, next) => {
        const result = await auth.api.getSession({ headers: c.req.raw.headers });
        c.set('user', result?.user ?? null);
        c.set('session', result?.session ?? null);
        await next();
    };
}

// 401 without a session, 403 when the user's role is below `min`.
export function requireRole(min: Role): MiddlewareHandler<AppEnv> {
    return async (c, next) => {
        const user = c.get('user');
        if (!user)
            return c.json({ error: 'not signed in' }, 401);
        if (user.banned || !hasRole(user, min))
            return c.json({ error: 'forbidden' }, 403);
        await next();
    };
}

// The signed-in user; only call behind requireRole.
export function currentUser(c: Context<AppEnv>): AuthUser {
    const user = c.get('user');
    if (!user)
        throw new Error('currentUser() called without requireRole');
    return user;
}
