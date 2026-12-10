import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MetadataSearch, Song, SongDetail, SongWithCoverSource } from '../api/types.js';
import type { Role } from '../db/schema.js';
import { createTestApp, type TestApp } from '../test/app.js';

const fixture = readFileSync(new URL('../metadata/fixtures/musicbrainz-recordings.json', import.meta.url), 'utf8');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const RECORDING = '32c7dd3a-eecf-4a5c-8d84-b66a1b71707c';
const RELEASE = 'b3f77052-8b22-4e50-84fe-c5e803fdc407';

// Stands in for the other sites: `routes` maps a URL prefix to its answer.
type Upstream = (url: URL) => Response;
let routes: Record<string, Upstream> = {};
let calls: { url: URL, userAgent: string | null }[] = [];
const upstream = async (href: string, init: RequestInit) => {
    const url = new URL(href);
    calls.push({ url, userAgent: new Headers(init.headers).get('user-agent') });
    const prefix = Object.keys(routes).find(p => href.startsWith(p));
    if (!prefix)
        throw new Error(`unexpected request to ${href}`);
    return routes[prefix]!(url);
};
const image = (bytes: Uint8Array) => () => new Response(bytes, { headers: { 'content-type': 'image/jpeg' } });
const notThere = () => new Response('<!doctype html>', { status: 404 });

describe('song metadata', () => {
    let t: TestApp;
    const send = (method: string, path: string, body?: unknown, as: Role = 'editor') =>
        t.request(path, {
            method, as,
            ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        });
    const json = async <T>(res: Response, status: number): Promise<T> => {
        const text = await res.text();
        expect(res.status, text).toBe(status);
        return JSON.parse(text) as T;
    };
    const newSong = async (title: string, extra: object = {}) =>
        json<Song>(await send('POST', '/api/songs', { title, ...extra }), 201);
    const coverFiles = async () => (await readdir(t.deps.coversDir).catch(() => [])).sort();

    beforeAll(async () => { t = await createTestApp({ metadataFetch: upstream }); });
    afterAll(async () => { await t.close(); });
    beforeEach(() => {
        routes = {};
        calls = [];
    });

    describe('fields on a song', () => {
        it('are empty on a new song and set by PATCH', async () => {
            const song = await newSong('Paranoid');
            expect(song).toMatchObject({
                artist: null, release: null, year: null, mbRecordingId: null, mbReleaseId: null,
                coverUrl: null, spotifyUrl: null, youtubeUrl: null, originalBpm: null,
            });

            const picked = await json<Song>(await send('PATCH', `/api/songs/${song.id}`, {
                artist: ' Black Sabbath ', release: 'Axe Attack', year: 1980,
                mbRecordingId: RECORDING.toUpperCase(), mbReleaseId: RELEASE,
                spotifyUrl: 'https://open.spotify.com/intl-pl/track/1jzDzZWeSDBg5fhNc3tczV?si=abc',
                youtubeUrl: 'https://youtu.be/0qanF-91aJo?t=3',
            }), 200);
            expect(picked).toMatchObject({
                title: 'Paranoid', artist: 'Black Sabbath', release: 'Axe Attack', year: 1980,
                mbRecordingId: RECORDING, mbReleaseId: RELEASE,
                spotifyUrl: 'https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV',
                youtubeUrl: 'https://www.youtube.com/watch?v=0qanF-91aJo',
            });

            // listeners see them in the list and on the song page
            const list = await json<Song[]>(await t.request('/api/songs', { as: 'listener' }), 200);
            expect(list.find(s => s.id === song.id)).toEqual(picked);
            const detail = await json<SongDetail>(await t.request(`/api/songs/${song.id}`, { as: 'listener' }), 200);
            expect(detail).toMatchObject({ artist: 'Black Sabbath', year: 1980, mbReleaseId: RELEASE, coverUrl: null });

            // fields left out stay; null and '' clear
            const cleared = await json<Song>(await send('PATCH', `/api/songs/${song.id}`, { year: null, spotifyUrl: '', release: null }), 200);
            expect(cleared).toMatchObject({ artist: 'Black Sabbath', release: null, year: null, spotifyUrl: null, mbRecordingId: RECORDING });
        });

        it('can be given when the song is created', async () => {
            const song = await newSong('War Pigs', { artist: 'Black Sabbath', year: 1970 });
            expect(song).toMatchObject({ artist: 'Black Sabbath', year: 1970, regionCount: 0 });
        });

        it('are checked', async () => {
            const song = await newSong('Checked');
            const res = await send('PATCH', `/api/songs/${song.id}`, {
                year: 20260, mbRecordingId: 'nope', mbReleaseId: 5, artist: 7,
                spotifyUrl: 'https://evil.example/track/1jzDzZWeSDBg5fhNc3tczV',
                youtubeUrl: 'javascript:alert(1)',
                coverUrl: '/etc/passwd', coverFile: 'x.jpg',
            });
            const body = await json<{ details: string[] }>(res, 400);
            expect(body.details.map(d => d.split(':')[0]).sort()).toEqual([
                'artist', 'coverFile', 'coverUrl', 'mbRecordingId', 'mbReleaseId', 'spotifyUrl', 'year', 'youtubeUrl',
            ]);
            expect(await json<Song>(await send('PATCH', `/api/songs/${song.id}`, {}), 200)).toMatchObject({ artist: null, year: null });
        });

        it('need an editor', async () => {
            const song = await newSong('Roles');
            expect((await send('PATCH', `/api/songs/${song.id}`, { artist: 'x' }, 'listener')).status).toBe(403);
        });
    });

    describe('GET /api/metadata/search', () => {
        it('needs an editor', async () => {
            expect((await t.request('/api/metadata/search?title=x')).status).toBe(401);
            expect((await t.request('/api/metadata/search?title=x', { as: 'listener' })).status).toBe(403);
            expect(calls).toEqual([]);
        });

        it('lists MusicBrainz candidates', async () => {
            routes['https://musicbrainz.org/ws/2/recording'] = () => new Response(fixture, { headers: { 'content-type': 'application/json' } });
            const res = await t.request('/api/metadata/search?title=%20Paranoid%20&artist=Black%20Sabbath', { as: 'editor' });
            const body = await json<MetadataSearch>(res, 200);
            expect(body.candidates.length).toBeGreaterThan(3);
            expect(body.candidates[0]).toEqual({
                recordingId: RECORDING, title: 'Paranoid', artist: 'Black Sabbath',
                releaseId: RELEASE, release: 'Axe Attack', year: 1980, score: 100,
            });
            expect(calls).toHaveLength(1);
            expect(calls[0]!.url.searchParams.get('query')).toBe('recording:"Paranoid" AND artist:"Black Sabbath"');
            expect(calls[0]!.userAgent).toBe('livetrak-web/1.0 ( https://example.com/contact )');
        });

        it('wants a title', async () => {
            expect((await t.request('/api/metadata/search?artist=x', { as: 'editor' })).status).toBe(400);
            expect((await t.request(`/api/metadata/search?title=${'x'.repeat(201)}`, { as: 'editor' })).status).toBe(400);
            expect(calls).toEqual([]);
        });

        it('says so when MusicBrainz is busy, broken or slow', async () => {
            routes['https://musicbrainz.org/'] = () => Response.json({ error: 'The MusicBrainz web server is currently busy. Please try again later.' }, { status: 503 });
            expect((await t.request('/api/metadata/search?title=x', { as: 'editor' })).status).toBe(503);
            routes['https://musicbrainz.org/'] = () => new Response('<html>oops</html>');
            const res = await t.request('/api/metadata/search?title=x', { as: 'editor' });
            expect(await json<{ error: string }>(res, 502)).toEqual({ error: "musicbrainz.org sent something that isn't JSON" });
            routes['https://musicbrainz.org/'] = () => { throw new TypeError('fetch failed'); };
            expect((await t.request('/api/metadata/search?title=x', { as: 'editor' })).status).toBe(502);
        });
    });

    describe('covers', () => {
        const caa = `https://coverartarchive.org/release/${RELEASE}/front-500`;

        it('downloads the release cover from the Cover Art Archive, caches and serves it', async () => {
            const song = await newSong('Covered', { artist: 'Black Sabbath', mbReleaseId: RELEASE });
            routes[caa] = () => new Response(null, { status: 307, headers: { location: 'https://archive.org/download/mbid-x/front_thumb500.jpg' } });
            routes['https://archive.org/download/'] = () => new Response(null, { status: 302, headers: { location: 'https://ia801902.us.archive.org/25/items/mbid-x/front_thumb500.jpg' } });
            routes['https://ia801902.us.archive.org/'] = image(JPEG);

            const withCover = await json<SongWithCoverSource>(await send('POST', `/api/songs/${song.id}/cover`), 200);
            expect(withCover.coverSource).toBe('coverartarchive');
            expect(withCover.coverUrl).toMatch(new RegExp(`^/api/songs/${song.id}/cover\\?v=[0-9a-f]{32}$`));
            expect(calls.map(c => c.url.hostname)).toEqual(['coverartarchive.org', 'archive.org', 'ia801902.us.archive.org']);
            expect(await coverFiles()).toHaveLength(1);

            // listeners load it from us
            calls = [];
            const res = await t.request(withCover.coverUrl!, { as: 'listener' });
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toBe('image/jpeg');
            expect(res.headers.get('x-content-type-options')).toBe('nosniff');
            expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
            expect(res.headers.get('content-length')).toBe(String(JPEG.length));
            expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
            expect(calls).toEqual([]);
            const again = await t.request(withCover.coverUrl!, { as: 'listener', headers: { 'if-none-match': res.headers.get('etag')! } });
            expect(again.status).toBe(304);
            expect((await t.request(withCover.coverUrl!)).status).toBe(401);

            // a new cover replaces the file and changes the URL
            routes['https://ia801902.us.archive.org/'] = image(PNG);
            const replaced = await json<SongWithCoverSource>(await send('POST', `/api/songs/${song.id}/cover`), 200);
            expect(replaced.coverUrl).not.toBe(withCover.coverUrl);
            expect(await coverFiles()).toHaveLength(1);
            expect((await t.request(replaced.coverUrl!, { as: 'listener' })).headers.get('content-type')).toBe('image/png');

            // and it goes with the cover, or the song
            expect((await send('DELETE', `/api/songs/${song.id}/cover`, undefined, 'listener')).status).toBe(403);
            expect((await send('DELETE', `/api/songs/${song.id}/cover`)).status).toBe(204);
            expect(await coverFiles()).toEqual([]);
            expect((await t.request(replaced.coverUrl!, { as: 'listener' })).status).toBe(404);
            expect((await json<Song>(await send('PATCH', `/api/songs/${song.id}`, {}), 200)).coverUrl).toBeNull();

            await json(await send('POST', `/api/songs/${song.id}/cover`), 200);
            expect(await coverFiles()).toHaveLength(1);
            expect((await send('DELETE', `/api/songs/${song.id}`)).status).toBe(204);
            expect(await coverFiles()).toEqual([]);
        });

        it('falls back to Deezer, then iTunes, by artist and title', async () => {
            const song = await newSong('Fallback', { artist: 'Black "Sabbath"', mbReleaseId: RELEASE });
            routes[caa] = notThere;
            routes['https://api.deezer.com/search'] = () => Response.json({
                data: [{ id: 1, title: 'Fallback', album: {
                    id: 2, title: 'Album',
                    cover_big: 'https://cdn-images.dzcdn.net/images/cover/abc/500x500-000000-80-0-0.jpg',
                    cover_xl: 'https://cdn-images.dzcdn.net/images/cover/abc/1000x1000-000000-80-0-0.jpg',
                } }],
                total: 1,
            });
            routes['https://cdn-images.dzcdn.net/images/cover/abc/500x500'] = image(JPEG);
            expect((await json<SongWithCoverSource>(await send('POST', `/api/songs/${song.id}/cover`), 200)).coverSource).toBe('deezer');
            const deezer = calls.find(c => c.url.hostname === 'api.deezer.com')!;
            expect(deezer.url.searchParams.get('q')).toBe('artist:"Black Sabbath" track:"Fallback"');

            // Deezer knows nothing, or is down: iTunes
            for (const deezerAnswer of [() => Response.json({ data: [], total: 0 }), () => new Response('', { status: 500 })]) {
                routes['https://api.deezer.com/search'] = deezerAnswer;
                routes['https://itunes.apple.com/search'] = () => Response.json({
                    resultCount: 1,
                    results: [{ artistName: 'Black Sabbath', trackName: 'Fallback', artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/be/x.jpg/100x100bb.jpg' }],
                });
                routes['https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/be/x.jpg/600x600bb.jpg'] = image(PNG);
                expect((await json<SongWithCoverSource>(await send('POST', `/api/songs/${song.id}/cover`), 200)).coverSource).toBe('itunes');
            }
            expect(await coverFiles()).toHaveLength(1);
        });

        it('keeps the old cover when nothing is found or a source fails', async () => {
            const song = await newSong('Kept', { artist: 'Someone', mbReleaseId: RELEASE });
            routes[caa] = image(JPEG);
            const before = await json<SongWithCoverSource>(await send('POST', `/api/songs/${song.id}/cover`), 200);

            routes[caa] = notThere;
            routes['https://api.deezer.com/search'] = () => Response.json({ data: [] });
            routes['https://itunes.apple.com/search'] = () => Response.json({ resultCount: 0, results: [] });
            expect(await json(await send('POST', `/api/songs/${song.id}/cover`), 404)).toEqual({ error: 'no cover found' });

            // an image URL on a host we don't fetch from is not followed
            routes['https://api.deezer.com/search'] = () => Response.json({ data: [{ album: { cover_big: 'https://evil.example/cover.jpg' } }] });
            expect((await send('POST', `/api/songs/${song.id}/cover`)).status).toBe(404);
            expect(calls.some(c => c.url.hostname === 'evil.example')).toBe(false);

            // not an image
            routes[caa] = () => new Response('<html><script>alert(1)</script></html>', { headers: { 'content-type': 'image/jpeg' } });
            expect((await send('POST', `/api/songs/${song.id}/cover`)).status).toBe(404);

            // every source down
            routes[caa] = () => new Response('', { status: 500 });
            routes['https://api.deezer.com/search'] = () => new Response('', { status: 503 });
            routes['https://itunes.apple.com/search'] = () => new Response('', { status: 500 });
            expect((await send('POST', `/api/songs/${song.id}/cover`)).status).toBe(502);

            expect((await json<Song>(await send('PATCH', `/api/songs/${song.id}`, {}), 200)).coverUrl).toBe(before.coverUrl);
            expect((await t.request(before.coverUrl!, { as: 'listener' })).status).toBe(200);
        });

        it('does not search by title alone', async () => {
            const noArtist = await newSong('Title only');
            expect((await send('POST', `/api/songs/${noArtist.id}/cover`)).status).toBe(409);
            const releaseOnly = await newSong('Release only', { mbReleaseId: RELEASE });
            routes[caa] = notThere;
            expect((await send('POST', `/api/songs/${releaseOnly.id}/cover`)).status).toBe(404);
            expect(calls.map(c => c.url.hostname)).toEqual(['coverartarchive.org']);
        });

        it('needs an editor and a song', async () => {
            const song = await newSong('Guarded', { artist: 'x' });
            expect((await send('POST', `/api/songs/${song.id}/cover`, undefined, 'listener')).status).toBe(403);
            expect((await send('POST', '/api/songs/999999/cover')).status).toBe(404);
            expect((await send('POST', '/api/songs/abc/cover')).status).toBe(400);
            expect((await t.request('/api/songs/999999/cover', { as: 'listener' })).status).toBe(404);
            expect((await t.request(`/api/songs/${song.id}/cover`, { as: 'listener' })).status).toBe(404);
            expect(calls).toEqual([]);
        });

        it('serves nothing for a cover name that is not ours', async () => {
            const song = await newSong('Tampered');
            await t.db.updateTable('songs').set({ coverFile: '../../etc/passwd', coverMime: 'image/jpeg' }).where('id', '=', song.id).execute();
            expect((await t.request(`/api/songs/${song.id}/cover`, { as: 'listener' })).status).toBe(404);
            expect((await json<Song>(await send('PATCH', `/api/songs/${song.id}`, {}), 200)).coverUrl).toBeNull();
        });
    });
});

describe('song metadata without METADATA_CONTACT', () => {
    let t: TestApp;
    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('answers 503 to lookups, and still stores fields typed by hand', async () => {
        const res = await t.request('/api/metadata/search?title=Paranoid', { as: 'editor' });
        expect(res.status).toBe(503);
        expect((await res.json() as { error: string }).error).toMatch(/not configured/);

        const created = await t.request('/api/songs', {
            method: 'POST', as: 'editor', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'By hand', artist: 'Someone', year: 1999 }),
        });
        expect(created.status).toBe(201);
        const song = await created.json() as Song;
        expect(song).toMatchObject({ artist: 'Someone', year: 1999 });
        expect((await t.request(`/api/songs/${song.id}/cover`, { method: 'POST', as: 'editor' })).status).toBe(503);
    });
});
