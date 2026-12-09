import { describe, expect, test } from 'vitest';
import { FilebrowserClient } from './filebrowser.js';

type Call = { url: string, method: string, auth: string | null, body?: unknown };

function fakeFetch(handler: (c: Call, n: number) => Response) {
    const calls: Call[] = [];
    const impl = async (input: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const call = { url: String(input), method: init?.method ?? 'GET', auth: headers['X-Auth'] ?? null, body: init?.body };
        calls.push(call);
        return handler(call, calls.length);
    };
    return { calls, impl: impl as typeof fetch };
}

describe('FilebrowserClient', () => {
    test('logs in once and lists a folder with the token', async () => {
        const f = fakeFetch(c => c.url.endsWith('api/login')
            ? new Response('tok1')
            : Response.json({ items: [{ name: 'TRACK01.m4a', isDir: false, size: 3, modified: '2026-12-06T10:00:00Z', extra: 1 }] }));
        const fb = new FilebrowserClient('http://fb:8090', 'u', 'p', f.impl);
        expect(await fb.list('261206_104345')).toEqual([{ name: 'TRACK01.m4a', isDir: false, size: 3, modified: '2026-12-06T10:00:00Z' }]);
        await fb.list('');
        expect(f.calls.map(c => [c.method, c.url, c.auth])).toEqual([
            ['POST', 'http://fb:8090/api/login', null],
            ['GET', 'http://fb:8090/api/resources/261206_104345/', 'tok1'],
            ['GET', 'http://fb:8090/api/resources/', 'tok1'],
        ]);
    });

    test('logs in again when the token expires', async () => {
        let logins = 0;
        const f = fakeFetch(c => {
            if (c.url.endsWith('api/login'))
                return new Response(`tok${++logins}`);
            return c.auth === 'tok1' ? new Response('', { status: 401 }) : Response.json({ items: [] });
        });
        const fb = new FilebrowserClient('http://fb/', 'u', 'p', f.impl);
        await fb.list('x');
        expect(f.calls.map(c => c.auth)).toEqual([null, 'tok1', null, 'tok2']);
    });

    test('upload never overrides; 409 means it already exists', async () => {
        const f = fakeFetch(c => c.url.endsWith('api/login') ? new Response('t')
            : new Response('', { status: c.url.includes('TRACK02') ? 409 : 200 }));
        const fb = new FilebrowserClient('http://fb/', 'u', 'p', f.impl);
        expect(await fb.upload('f/TRACK01.peaks.dat', new Uint8Array([1]))).toBe('created');
        expect(await fb.upload('f/TRACK02.peaks.dat', new Uint8Array([1]))).toBe('exists');
        expect(f.calls[1].url).toBe('http://fb/api/resources/f/TRACK01.peaks.dat');
        expect(f.calls[1].method).toBe('POST');
        expect(f.calls.some(c => c.url.includes('override'))).toBe(false);
    });

    test('upload failure throws', async () => {
        const f = fakeFetch(c => c.url.endsWith('api/login') ? new Response('t') : new Response('', { status: 403 }));
        const fb = new FilebrowserClient('http://fb/', 'u', 'p', f.impl);
        await expect(fb.upload('f/x.dat', new Uint8Array())).rejects.toThrow('403');
    });

    test('encodes path segments and puts auth in the raw URL', async () => {
        const f = fakeFetch(() => new Response('a b'));
        const fb = new FilebrowserClient('http://fb/', 'u', 'p', f.impl);
        expect(await fb.rawUrl('my folder/TRACK01.m4a')).toBe('http://fb/api/raw/my%20folder/TRACK01.m4a?auth=a%20b');
    });

    test('failed login throws', async () => {
        const f = fakeFetch(() => new Response('', { status: 403 }));
        const fb = new FilebrowserClient('http://fb/', 'u', 'p', f.impl);
        await expect(fb.list('')).rejects.toThrow('login failed: 403');
    });
});
