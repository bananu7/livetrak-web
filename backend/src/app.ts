import { Hono } from 'hono';
import { sql } from 'kysely';
import { type AppDeps, type AppEnv, type RouteModule, sessionMiddleware } from './http.js';
import { adminRoutes } from './routes/admin.js';
import { attachmentRoutes } from './routes/attachments.js';
import { editRoutes } from './routes/edit.js';
import { meRoutes } from './routes/me.js';
import { metadataRoutes } from './routes/metadata.js';
import { sessionRoutes } from './routes/sessions.js';
import { songRoutes } from './routes/songs.js';
import { suggestionRoutes } from './routes/suggestions.js';
import { uploadRoutes } from './routes/uploads.js';
import { slowRequestLog } from './slowLog.js';

// Route modules, one per area. Each registers its own paths under /api.
const routes: RouteModule[] = [
    meRoutes,
    sessionRoutes,
    songRoutes,
    metadataRoutes,
    attachmentRoutes,
    editRoutes,
    suggestionRoutes,
    uploadRoutes,
    adminRoutes,
];

export function createApp(deps: AppDeps) {
    const { db, auth } = deps;
    const app = new Hono<AppEnv>();

    // first, so the time includes the session lookup and everything after it
    app.use('*', slowRequestLog({ thresholdMs: deps.slowRequestMs }));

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

    app.use('/api/*', sessionMiddleware(auth));
    for (const register of routes)
        register(app, deps);

    return app;
}
