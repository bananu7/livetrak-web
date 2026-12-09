import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../test/app.js';

describe('GET /api/me', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('answers 401 without a session', async () => {
        expect((await t.request('/api/me')).status).toBe(401);
    });

    it('returns the signed-in user', async () => {
        for (const role of ['listener', 'editor', 'admin'] as const) {
            const res = await t.request('/api/me', { as: role });
            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body).toEqual({ id: expect.any(String), name: role, email: `${role}@example.com`, username: null, role });
        }
    });
});
