// Better Auth setup: username (or email) + password, no public sign-up, roles via the admin plugin.
// The site is on the open internet, so sign-in is rate limited, cookies are
// locked down and cross-origin POSTs are refused.

import { betterAuth } from 'better-auth';
import { admin } from 'better-auth/plugins/admin';
import { adminAc, userAc } from 'better-auth/plugins/admin/access';
import { username } from 'better-auth/plugins/username';
import type { Kysely } from 'kysely';
import type { Database } from './db/schema.js';

export type AuthOptions = {
    // at least 32 random bytes; signs session cookies
    secret: string,
    // public URL of the site, e.g. https://livetrak-web.nova.banachewicz.pl
    baseURL: string,
    // Rate limiting is on unless this is false. Better Auth alone would only
    // enable it when NODE_ENV=production; we want it everywhere, and tests
    // switch it off where they sign in a lot.
    rateLimit?: boolean,
    // Reverse proxies (IPs or CIDRs) whose X-Forwarded-For entries are skipped
    // when finding the client IP. Not needed while Traefik is the only hop: it
    // drops client-sent X-Forwarded-For and sends a single address.
    trustedProxies?: string[],
};

// Managing users is admin-only. editor/listener differ only in what the app's
// own routes allow, so both get the plain user role here.
const roles = {
    admin: adminAc,
    editor: userAc,
    listener: userAc,
};

const DAY = 60 * 60 * 24;

// Sign-in attempts per client IP per minute. Small enough to make guessing a
// 12+ character password hopeless, large enough for a few typos.
export const SIGN_IN_LIMIT = { window: 60, max: 5 };

// Usernames: letters, digits and underscores (the plugin's default check),
// stored lowercase.
export const USERNAME_LENGTH = { min: 2, max: 30 };
// Placeholder emails are <username>@ this. `.invalid` is reserved (RFC 2606):
// it can never be a real address, so nothing can ever be mailed to it.
export const USERNAME_EMAIL_DOMAIN = 'users.livetrak.invalid';

export function createAuth(db: Kysely<Database>, opts: AuthOptions) {
    const origin = new URL(opts.baseURL).origin;
    return betterAuth({
        // The app's Kysely instance; its CamelCasePlugin maps Better Auth's
        // camelCase fields to our snake_case columns.
        database: { db, type: 'postgres' },
        secret: opts.secret,
        baseURL: opts.baseURL,
        basePath: '/api/auth',
        // CSRF protection: POSTs that carry a cookie, or come from a browser
        // (Origin / Referer / Sec-Fetch-* headers), must come from this origin.
        trustedOrigins: [origin],
        user: { modelName: 'users' },
        session: {
            modelName: 'auth_sessions',
            // a band member signs in once per device; the session slides while used
            expiresIn: 30 * DAY,
            updateAge: DAY,
        },
        account: { modelName: 'auth_accounts' },
        verification: { modelName: 'auth_verifications' },
        emailAndPassword: {
            enabled: true,
            // accounts are created by the users script, never by visitors
            disableSignUp: true,
            minPasswordLength: 12,
        },
        rateLimit: {
            enabled: opts.rateLimit ?? true,
            // in-process memory: fine for a single pod, resets on restart
            storage: 'memory',
            // everything else under /api/auth, per client IP and path
            window: 60,
            max: 100,
            customRules: {
                '/sign-in/*': SIGN_IN_LIMIT,
            },
        },
        advanced: {
            // Traefik terminates TLS and sets X-Forwarded-For
            ipAddress: {
                ipAddressHeaders: ['x-forwarded-for'],
                ...(opts.trustedProxies?.length ? { trustedProxies: opts.trustedProxies } : {}),
            },
            // Secure only over https, so plain-http local development still works
            useSecureCookies: origin.startsWith('https://'),
            defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
            // Better Auth skips the origin check when NODE_ENV=test; keep it on
            // so the tests exercise what production does.
            disableOriginCheck: false,
            disableCSRFCheck: false,
        },
        plugins: [
            admin({
                roles,
                defaultRole: 'listener',
                adminRoles: ['admin'],
            }),
            // Band members sign in with a username (POST /api/auth/sign-in/username,
            // rate limited by the /sign-in/* rule). Accounts still have an email,
            // a placeholder Better Auth requires; see USERNAME_EMAIL_DOMAIN.
            // `name` is the display name, so no separate displayUsername.
            username({
                minUsernameLength: USERNAME_LENGTH.min,
                maxUsernameLength: USERNAME_LENGTH.max,
                displayUsername: false,
                immutableUsername: true,
            }),
        ],
    });
}

export type Auth = ReturnType<typeof createAuth>;
