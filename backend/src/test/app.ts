// A full app on PGlite for route tests, with one user per role and a helper
// that returns their session cookie.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { createApp } from '../app.js';
import { type Auth, createAuth } from '../auth.js';
import type { Database, Role } from '../db/schema.js';
import type { AppDeps } from '../http.js';
import { createMetadata } from '../metadata/client.js';
import type { FetchFn } from '../metadata/outbound.js';
import { createTestDb } from './db.js';

export const TEST_BASE_URL = 'http://localhost:8080';
export const TEST_PASSWORD = 'correct horse battery';

export type TestApp = {
    db: Kysely<Database>,
    auth: Auth,
    app: ReturnType<typeof createApp>,
    deps: AppDeps,
    // temporary directory; sessionRoot and uploadDir are inside it
    dir: string,
    // Cookie header value for a signed-in user with that role (user `<role>@example.com`)
    cookie: (role: Role) => Promise<string>,
    // app.request with the base URL filled in; pass `as` to send that role's cookie
    request: (path: string, init?: RequestInit & { as?: Role }) => Promise<Response>,
    close: () => Promise<void>,
};

// Rate limiting is off by default: the cookie helper signs in once per role,
// and every request comes from the same (fallback) client IP.
export async function createTestApp(opts: {
    sessionRoot?: string,
    rateLimit?: boolean,
    // stands in for MusicBrainz and the cover sources; without it metadata is "not configured"
    metadataFetch?: FetchFn,
} = {}): Promise<TestApp> {
    const db = await createTestDb();
    const auth = createAuth(db, { secret: 'x'.repeat(32), baseURL: TEST_BASE_URL, rateLimit: opts.rateLimit ?? false });
    const dir = await mkdtemp(join(tmpdir(), 'livetrak-test-'));
    const deps: AppDeps = {
        db,
        auth,
        sessionRoot: opts.sessionRoot ?? join(dir, 'BAIT'),
        uploadDir: join(dir, '.uploads'),
        coversDir: join(dir, '.covers'),
        metadata: opts.metadataFetch
            ? createMetadata({ contact: 'https://example.com/contact', fetch: opts.metadataFetch, minIntervalMs: 0 })
            : null,
        songFilesDir: join(dir, '.song-files'),
    };
    const app = createApp(deps);

    const cookies = new Map<Role, string>();
    async function cookie(role: Role): Promise<string> {
        const cached = cookies.get(role);
        if (cached)
            return cached;
        const email = `${role}@example.com`;
        const existing = await db.selectFrom('users').select('id').where('email', '=', email).executeTakeFirst();
        if (!existing)
            await auth.api.createUser({ body: { email, password: TEST_PASSWORD, name: role, role } });
        const res = await app.request(`${TEST_BASE_URL}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: TEST_BASE_URL },
            body: JSON.stringify({ email, password: TEST_PASSWORD }),
        });
        if (res.status !== 200)
            throw new Error(`sign-in as ${role} failed: ${res.status} ${await res.text()}`);
        const value = res.headers.get('set-cookie')!.split(';')[0];
        cookies.set(role, value);
        return value;
    }

    async function request(path: string, init: RequestInit & { as?: Role } = {}): Promise<Response> {
        const { as, ...rest } = init;
        const headers = new Headers(rest.headers);
        if (!headers.has('origin'))
            headers.set('origin', TEST_BASE_URL);
        if (as)
            headers.set('cookie', await cookie(as));
        return app.request(`${TEST_BASE_URL}${path}`, { ...rest, headers });
    }

    return {
        db, auth, app, deps, dir, cookie, request,
        close: async () => {
            await db.destroy();
            await rm(dir, { recursive: true, force: true });
        },
    };
}
