import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiTimeoutError } from '../api';
import { GroupChangedError, nameGroup } from './nameGroup';

// What the "Name N takes" button does, against a stand-in server, including
// pressing it again after a failure.

const songD = { id: 12, title: 'Song D' };
const named = { song: songD, regionIds: [7, 8] };
const NAME = 'POST /api/region-groups/5/name';

type Answer = { status: number, body: unknown } | 'hang';

// Answers each request by "METHOD path", the answers of one key in turn;
// 'hang' never answers. `seen` lists the requests made, `bodies` what they sent.
function server(answers: Record<string, Answer[]>) {
    const seen: string[] = [];
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
        const key = `${init.method ?? 'GET'} ${path}`;
        seen.push(key);
        if (typeof init.body === 'string')
            bodies.push(JSON.parse(init.body));
        const answer = answers[key]?.shift();
        if (answer === undefined)
            throw new Error(`unexpected request ${key}`);
        if (answer === 'hang') {
            return new Promise<Response>((_, reject) => {
                init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
            });
        }
        return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
    }));
    return { seen, bodies };
}

describe('nameGroup', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('names the group in one request', async () => {
        const { seen, bodies } = server({ [NAME]: [{ status: 200, body: named }] });
        expect(await nameGroup(5, { title: 'Song D', regionIds: [7, 8] })).toEqual(named);
        expect(seen).toEqual([NAME]);
        expect(bodies).toEqual([{ title: 'Song D', regionIds: [7, 8] }]);
    });

    it('uses the song the server has when the page took its title for a new one', async () => {
        const { seen, bodies } = server({
            [NAME]: [{ status: 409, body: { error: 'a song with that title exists' } }, { status: 200, body: named }],
            'GET /api/songs': [{ status: 200, body: [{ id: 1, title: 'Song A' }, songD] }],
        });
        expect(await nameGroup(5, { title: 'song d', regionIds: [7] })).toEqual(named);
        expect(seen).toEqual([NAME, 'GET /api/songs', NAME]);
        expect(bodies).toEqual([{ title: 'song d', regionIds: [7] }, { songId: 12, regionIds: [7] }]);
    });

    it('reports the 409 as it is when no song has that title after all', async () => {
        const { seen } = server({
            [NAME]: [{ status: 409, body: { error: 'a song with that title exists' } }],
            'GET /api/songs': [{ status: 200, body: [] }],
        });
        await expect(nameGroup(5, { title: 'Song D' })).rejects.toThrow('a song with that title exists');
        expect(seen).toEqual([NAME, 'GET /api/songs']);
    });

    it('times out as an error the form shows, and the same click again finds the work done', async () => {
        server({ [NAME]: ['hang'] });
        const failure = nameGroup(5, { title: 'Song D' }).catch(e => e);
        await vi.advanceTimersByTimeAsync(15_000);
        const e = await failure;
        expect(e).toBeInstanceOf(ApiTimeoutError);
        expect(e.message).toBe("The server didn't answer in 15 s. Check the connection and try again.");

        // it got through: the song exists, and the group has no unnamed takes left
        const { seen } = server({
            [NAME]: [{ status: 409, body: { error: 'a song with that title exists' } }, { status: 404, body: { error: 'no such group' } }],
            'GET /api/songs': [{ status: 200, body: [songD] }],
        });
        await expect(nameGroup(5, { title: 'Song D' })).rejects.toBeInstanceOf(GroupChangedError);
        expect(seen).toEqual([NAME, 'GET /api/songs', NAME]);
    });

    it('a group that is gone, or takes no longer in it, is a changed group', async () => {
        server({ [NAME]: [{ status: 404, body: { error: 'no such group' } }] });
        await expect(nameGroup(5, { songId: 12 })).rejects.toThrow('These takes were named or changed meanwhile. The list was loaded again.');
        server({ [NAME]: [{ status: 400, body: { error: 'invalid request', details: ['regionIds: not in this group: 8'] } }] });
        await expect(nameGroup(5, { songId: 12, regionIds: [7, 8] })).rejects.toBeInstanceOf(GroupChangedError);
    });

    it('reports other failures as they are', async () => {
        server({ [NAME]: [{ status: 400, body: { error: 'invalid request', details: ['songId: no such song'] } }] });
        await expect(nameGroup(5, { songId: 99 })).rejects.toThrow('invalid request: songId: no such song');
        server({ [NAME]: [{ status: 403, body: { error: 'forbidden' } }] });
        await expect(nameGroup(5, { title: 'Song D' })).rejects.toThrow('forbidden');
    });
});
