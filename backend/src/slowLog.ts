// One log line for a request that took long, so a "the page hangs" report can
// be checked against what the server saw: a slow request shows up here, one
// that never arrived (or waited in the browser) doesn't.
//
// The line has the method, the path, the status and the time. The path keeps
// its ids and drops the query string; nothing of the body, the cookies or the
// user is logged.

import type { MiddlewareHandler } from 'hono';

// SLOW_REQUEST_MS
export const DEFAULT_SLOW_REQUEST_MS = 500;

// Requests that are long by nature are logged only above this: they receive a
// file, do file system work on a whole session folder, or wait for MusicBrainz
// or a cover download.
export const LONG_BY_NATURE_MS = 30_000;

// Sending a file isn't in this list for its duration (what is timed here ends
// when the handler returns the response, before the body is streamed) but
// because opening a file on the volume can be slow without that being news.
const LONG_BY_NATURE: { methods?: string[], path: RegExp }[] = [
    // upload chunks (tus), and finishing or aborting an upload batch
    { path: /^\/api\/uploads\/tus(\/|$)/ },
    { methods: ['POST'], path: /^\/api\/uploads\/\d+\/finish$/ },
    { methods: ['DELETE'], path: /^\/api\/uploads\/\d+$/ },
    // a song attachment being uploaded (multipart), or sent
    { methods: ['POST'], path: /^\/api\/songs\/[^/]+\/attachments$/ },
    { path: /^\/api\/song-attachments\/[^/]+\/(file|inline)$/ },
    // audio and other session files, peaks
    { path: /^\/api\/sessions\/[^/]+\/files\// },
    { path: /^\/api\/sessions\/[^/]+\/tracks\/[^/]+\/peaks\// },
    // MusicBrainz and the cover sources: queued, and as slow as they are
    { path: /^\/api\/metadata\// },
    { path: /^\/api\/songs\/[^/]+\/cover$/ },
];

export function isLongByNature(method: string, path: string): boolean {
    return LONG_BY_NATURE.some(r => (!r.methods || r.methods.includes(method)) && r.path.test(path));
}

export type SlowLogOptions = {
    // log requests that took at least this long; 0 turns the log off
    thresholdMs?: number,
    log?: (line: string) => void,
    // milliseconds, monotonic
    now?: () => number,
};

export function slowRequestLog(options: SlowLogOptions = {}): MiddlewareHandler {
    const thresholdMs = options.thresholdMs ?? DEFAULT_SLOW_REQUEST_MS;
    const log = options.log ?? (line => console.log(line));
    const now = options.now ?? (() => performance.now());
    return async (c, next) => {
        if (thresholdMs <= 0)
            return next();
        const started = now();
        try {
            await next();
        } finally {
            const ms = now() - started;
            // c.req.path has no query string
            const { method, path } = c.req;
            if (ms >= (isLongByNature(method, path) ? Math.max(thresholdMs, LONG_BY_NATURE_MS) : thresholdMs))
                log(`slow request: ${method} ${path} ${c.res.status} ${Math.round(ms)} ms`);
        }
    };
}
