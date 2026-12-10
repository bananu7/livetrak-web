import { describe, expect, it } from 'vitest';
import {
    API_HOSTS, createLimiter, type FetchFn, getImage, getJson, IMAGE_HOSTS, isAllowedUrl, MAX_IMAGE_BYTES, sniffImage, UpstreamError,
} from './outbound.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const WEBP = new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ');

// A fetch that answers from a table of URL -> response, and records what it was asked.
function fakeFetch(routes: Record<string, () => Response>) {
    const calls: { url: string, init: RequestInit }[] = [];
    const fetch: FetchFn = async (url, init) => {
        calls.push({ url, init });
        const route = routes[url];
        if (!route)
            throw new Error(`unexpected request to ${url}`);
        return route();
    };
    return { fetch, calls };
}
const redirect = (location: string, status = 302) => () => new Response(null, { status, headers: { location } });
const image = (bytes: Uint8Array, type = 'image/jpeg') => () => new Response(bytes, { headers: { 'content-type': type } });

describe('isAllowedUrl', () => {
    it('takes https URLs on the listed hosts only', () => {
        expect(isAllowedUrl(new URL('https://musicbrainz.org/ws/2/recording'), API_HOSTS, false)).toBe(true);
        expect(isAllowedUrl(new URL('https://ia801902.us.archive.org/25/items/x.jpg'), IMAGE_HOSTS, true)).toBe(true);
        for (const bad of [
            'http://musicbrainz.org/ws/2/recording',
            'https://musicbrainz.org:8443/',
            'https://user:pw@musicbrainz.org/',
            'https://beta.musicbrainz.org/',
            'https://musicbrainz.org.evil.example/',
            'https://evilmusicbrainz.org/',
            'https://127.0.0.1/',
            'https://localhost/',
        ])
            expect(isAllowedUrl(new URL(bad), API_HOSTS, false), bad).toBe(false);
        expect(isAllowedUrl(new URL('https://notarchive.org/x.jpg'), IMAGE_HOSTS, true)).toBe(false);
        expect(isAllowedUrl(new URL('https://archive.org.evil.example/x.jpg'), IMAGE_HOSTS, true)).toBe(false);
    });
});

describe('sniffImage', () => {
    it('recognises JPEG, PNG and WebP by their first bytes', () => {
        expect(sniffImage(JPEG)).toBe('image/jpeg');
        expect(sniffImage(PNG)).toBe('image/png');
        expect(sniffImage(WEBP)).toBe('image/webp');
        expect(sniffImage(new TextEncoder().encode('<!doctype html><script>'))).toBeNull();
        expect(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
        expect(sniffImage(new Uint8Array(0))).toBeNull();
    });
});

describe('getJson', () => {
    const url = new URL('https://musicbrainz.org/ws/2/recording?query=x');

    it('sends our User-Agent and parses the answer', async () => {
        const f = fakeFetch({ [url.href]: () => Response.json({ ok: 1 }) });
        expect(await getJson({ fetch: f.fetch, userAgent: 'test/1 ( me )' }, url)).toEqual({ ok: 1 });
        expect(new Headers(f.calls[0]!.init.headers).get('user-agent')).toBe('test/1 ( me )');
        expect(f.calls[0]!.init.redirect).toBe('manual');
    });

    it('refuses hosts that are not on the list', async () => {
        const f = fakeFetch({});
        await expect(getJson({ fetch: f.fetch, userAgent: 'x' }, new URL('https://example.com/'))).rejects.toThrow(/not an allowed/);
        expect(f.calls).toEqual([]);
    });

    it('maps what can go wrong', async () => {
        const kind = async (route: () => Response | Promise<Response>, timeoutMs?: number) => {
            const fetch: FetchFn = async (_url, init) => {
                const res = route();
                if (res instanceof Promise)
                    return await Promise.race([res, new Promise<never>((_, reject) =>
                        init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))]);
                return res;
            };
            try {
                return await getJson({ fetch, userAgent: 'x', timeoutMs }, url);
            } catch (e) {
                if (e instanceof UpstreamError)
                    return e.kind;
                throw e;
            }
        };
        expect(await kind(() => new Response('nope', { status: 404 }))).toBeNull();
        expect(await kind(() => new Response('{"error":"busy"}', { status: 503 }))).toBe('busy');
        expect(await kind(() => new Response('', { status: 429 }))).toBe('busy');
        expect(await kind(() => new Response('', { status: 500 }))).toBe('bad-response');
        // a redirect is not followed for JSON
        expect(await kind(() => new Response(null, { status: 302, headers: { location: 'https://example.com/' } }))).toBe('bad-response');
        expect(await kind(() => new Response('<html>'))).toBe('bad-response');
        expect(await kind(() => { throw new TypeError('fetch failed'); })).toBe('unavailable');
        expect(await kind(() => new Promise<Response>(() => {}), 20)).toBe('timeout');
    });
});

describe('getImage', () => {
    const out = (fetch: FetchFn) => ({ fetch, userAgent: 'x' });

    it('follows the Cover Art Archive redirects to the file', async () => {
        const f = fakeFetch({
            'https://coverartarchive.org/release/abc/front-500': redirect('https://archive.org/download/mbid-abc/thumb500.jpg', 307),
            'https://archive.org/download/mbid-abc/thumb500.jpg': redirect('https://ia801902.us.archive.org/25/items/mbid-abc/thumb500.jpg'),
            'https://ia801902.us.archive.org/25/items/mbid-abc/thumb500.jpg': image(JPEG),
        });
        expect(await getImage(out(f.fetch), 'https://coverartarchive.org/release/abc/front-500')).toEqual({ bytes: JPEG, mime: 'image/jpeg' });
        expect(f.calls).toHaveLength(3);
    });

    it('goes by the bytes, not the content type', async () => {
        const f = fakeFetch({
            'https://archive.org/a.jpg': image(PNG, 'text/html'),
            'https://archive.org/b.jpg': image(new TextEncoder().encode('<html><script>alert(1)</script>'), 'image/jpeg'),
        });
        expect((await getImage(out(f.fetch), 'https://archive.org/a.jpg'))?.mime).toBe('image/png');
        expect(await getImage(out(f.fetch), 'https://archive.org/b.jpg')).toBeNull();
    });

    it('does not fetch from, or get redirected to, other hosts', async () => {
        const f = fakeFetch({
            'https://archive.org/redirects-out.jpg': redirect('https://internal.example/secret.jpg'),
            'https://archive.org/redirects-to-http.jpg': redirect('http://archive.org/plain.jpg'),
            'https://archive.org/redirects-to-ip.jpg': redirect('https://169.254.169.254/latest/meta-data'),
        });
        expect(await getImage(out(f.fetch), 'https://example.com/cover.jpg')).toBeNull();
        expect(await getImage(out(f.fetch), 'http://archive.org/cover.jpg')).toBeNull();
        expect(await getImage(out(f.fetch), 'not a url')).toBeNull();
        expect(f.calls).toEqual([]);
        expect(await getImage(out(f.fetch), 'https://archive.org/redirects-out.jpg')).toBeNull();
        expect(await getImage(out(f.fetch), 'https://archive.org/redirects-to-http.jpg')).toBeNull();
        expect(await getImage(out(f.fetch), 'https://archive.org/redirects-to-ip.jpg')).toBeNull();
        // only the three allowed first hops were requested
        expect(f.calls.map(c => c.url)).toEqual([
            'https://archive.org/redirects-out.jpg', 'https://archive.org/redirects-to-http.jpg', 'https://archive.org/redirects-to-ip.jpg',
        ]);
    });

    it('gives up on a redirect loop, a missing file and an oversized one', async () => {
        const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
        big.set(JPEG);
        const f = fakeFetch({
            'https://archive.org/loop.jpg': redirect('https://archive.org/loop.jpg'),
            'https://archive.org/missing.jpg': () => new Response('<!doctype html>', { status: 404 }),
            'https://archive.org/declared-big.jpg': () => new Response(JPEG, { headers: { 'content-length': String(MAX_IMAGE_BYTES + 1) } }),
            'https://archive.org/big.jpg': () => new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(big);
                    controller.close();
                },
            })),
        });
        expect(await getImage(out(f.fetch), 'https://archive.org/loop.jpg')).toBeNull();
        expect(f.calls).toHaveLength(6);
        expect(await getImage(out(f.fetch), 'https://archive.org/missing.jpg')).toBeNull();
        expect(await getImage(out(f.fetch), 'https://archive.org/declared-big.jpg')).toBeNull();
        expect(await getImage(out(f.fetch), 'https://archive.org/big.jpg')).toBeNull();
    });
});

describe('createLimiter', () => {
    it('runs tasks one at a time, in order, spaced out', async () => {
        const run = createLimiter(40);
        const starts: number[] = [];
        const results = await Promise.all([1, 2, 3].map(n => run(async () => {
            starts.push(Date.now());
            return n;
        })));
        expect(results).toEqual([1, 2, 3]);
        // timers may fire a millisecond or two early
        expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(35);
        expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(35);
    });

    it('carries on after a task fails', async () => {
        const run = createLimiter(0);
        await expect(run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        expect(await run(async () => 'ok')).toBe('ok');
    });

    it('refuses more than the queue holds', async () => {
        const run = createLimiter(30, 2);
        const first = run(async () => 1);
        const second = run(async () => 2);
        await expect(run(async () => 3)).rejects.toMatchObject({ kind: 'busy' });
        expect(await Promise.all([first, second])).toEqual([1, 2]);
        expect(await run(async () => 4)).toBe(4);
    });
});
