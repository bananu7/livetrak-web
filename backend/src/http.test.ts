import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentUser, hasRole, requireRole } from './http.js';
import { createTestApp, type TestApp } from './test/app.js';

describe('role checks', () => {
    let t: TestApp;
    beforeAll(async () => {
        t = await createTestApp();
        // routes registered after createApp still get the session middleware (it covers /api/*)
        t.app.get('/api/test/editor', requireRole('editor'), c => c.json({ email: currentUser(c).email }));
    });
    afterAll(async () => { await t.close(); });

    it('orders roles listener < editor < admin', () => {
        expect(hasRole({ role: 'admin' }, 'editor')).toBe(true);
        expect(hasRole({ role: 'editor' }, 'editor')).toBe(true);
        expect(hasRole({ role: 'listener' }, 'editor')).toBe(false);
        expect(hasRole({ role: 'unknown' }, 'listener')).toBe(false);
        expect(hasRole(null, 'listener')).toBe(false);
    });

    it('answers 401 without a session, 403 below the role, 200 otherwise', async () => {
        expect((await t.request('/api/test/editor')).status).toBe(401);
        expect((await t.request('/api/test/editor', { as: 'listener' })).status).toBe(403);
        const ok = await t.request('/api/test/editor', { as: 'editor' });
        expect(ok.status).toBe(200);
        expect(await ok.json()).toEqual({ email: 'editor@example.com' });
        expect((await t.request('/api/test/editor', { as: 'admin' })).status).toBe(200);
    });
});
