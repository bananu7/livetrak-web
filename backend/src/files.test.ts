import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contentType, isServableName, parseRange, serveFile } from './files.js';

describe('isServableName', () => {
    it.each([
        'TRACK01.m4a', 'TRACK09_10.m4a', 'TRACK1.wav', 'TRACK12.flac', 'TRACK02.mp3', 'TRACK03.ogg', 'TRACK04.aac',
        'TRACK01.peaks.dat', 'TRACK09_10.peaks-overview.dat', 'PRJDATA.ZDT',
    ])('allows %s', name => expect(isServableName(name)).toBe(true));

    it.each([
        '', 'tracks.json', 'TRACK01.m4a.bak', 'TRACK01.exe', '.TRACK01.m4a', 'TRACK01', 'TRACKxx.m4a',
        '../TRACK01.m4a', 'x/TRACK01.m4a', '/TRACK01.m4a', 'TRACK01.m4a/..', 'TRACK01.m4a\0', 'TRACK01.peaks.dat.m4a/x',
        'PRJDATA.ZDT ', 'TRACK01.m4a\n', 'TRACK1234.m4a',
    ])('rejects %j', name => expect(isServableName(name)).toBe(false));
});

describe('contentType', () => {
    it('maps audio extensions and falls back to octet-stream', () => {
        expect(contentType('TRACK01.m4a')).toBe('audio/mp4');
        expect(contentType('TRACK01.MP3')).toBe('audio/mpeg');
        expect(contentType('TRACK01.wav')).toBe('audio/wav');
        expect(contentType('TRACK01.peaks.dat')).toBe('application/octet-stream');
        expect(contentType('PRJDATA.ZDT')).toBe('application/octet-stream');
    });
});

describe('parseRange', () => {
    const size = 1000;

    it('parses the three single-range forms', () => {
        expect(parseRange('bytes=0-99', size)).toEqual({ start: 0, end: 99 });
        expect(parseRange('bytes=500-', size)).toEqual({ start: 500, end: 999 });
        expect(parseRange('bytes=-100', size)).toEqual({ start: 900, end: 999 });
    });

    it('clamps the end and an oversized suffix to the file', () => {
        expect(parseRange('bytes=900-5000', size)).toEqual({ start: 900, end: 999 });
        expect(parseRange('bytes=-5000', size)).toEqual({ start: 0, end: 999 });
        expect(parseRange('bytes=0-99999999999999999999999', size)).toEqual({ start: 0, end: 999 });
    });

    it('is lenient about unit case and whitespace', () => {
        expect(parseRange('Bytes = 1-2', size)).toEqual({ start: 1, end: 2 });
        expect(parseRange('bytes=1-2, ', size)).toEqual({ start: 1, end: 2 });
    });

    it('reports unsatisfiable ranges', () => {
        expect(parseRange('bytes=1000-', size)).toBe('unsatisfiable');
        expect(parseRange('bytes=1000-2000', size)).toBe('unsatisfiable');
        expect(parseRange('bytes=-0', size)).toBe('unsatisfiable');
        expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable');
        expect(parseRange('bytes=-5', 0)).toBe('unsatisfiable');
    });

    it('ignores headers it cannot parse', () => {
        for (const h of ['items=0-1', 'bytes', 'bytes=', 'bytes=-', 'bytes=a-b', 'bytes=5-1', 'bytes=0-1;2-3', 'bytes=1.5-2', 'bytes=0-1,x'])
            expect(parseRange(h, size), h).toBeNull();
        expect(parseRange('bytes=' + Array(51).fill('0-1').join(','), size)).toBeNull();
    });

    it('coalesces several ranges into one span, dropping unsatisfiable ones', () => {
        expect(parseRange('bytes=0-9,100-199', size)).toEqual({ start: 0, end: 199 });
        expect(parseRange('bytes=500-509,-10', size)).toEqual({ start: 500, end: 999 });
        expect(parseRange('bytes=2000-,10-19', size)).toEqual({ start: 10, end: 19 });
        expect(parseRange('bytes=2000-,3000-', size)).toBe('unsatisfiable');
    });
});

describe('serveFile with maxRangeBytes', () => {
    const SIZE = 1000;
    const data = Uint8Array.from({ length: SIZE }, (_, i) => i % 251);
    const CAP = 300;
    let dir: string;
    let path: string;

    beforeAll(async () => {
        dir = await mkdtemp(join(tmpdir(), 'livetrak-files-'));
        path = join(dir, 'TRACK01.m4a');
        await writeFile(path, data);
    });
    afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

    const get = (headers: Record<string, string> = {}, method = 'GET') =>
        serveFile(new Request('http://localhost/x', { method, headers }), path, 'TRACK01.m4a', { maxRangeBytes: CAP });
    const bytes = async (res: Response) => new Uint8Array(await res.arrayBuffer());

    it('answers an open-ended range with its first slice', async () => {
        const res = await get({ range: 'bytes=0-' });
        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe(`bytes 0-299/${SIZE}`);
        expect(res.headers.get('content-length')).toBe('300');
        expect(res.headers.get('accept-ranges')).toBe('bytes');
        expect(res.headers.get('content-type')).toBe('audio/mp4');
        expect(await bytes(res)).toEqual(data.subarray(0, 300));

        const mid = await get({ range: 'bytes=450-' });
        expect(mid.headers.get('content-range')).toBe(`bytes 450-749/${SIZE}`);
        expect(await bytes(mid)).toEqual(data.subarray(450, 750));
    });

    it('shortens a closed range that is longer than a slice', async () => {
        const res = await get({ range: 'bytes=100-899' });
        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe(`bytes 100-399/${SIZE}`);
        expect(res.headers.get('content-length')).toBe('300');
        expect(await bytes(res)).toEqual(data.subarray(100, 400));
    });

    it('leaves a range of at most one slice as it was asked for', async () => {
        const cases = [['bytes=0-1', 0, 1], ['bytes=100-399', 100, 399], ['bytes=700-999', 700, 999], ['bytes=-300', 700, 999], ['bytes=990-5000', 990, 999]] as const;
        for (const [range, start, end] of cases) {
            const res = await get({ range });
            expect(res.status, range).toBe(206);
            expect(res.headers.get('content-range'), range).toBe(`bytes ${start}-${end}/${SIZE}`);
            expect(res.headers.get('content-length'), range).toBe(String(end - start + 1));
            expect(await bytes(res), range).toEqual(data.subarray(start, end + 1));
        }
    });

    it('ends the last slice at the end of the file', async () => {
        const res = await get({ range: 'bytes=900-' });
        expect(res.headers.get('content-range')).toBe(`bytes 900-999/${SIZE}`);
        expect(res.headers.get('content-length')).toBe('100');
        expect(await bytes(res)).toEqual(data.subarray(900));
    });

    it('gives the whole file to a reader that follows Content-Range, slice by slice', async () => {
        const got = new Uint8Array(SIZE);
        let next = 0;
        let requests = 0;
        while (next < SIZE) {
            const res = await get({ range: `bytes=${next}-` });
            const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range')!)!;
            expect(Number(m[1])).toBe(next);
            expect(Number(m[3])).toBe(SIZE);
            const part = await bytes(res);
            expect(part.length).toBe(Number(m[2]) - Number(m[1]) + 1);
            expect(part.length).toBe(Number(res.headers.get('content-length')));
            got.set(part, next);
            next = Number(m[2]) + 1;
            requests++;
        }
        expect(requests).toBe(Math.ceil(SIZE / CAP));
        expect(got).toEqual(data);
    });

    it('shortens a long suffix range and a span of several ranges from their start', async () => {
        const suffix = await get({ range: 'bytes=-800' });
        expect(suffix.headers.get('content-range')).toBe(`bytes 200-499/${SIZE}`);
        expect(await bytes(suffix)).toEqual(data.subarray(200, 500));
        const several = await get({ range: 'bytes=10-19,600-699' });
        expect(several.headers.get('content-range')).toBe(`bytes 10-309/${SIZE}`);
        expect((await bytes(several)).length).toBe(300);
    });

    it('never shortens an answer that is not a 206', async () => {
        const whole = await get();
        expect(whole.status).toBe(200);
        expect(whole.headers.get('content-length')).toBe(String(SIZE));
        expect(whole.headers.get('content-range')).toBeNull();
        expect(await bytes(whole)).toEqual(data);

        // a Range that is ignored: unparsable, or under an If-Range that no longer holds
        const ignored: Record<string, string>[] = [{ range: 'bytes=abc' }, { range: 'bytes=0-', 'if-range': '"stale"' }];
        for (const headers of ignored) {
            const res = await get(headers);
            expect(res.status).toBe(200);
            expect(res.headers.get('content-length')).toBe(String(SIZE));
            expect((await bytes(res)).length).toBe(SIZE);
        }
    });

    it('slices under an If-Range that holds, and keeps the validators', async () => {
        const head = await get({}, 'HEAD');
        const etag = head.headers.get('etag')!;
        const lastModified = head.headers.get('last-modified')!;
        for (const ifRange of [etag, lastModified]) {
            const res = await get({ range: 'bytes=300-', 'if-range': ifRange });
            expect(res.status).toBe(206);
            expect(res.headers.get('content-range')).toBe(`bytes 300-599/${SIZE}`);
            expect(res.headers.get('etag')).toBe(etag);
            expect(res.headers.get('last-modified')).toBe(lastModified);
            await res.body?.cancel();
        }
        expect((await get({ range: 'bytes=0-', 'if-none-match': etag })).status).toBe(304);
    });

    it('416s as before', async () => {
        for (const range of [`bytes=${SIZE}-`, 'bytes=5000-6000', 'bytes=-0']) {
            const res = await get({ range });
            expect(res.status, range).toBe(416);
            expect(res.headers.get('content-range')).toBe(`bytes */${SIZE}`);
        }
    });

    it('answers HEAD with the headers GET would send', async () => {
        const res = await get({ range: 'bytes=0-' }, 'HEAD');
        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe(`bytes 0-299/${SIZE}`);
        expect(res.headers.get('content-length')).toBe('300');
        expect(await res.text()).toBe('');
        const whole = await get({}, 'HEAD');
        expect(whole.status).toBe(200);
        expect(whole.headers.get('content-length')).toBe(String(SIZE));
    });

    it('serves ranges whole without a limit, or with 0', async () => {
        const request = () => new Request('http://localhost/x', { headers: { range: 'bytes=0-' } });
        for (const options of [undefined, {}, { maxRangeBytes: 0 }]) {
            const res = await serveFile(request(), path, 'TRACK01.m4a', options);
            expect(res.status).toBe(206);
            expect(res.headers.get('content-range')).toBe(`bytes 0-999/${SIZE}`);
            expect(await bytes(res)).toEqual(data);
        }
    });
});
