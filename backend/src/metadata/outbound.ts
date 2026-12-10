// The only place the backend calls other sites: MusicBrainz, the Cover Art
// Archive, Deezer and iTunes, for song metadata and covers.
//
// Rules, all enforced here:
// - https only, to a fixed list of hosts. URLs are built from our constants
//   plus encoded query values; an image URL that comes out of an API response
//   (and every redirect on the way to it) is checked against the image hosts.
// - every request has a timeout and a size cap, and carries our User-Agent.
// - failures become an UpstreamError the routes turn into 502/503/504.

export type UpstreamFailure = 'timeout' | 'unavailable' | 'bad-response' | 'busy';

export class UpstreamError extends Error {
    constructor(readonly kind: UpstreamFailure, message: string) {
        super(message);
    }
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

// hosts we call for JSON
export const API_HOSTS = ['musicbrainz.org', 'coverartarchive.org', 'api.deezer.com', 'itunes.apple.com'] as const;
// hosts an image may come from, subdomains included: the Cover Art Archive
// redirects to archive.org and on to iaNNNNNN.us.archive.org; Deezer and
// iTunes serve artwork from their CDNs
export const IMAGE_HOSTS = ['coverartarchive.org', 'archive.org', 'dzcdn.net', 'mzstatic.com'] as const;

export const TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export function isAllowedUrl(url: URL, hosts: readonly string[], subdomains: boolean): boolean {
    if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '')
        return false;
    const host = url.hostname.toLowerCase();
    return hosts.some(h => host === h || (subdomains && host.endsWith(`.${h}`)));
}

function parseUrl(value: string, base?: URL): URL | null {
    try {
        return new URL(value, base);
    } catch {
        return null;
    }
}

async function send(fetchFn: FetchFn, url: URL, userAgent: string, accept: string, signal: AbortSignal): Promise<Response> {
    try {
        return await fetchFn(url.href, {
            headers: { 'user-agent': userAgent, accept },
            redirect: 'manual',
            signal,
        });
    } catch (e) {
        if (signal.aborted)
            throw new UpstreamError('timeout', `${url.hostname} did not answer in time`);
        throw new UpstreamError('unavailable', `${url.hostname} could not be reached: ${e instanceof Error ? e.message : e}`);
    }
}

// The body, or null if it is longer than `max` bytes.
async function readCapped(res: Response, max: number, signal: AbortSignal, host: string): Promise<Uint8Array | null> {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
        await res.body?.cancel().catch(() => {});
        return null;
    }
    if (!res.body)
        return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > max) {
                await reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
    } catch (e) {
        if (signal.aborted)
            throw new UpstreamError('timeout', `${host} did not answer in time`);
        throw new UpstreamError('unavailable', `${host} broke off: ${e instanceof Error ? e.message : e}`);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
        out.set(c, at);
        at += c.byteLength;
    }
    return out;
}

export type Outbound = { fetch: FetchFn, userAgent: string, timeoutMs?: number };

// GET a JSON document from one of the API hosts. `null` for a 404.
export async function getJson(out: Outbound, url: URL): Promise<unknown | null> {
    if (!isAllowedUrl(url, API_HOSTS, false))
        throw new Error(`not an allowed API host: ${url.hostname}`);
    const signal = AbortSignal.timeout(out.timeoutMs ?? TIMEOUT_MS);
    const res = await send(out.fetch, url, out.userAgent, 'application/json', signal);
    if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        return null;
    }
    if (res.status === 429 || res.status === 503) {
        await res.body?.cancel().catch(() => {});
        throw new UpstreamError('busy', `${url.hostname} is busy (${res.status}), try again in a moment`);
    }
    if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        throw new UpstreamError('bad-response', `${url.hostname} answered ${res.status}`);
    }
    const body = await readCapped(res, MAX_JSON_BYTES, signal, url.hostname);
    if (body === null)
        throw new UpstreamError('bad-response', `${url.hostname} sent too much`);
    try {
        return JSON.parse(new TextDecoder().decode(body));
    } catch {
        throw new UpstreamError('bad-response', `${url.hostname} sent something that isn't JSON`);
    }
}

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type Image = { bytes: Uint8Array, mime: ImageMime };

// The type by the file's first bytes; what the server claims is ignored.
export function sniffImage(b: Uint8Array): ImageMime | null {
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
        return 'image/jpeg';
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
        && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a)
        return 'image/png';
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
        && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
        return 'image/webp';
    return null;
}

// GET an image, following redirects by hand so every hop is checked against
// the image hosts. `null` if there is none (404), or the URL (or a redirect)
// points somewhere we don't fetch from, or what comes back isn't a JPEG, PNG
// or WebP of at most 5 MB.
export async function getImage(out: Outbound, start: string): Promise<Image | null> {
    const signal = AbortSignal.timeout(out.timeoutMs ?? TIMEOUT_MS);
    let url = parseUrl(start);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!url || !isAllowedUrl(url, IMAGE_HOSTS, true))
            return null;
        const res = await send(out.fetch, url, out.userAgent, 'image/jpeg, image/png, image/webp', signal);
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            await res.body?.cancel().catch(() => {});
            if (!location)
                return null;
            url = parseUrl(location, url);
            continue;
        }
        if (res.status === 404) {
            await res.body?.cancel().catch(() => {});
            return null;
        }
        if (res.status === 429 || res.status === 503) {
            await res.body?.cancel().catch(() => {});
            throw new UpstreamError('busy', `${url.hostname} is busy (${res.status}), try again in a moment`);
        }
        if (res.status !== 200) {
            await res.body?.cancel().catch(() => {});
            throw new UpstreamError('bad-response', `${url.hostname} answered ${res.status}`);
        }
        const bytes = await readCapped(res, MAX_IMAGE_BYTES, signal, url.hostname);
        if (bytes === null)
            return null;
        const mime = sniffImage(bytes);
        return mime ? { bytes, mime } : null;
    }
    return null;
}

// At most one call per `minIntervalMs`, in order; at most `maxWaiting` queued
// behind the one in flight (more are refused as busy, so a burst of searches
// can't build a minute-long queue).
export function createLimiter(minIntervalMs: number, maxWaiting = 5) {
    let chain: Promise<unknown> = Promise.resolve();
    let lastStart = 0;
    let waiting = 0;
    return function run<T>(task: () => Promise<T>): Promise<T> {
        if (waiting >= maxWaiting)
            return Promise.reject(new UpstreamError('busy', 'too many searches at once, try again in a moment'));
        waiting++;
        const result = chain.then(async () => {
            const wait = lastStart + minIntervalMs - Date.now();
            if (wait > 0)
                await new Promise(resolve => setTimeout(resolve, wait));
            lastStart = Date.now();
            waiting--;
            return task();
        });
        chain = result.catch(() => {});
        return result;
    };
}
