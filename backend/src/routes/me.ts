// GET /api/me: who is signed in, for the player to decide what to show.

import { currentUser, requireRole, type RouteModule } from '../http.js';

export const meRoutes: RouteModule = app => {
    app.get('/api/me', requireRole('listener'), c => {
        const { id, name, email, username, role } = currentUser(c);
        return c.json({ id, name, email, username: username ?? null, role });
    });
};
