import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { type Auth, createAuth } from './auth.js';
import type { Database } from './db/schema.js';
import { createTestDb } from './test/db.js';

// Checks Better Auth works against our hand-written auth tables (through the
// CamelCasePlugin), end to end over HTTP.

const BASE = 'http://localhost:8080';

describe('auth on the migrated schema', () => {
    let db: Kysely<Database>;
    let auth: Auth;
    let app: ReturnType<typeof createApp>;

    beforeAll(async () => {
        db = await createTestDb();
        auth = createAuth(db, { secret: 'x'.repeat(32), baseURL: BASE });
        app = createApp({ db, auth, sessionRoot: '/nonexistent/BAIT', uploadDir: '/nonexistent/uploads' });
    });
    afterAll(async () => { await db.destroy(); });

    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        app.request(`${BASE}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: BASE, ...headers },
            body: JSON.stringify(body),
        });

    it('reports health', async () => {
        const res = await app.request(`${BASE}/healthz`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
    });

    it('creates users server-side with roles, signs in, and refuses public sign-up', async () => {
        const created = await auth.api.createUser({
            body: { email: 'bartek@example.com', password: 'correct horse battery', name: 'Bartek', role: 'admin' },
        });
        expect(created.user.role).toBe('admin');
        await auth.api.createUser({
            body: { email: 'listener@example.com', password: 'correct horse battery', name: 'L' },
        });
        const roles = await db.selectFrom('users').select(['email', 'role']).orderBy('email').execute();
        expect(roles).toEqual([
            { email: 'bartek@example.com', role: 'admin' },
            { email: 'listener@example.com', role: 'listener' },
        ]);

        const bad = await post('/api/auth/sign-in/email', { email: 'bartek@example.com', password: 'wrong password!!' });
        expect(bad.status).toBe(401);

        const ok = await post('/api/auth/sign-in/email', { email: 'bartek@example.com', password: 'correct horse battery' });
        expect(ok.status).toBe(200);
        const cookie = ok.headers.get('set-cookie');
        expect(cookie).toMatch(/better-auth\.session_token=/);
        expect(cookie).toMatch(/HttpOnly/i);

        const sessionCookie = cookie!.split(';')[0];
        const me = await app.request(`${BASE}/api/auth/get-session`, { headers: { cookie: sessionCookie } });
        expect(me.status).toBe(200);
        expect(await me.json()).toMatchObject({ user: { email: 'bartek@example.com', role: 'admin' } });

        const stored = await db.selectFrom('authSessions').innerJoin('users', 'users.id', 'authSessions.userId')
            .select(['users.email', 'authSessions.expiresAt']).execute();
        expect(stored).toHaveLength(1);
        expect(stored[0].expiresAt.getTime()).toBeGreaterThan(Date.now());

        const signUp = await post('/api/auth/sign-up/email', { email: 'x@example.com', password: 'correct horse battery', name: 'X' });
        expect(signUp.status).toBeGreaterThanOrEqual(400);
        expect(await db.selectFrom('users').select('id').where('email', '=', 'x@example.com').executeTakeFirst()).toBeUndefined();
    });

    it('rejects roles outside admin/editor/listener', async () => {
        await expect(auth.api.createUser({
            body: { email: 'q@example.com', password: 'correct horse battery', name: 'Q', role: 'superuser' as 'admin' },
        })).rejects.toThrow();
    });
});
