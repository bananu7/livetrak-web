import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '../../backend/src/api/types';
import { ApiTimeoutError } from '../api';
import { labelRegion } from './labelRegion';

// What the Label / New song button in the song bar does, against a stand-in
// server, including pressing it again after a failure.

const paranoid = { id: 3, title: 'Paranoid' } as Song;
const region = { id: 7, songId: 3, songTitle: 'Paranoid' };

type Answer = { status: number, body: unknown } | 'hang';

// Answers each request by "METHOD path"; 'hang' never answers. `seen` lists the requests made.
function server(answers: Record<string, Answer>) {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
        const key = `${init.method ?? 'GET'} ${path}`;
        seen.push(key);
        const answer = answers[key];
        if (answer === undefined)
            throw new Error(`unexpected request ${key}`);
        if (answer === 'hang') {
            return new Promise<Response>((_, reject) => {
                init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
            });
        }
        return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
    }));
    return seen;
}

describe('labelRegion', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('labels with a song the page knows in one request, whatever the case', async () => {
        const seen = server({ 'PATCH /api/regions/7': { status: 200, body: region } });
        const created = vi.fn();
        expect(await labelRegion({ regionId: 7, title: ' paranoid ', songs: [paranoid], onSongCreated: created })).toEqual(region);
        expect(seen).toEqual(['PATCH /api/regions/7']);
        expect(created).not.toHaveBeenCalled();
    });

    it('takes the label off for an empty title', async () => {
        const seen = server({ 'PATCH /api/regions/7': { status: 200, body: { id: 7, songId: null } } });
        await labelRegion({ regionId: 7, title: '  ', songs: [paranoid], onSongCreated: () => {} });
        expect(seen).toEqual(['PATCH /api/regions/7']);
        expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ songId: null });
    });

    it('does not make the song again when the song was made and labelling then timed out', async () => {
        const songs: Song[] = [];
        const onSongCreated = (song: Song) => { songs.push(song); };

        let seen = server({
            'POST /api/songs': { status: 201, body: paranoid },
            'PATCH /api/regions/7': 'hang',
        });
        const failure = labelRegion({ regionId: 7, title: 'Paranoid', songs, onSongCreated }).catch(e => e);
        await vi.advanceTimersByTimeAsync(15_000);
        const e = await failure;
        expect(e).toBeInstanceOf(ApiTimeoutError);
        expect(e.message).toBe("The server didn't answer in 15 s. Check the connection and try again.");
        expect(seen).toEqual(['POST /api/songs', 'PATCH /api/regions/7']);
        // the page was told about the song before the second request
        expect(songs).toEqual([paranoid]);

        // the same button again: only the label is saved
        seen = server({ 'PATCH /api/regions/7': { status: 200, body: region } });
        expect(await labelRegion({ regionId: 7, title: 'Paranoid', songs, onSongCreated })).toEqual(region);
        expect(seen).toEqual(['PATCH /api/regions/7']);
        expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({ songId: 3 });
    });

    it('uses the song the server already has when making it timed out here but got through', async () => {
        const songs: Song[] = [];
        const onSongCreated = (song: Song) => { songs.push(song); };

        server({ 'POST /api/songs': 'hang' });
        const failure = labelRegion({ regionId: 7, title: 'Paranoid', songs, onSongCreated }).catch(e => e);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await failure).toBeInstanceOf(ApiTimeoutError);
        expect(songs).toEqual([]);

        const seen = server({
            'POST /api/songs': { status: 409, body: { error: 'a song with that title exists' } },
            'GET /api/songs': { status: 200, body: [{ id: 1, title: 'Iron Man' }, paranoid] },
            'PATCH /api/regions/7': { status: 200, body: region },
        });
        expect(await labelRegion({ regionId: 7, title: 'Paranoid', songs, onSongCreated })).toEqual(region);
        expect(seen).toEqual(['POST /api/songs', 'GET /api/songs', 'PATCH /api/regions/7']);
        expect(songs).toEqual([paranoid]);
    });

    it('reports other failures to make the song as they are', async () => {
        const seen = server({
            'POST /api/songs': { status: 400, body: { error: 'invalid request', details: ['title: too long'] } },
        });
        await expect(labelRegion({ regionId: 7, title: 'Paranoid', songs: [], onSongCreated: () => {} }))
            .rejects.toThrow('invalid request: title: too long');
        expect(seen).toEqual(['POST /api/songs']);
    });
});
