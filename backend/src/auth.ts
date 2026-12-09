// Better Auth setup: email + password, no public sign-up, roles via the admin plugin.
// Phase 2b builds the login routes, role checks and the account script on top of this.

import { betterAuth } from 'better-auth';
import { admin } from 'better-auth/plugins/admin';
import { adminAc, userAc } from 'better-auth/plugins/admin/access';
import type { Kysely } from 'kysely';
import type { Database } from './db/schema.js';

export type AuthOptions = {
    // at least 32 random bytes; signs session cookies
    secret: string,
    // public URL of the site, e.g. https://livetrak-web.nova.banachewicz.pl
    baseURL: string,
};

// Managing users is admin-only. editor/listener differ only in what the app's
// own routes allow, so both get the plain user role here.
const roles = {
    admin: adminAc,
    editor: userAc,
    listener: userAc,
};

export function createAuth(db: Kysely<Database>, opts: AuthOptions) {
    return betterAuth({
        // The app's Kysely instance; its CamelCasePlugin maps Better Auth's
        // camelCase fields to our snake_case columns.
        database: { db, type: 'postgres' },
        secret: opts.secret,
        baseURL: opts.baseURL,
        basePath: '/api/auth',
        user: { modelName: 'users' },
        session: { modelName: 'auth_sessions' },
        account: { modelName: 'auth_accounts' },
        verification: { modelName: 'auth_verifications' },
        emailAndPassword: {
            enabled: true,
            // accounts are created by an admin or the seed script, never by visitors
            disableSignUp: true,
            minPasswordLength: 12,
        },
        plugins: [
            admin({
                roles,
                defaultRole: 'listener',
                adminRoles: ['admin'],
            }),
        ],
    });
}

export type Auth = ReturnType<typeof createAuth>;
