import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { type Auth, createAuth, SIGN_IN_LIMIT } from './auth.js';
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
        app = createApp({ db, auth, sessionRoot: '/nonexistent/BAIT', uploadDir: '/nonexistent/uploads', coversDir: '/nonexistent/covers', metadata: null });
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

describe('auth hardening', () => {
    let db: Kysely<Database>;
    let auth: Auth;
    let app: ReturnType<typeof createApp>;
    const PASSWORD = 'correct horse battery';

    beforeAll(async () => {
        db = await createTestDb();
        auth = createAuth(db, { secret: 'x'.repeat(32), baseURL: BASE });
        app = createApp({ db, auth, sessionRoot: '/nonexistent/BAIT', uploadDir: '/nonexistent/uploads', coversDir: '/nonexistent/covers', metadata: null });
        await auth.api.createUser({ body: { email: 'a@example.com', password: PASSWORD, name: 'A' } });
    });
    afterAll(async () => { await db.destroy(); });

    // Each test uses its own client IP: the rate limiter's memory store is shared
    // by every auth instance in the process.
    const signIn = (password: string, headers: Record<string, string>) =>
        app.request(`${BASE}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: BASE, ...headers },
            body: JSON.stringify({ email: 'a@example.com', password }),
        });

    it('rate limits sign-in per client IP (from X-Forwarded-For)', async () => {
        const attacker = { 'x-forwarded-for': '203.0.113.7' };
        for (let i = 0; i < SIGN_IN_LIMIT.max; i++)
            expect((await signIn('wrong password!!', attacker)).status).toBe(401);
        const limited = await signIn('wrong password!!', attacker);
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get('x-retry-after'))).toBeGreaterThan(0);
        // even the right password is refused until the window passes
        expect((await signIn(PASSWORD, attacker)).status).toBe(429);
        // other clients are unaffected
        expect((await signIn(PASSWORD, { 'x-forwarded-for': '198.51.100.20' })).status).toBe(200);
    });

    it('rate limits username sign-in the same way', async () => {
        const headers = { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.8' };
        const attempt = () => app.request(`${BASE}/api/auth/sign-in/username`, {
            method: 'POST', headers, body: JSON.stringify({ username: 'nobody', password: 'wrong password!!' }),
        });
        for (let i = 0; i < SIGN_IN_LIMIT.max; i++)
            expect((await attempt()).status).toBe(401);
        expect((await attempt()).status).toBe(429);
    });

    it('refuses cross-origin sign-in', async () => {
        const ip = { 'x-forwarded-for': '198.51.100.30' };
        const fetchFromEvil = await signIn(PASSWORD, { ...ip, origin: 'https://evil.example' });
        expect(fetchFromEvil.status).toBe(403);
        expect(fetchFromEvil.headers.get('set-cookie')).toBeNull();

        // a cross-site form post (top-level navigation) is refused too
        const formFromEvil = await signIn(PASSWORD, {
            ...ip, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate',
        });
        expect(formFromEvil.status).toBe(403);

        expect((await signIn(PASSWORD, ip)).status).toBe(200);
    });

    it('refuses cross-origin POSTs that carry the session cookie', async () => {
        const ok = await signIn(PASSWORD, { 'x-forwarded-for': '198.51.100.40' });
        const cookie = ok.headers.get('set-cookie')!.split(';')[0];
        const res = await app.request(`${BASE}/api/auth/sign-out`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie },
            body: '{}',
        });
        expect(res.status).toBe(403);
        const session = await app.request(`${BASE}/api/auth/get-session`, { headers: { cookie } });
        expect(await session.json()).toMatchObject({ user: { email: 'a@example.com' } });
    });

    it('sets a secure, HttpOnly, SameSite=Lax, 30-day cookie on https', async () => {
        const httpsBase = 'https://livetrak.example';
        const httpsAuth = createAuth(db, { secret: 'x'.repeat(32), baseURL: httpsBase });
        const res = await httpsAuth.handler(new Request(`${httpsBase}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: httpsBase, 'x-forwarded-for': '198.51.100.50' },
            body: JSON.stringify({ email: 'a@example.com', password: PASSWORD }),
        }));
        expect(res.status).toBe(200);
        const cookie = res.headers.get('set-cookie')!;
        expect(cookie).toMatch(/^__Secure-better-auth\.session_token=/);
        expect(cookie).toMatch(/; Secure/i);
        expect(cookie).toMatch(/; HttpOnly/i);
        expect(cookie).toMatch(/; SameSite=Lax/i);
        expect(cookie).toMatch(new RegExp(`Max-Age=${30 * 24 * 60 * 60}`));
    });
});
