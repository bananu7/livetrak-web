import { Hono } from 'hono';
import { type Kysely, sql } from 'kysely';
import type { Auth } from './auth.js';
import type { Database } from './db/schema.js';

export type AppDeps = {
    db: Kysely<Database>,
    auth: Auth,
};

// The HTTP app. Phase 2 sub-tasks add their routes here (sessions, streaming, upload, edits).
export function createApp({ db, auth }: AppDeps) {
    const app = new Hono();

    // liveness/readiness: the process is up and the database answers
    app.get('/healthz', async c => {
        try {
            await sql`select 1`.execute(db);
            return c.json({ ok: true });
        } catch {
            return c.json({ ok: false }, 503);
        }
    });

    app.on(['GET', 'POST'], '/api/auth/*', c => auth.handler(c.req.raw));

    return app;
}
