import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ApiError, ApiTimeoutError, abortUpload, declareUpload, finishUpload, getMixSource, listMixSources, listSessions, listUploads, patchRegion, request, saveTracks,
    searchMetadata,
} from './api';

type FetchArgs = [path: string, init: RequestInit];

// a server that never answers: the request ends only when its signal aborts it
function hangingFetch() {
    return vi.fn((...[, init]: FetchArgs) => new Promise<Response>((_, reject) => {
        const signal = init.signal!;
        if (signal.aborted)
            reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason));
    }));
}

function answerAfter(ms: number, body: unknown, status = 200) {
    return vi.fn((..._: FetchArgs) => new Promise<Response>(resolve => {
        setTimeout(() => resolve(new Response(JSON.stringify(body), { status })), ms);
    }));
}

// 'settled' or 'pending', without waiting for it
async function state(p: Promise<unknown>): Promise<string> {
    const pending = Symbol();
    return await Promise.race([p.then(() => 'settled', () => 'settled'), Promise.resolve(pending)]) === pending ? 'pending' : 'settled';
}

describe('request timeouts', () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('gives up on a write after 15 s with a message a person can read', async () => {
        vi.stubGlobal('fetch', hangingFetch());
        const saved = patchRegion(7, { songId: 3 });
        const failure = saved.catch(e => e);

        await vi.advanceTimersByTimeAsync(14_999);
        expect(await state(saved)).toBe('pending');
        await vi.advanceTimersByTimeAsync(1);

        const e = await failure;
        expect(e).toBeInstanceOf(ApiTimeoutError);
        expect(e).toBeInstanceOf(ApiError);
        expect(e.message).toBe("The server didn't answer in 15 s. Check the connection and try again.");
    });

    it('keeps the longer timeout where one is set', async () => {
        vi.stubGlobal('fetch', hangingFetch());
        const saved = saveTracks(1, { tracks: [] });
        const failure = saved.catch(e => e);

        await vi.advanceTimersByTimeAsync(29_999);
        expect(await state(saved)).toBe('pending');
        await vi.advanceTimersByTimeAsync(1);
        expect((await failure).message).toBe("The server didn't answer in 30 s. Check the connection and try again.");
    });

    // "Loading mixes…" must end: the picker shows the error with Retry
    it("gives up on the mix picker's reads after 30 s", async () => {
        vi.stubGlobal('fetch', hangingFetch());
        for (const start of [() => listMixSources(1), () => getMixSource(1, 501)]) {
            const read = start();
            const failure = read.catch(e => e);
            await vi.advanceTimersByTimeAsync(29_999);
            expect(await state(read)).toBe('pending');
            await vi.advanceTimersByTimeAsync(1);
            const e = await failure;
            expect(e).toBeInstanceOf(ApiTimeoutError);
            expect(e.message).toBe("The server didn't answer in 30 s. Check the connection and try again.");
        }
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn.mock.calls[0][0]).toContain('GET /api/sessions/1/mix-sources timed out after 30000 ms');
    });

    it('leaves reads and the upload calls without a timeout', async () => {
        const fetch = hangingFetch();
        vi.stubGlobal('fetch', fetch);
        const calls = [
            listSessions(),
            declareUpload({ folder: '260101_120000', files: [] }),
            finishUpload(4),
            abortUpload(4),
        ];
        await vi.advanceTimersByTimeAsync(3600_000);
        for (const call of calls)
            expect(await state(call)).toBe('pending');
        for (const [, init] of fetch.mock.calls)
            expect(init.signal!.aborted).toBe(false);
        expect(warn).not.toHaveBeenCalled();
    });

    it("still ends when the caller's own signal aborts, with the caller's reason", async () => {
        vi.stubGlobal('fetch', hangingFetch());
        const controller = new AbortController();
        const failure = request('/api/regions/7', { method: 'PATCH', body: '{}', signal: controller.signal }).catch(e => e);

        await vi.advanceTimersByTimeAsync(1_000);
        const reason = new Error('the page moved on');
        controller.abort(reason);
        expect(await failure).toBe(reason);
        expect(warn).not.toHaveBeenCalled();

        // and one that was aborted before it started
        expect(await request('/api/regions/7', { method: 'DELETE', signal: AbortSignal.abort(reason) }).catch(e => e)).toBe(reason);
    });

    it("times out a request that has the caller's signal too", async () => {
        vi.stubGlobal('fetch', hangingFetch());
        const failure = request('/api/regions/7', { method: 'DELETE', signal: new AbortController().signal }).catch(e => e);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await failure).toBeInstanceOf(ApiTimeoutError);
    });

    it('passes server errors through as they were', async () => {
        vi.stubGlobal('fetch', answerAfter(10, { error: 'invalid request', details: ['songId: no such song'] }, 400));
        const failure = patchRegion(7, { songId: 99 }).catch(e => e);
        await vi.advanceTimersByTimeAsync(10);
        const e = await failure;
        expect(e).not.toBeInstanceOf(ApiTimeoutError);
        expect(e.status).toBe(400);
        expect(e.message).toBe('invalid request: songId: no such song');
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('listUploads', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // The upload page calls array methods on the result: handing it the
    // backend's { uploads } object blanked the page once a folder was picked.
    it("unwraps the backend's { uploads } into the list", async () => {
        const batch = { id: 4, folder: '260101_120000', status: 'open', sessionId: null, files: [] };
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ uploads: [batch] }))));
        expect(await listUploads()).toEqual([batch]);
    });

    it('is an empty list when nothing is open', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ uploads: [] }))));
        expect(await listUploads()).toEqual([]);
    });
});

describe('slow request report', () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('is one console line for a write that timed out, with what the browser knows', async () => {
        vi.stubGlobal('fetch', hangingFetch());
        vi.stubGlobal('navigator', { onLine: true });
        vi.stubGlobal('document', { querySelectorAll: (selector: string) => ({ length: selector === 'audio' ? 14 : 0 }) });
        vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ nextHopProtocol: 'http/1.1' } as PerformanceNavigationTiming]);

        const failure = patchRegion(7, { songId: 3 }).catch(e => e);
        await vi.advanceTimersByTimeAsync(15_000);
        await failure;

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
            '[api] slow request: PATCH /api/regions/7 timed out after 15000 ms (response headers=none, online=true, protocol=http/1.1, audio elements=14)');
    });

    it('tells a body that never came from a request that was never answered', async () => {
        // the status and headers arrive, the body doesn't
        vi.stubGlobal('fetch', vi.fn((...[, init]: FetchArgs) => new Promise<Response>(resolve => {
            const body = new ReadableStream({
                start(c) { init.signal!.addEventListener('abort', () => c.error(init.signal!.reason)); },
            });
            setTimeout(() => resolve(new Response(body, { status: 200 })), 80);
        })));
        const failure = patchRegion(7, { songId: 3 }).catch(e => e);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await failure).toBeInstanceOf(ApiTimeoutError);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('PATCH /api/regions/7 timed out after 15000 ms (response headers=200 at 80 ms,');
    });

    it('reports a write that was answered, but slowly', async () => {
        vi.stubGlobal('fetch', answerAfter(2_500, { id: 7 }));
        const saved = patchRegion(7, { songId: 3 });
        await vi.advanceTimersByTimeAsync(2_500);
        expect(await saved).toEqual({ id: 7 });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('PATCH /api/regions/7 answered 200 after 2500 ms');
    });

    it('says nothing about a quick write or a slow read', async () => {
        vi.stubGlobal('fetch', answerAfter(1_900, { id: 7 }));
        const saved = patchRegion(7, { songId: 3 });
        await vi.advanceTimersByTimeAsync(1_900);
        await saved;

        vi.stubGlobal('fetch', answerAfter(5_000, []));
        const listed = listSessions();
        await vi.advanceTimersByTimeAsync(5_000);
        await listed;
        expect(warn).not.toHaveBeenCalled();
    });

    it('leaves the query string out', async () => {
        vi.stubGlobal('fetch', hangingFetch());
        const failure = searchMetadata('Paranoid', 'Black Sabbath').catch(e => e);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await failure).toBeInstanceOf(ApiTimeoutError);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('GET /api/metadata/search timed out after 30000 ms');
        expect(warn.mock.calls[0][0]).not.toContain('Paranoid');
    });
});
