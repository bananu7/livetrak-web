import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './test/app.js';
import { type Command, parseCommand, runCommand, UsageError } from './users.js';

describe('parseCommand', () => {
    it('parses each command', () => {
        expect(parseCommand(['create', '--username', 'Ania_2', '--name', 'Ania', '--role', 'editor'])).toEqual({
            name: 'create', username: 'ania_2', displayName: 'Ania', role: 'editor', generatePassword: false,
        });
        expect(parseCommand(['create', '--username=a1', '--name=A', '--role=admin', '--generate-password']))
            .toMatchObject({ role: 'admin', generatePassword: true });
        expect(parseCommand(['list'])).toEqual({ name: 'list' });
        expect(parseCommand(['set-role', '--username', 'ania', '--role', 'listener']))
            .toEqual({ name: 'set-role', username: 'ania', role: 'listener' });
        for (const name of ['set-password', 'disable', 'enable'])
            expect(parseCommand([name, '--username', 'Ania'])).toEqual({ name, username: 'ania' });
    });

    it('rejects bad input', () => {
        for (const argv of [
            [],
            ['nope'],
            ['list', 'extra'],
            ['create', '--username', 'ania', '--name', 'A'],
            ['create', '--username', 'ania', '--name', 'A', '--role', 'superuser'],
            ['create', '--email', 'a@x.com', '--name', 'A', '--role', 'editor'],
            ['create', '--username', 'a', '--name', 'A', '--role', 'editor'],
            ['create', '--username', 'a.b@x', '--name', 'A', '--role', 'editor'],
            ['create', '--username', 'x'.repeat(31), '--name', 'A', '--role', 'editor'],
            ['disable'],
            ['list', '--bogus'],
        ])
            expect(() => parseCommand(argv), argv.join(' ')).toThrow(UsageError);
    });
});

describe('users commands', () => {
    let t: TestApp;
    let out: string[];
    let nextPassword: string;
    const run = async (argv: string[]) => {
        out = [];
        const cmd: Command = parseCommand(argv);
        await runCommand(t.auth, cmd, { readPassword: async () => nextPassword, print: line => out.push(line) });
        return out;
    };
    const signIn = (username: string, password: string) =>
        t.request('/api/auth/sign-in/username', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username, password }),
        });
    const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0];
    const me = (cookie: string) => t.request('/api/me', { headers: { cookie } });

    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('creates a user with a password from stdin', async () => {
        nextPassword = 'drummer password 1';
        expect(await run(['create', '--username', 'Drums', '--name', 'Drummer', '--role', 'editor']))
            .toEqual(['created drums (editor)']);
        // usernames are case-insensitive
        const res = await signIn('DRUMS', 'drummer password 1');
        expect(res.status).toBe(200);
        expect(await (await me(cookieOf(res))).json()).toMatchObject({
            username: 'drums', name: 'Drummer', email: 'drums@users.livetrak.invalid', role: 'editor',
        });
        expect((await signIn('drums', 'wrong password!!')).status).toBe(401);
    });

    it('creates a user with a generated password, printed once', async () => {
        const lines = await run(['create', '--username', 'bass', '--name', 'Bass', '--role', 'listener', '--generate-password']);
        expect(lines[0]).toBe('created bass (listener)');
        const password = lines[1].replace(/^password: /, '');
        expect(password.length).toBeGreaterThanOrEqual(12);
        expect((await signIn('bass', password)).status).toBe(200);
    });

    it('refuses short passwords and duplicate usernames', async () => {
        nextPassword = 'short';
        await expect(run(['create', '--username', 'xx', '--name', 'X', '--role', 'listener'])).rejects.toThrow(/at least 12/);
        nextPassword = 'long enough password';
        await expect(run(['create', '--username', 'Drums', '--name', 'D2', '--role', 'listener'])).rejects.toThrow(/exists/);
    });

    it('lists users', async () => {
        const lines = await run(['list']);
        expect(lines.map(l => l.split('\t').slice(0, 4))).toEqual([
            ['bass', 'Bass', 'listener', 'active'],
            ['drums', 'Drummer', 'editor', 'active'],
        ]);
    });

    it('changes roles, effective on the next request', async () => {
        nextPassword = 'drummer password 1';
        const cookie = cookieOf(await signIn('drums', 'drummer password 1'));
        await run(['set-role', '--username', 'drums', '--role', 'admin']);
        expect(await (await me(cookie)).json()).toMatchObject({ role: 'admin' });
        await expect(run(['set-role', '--username', 'nobody', '--role', 'admin'])).rejects.toThrow(/no user/);
    });

    it('sets a password and revokes existing sessions', async () => {
        const cookie = cookieOf(await signIn('drums', 'drummer password 1'));
        nextPassword = 'drummer password 2';
        expect(await run(['set-password', '--username', 'drums'])).toEqual([
            'password set for drums; existing sessions revoked',
        ]);
        expect((await me(cookie)).status).toBe(401);
        expect((await signIn('drums', 'drummer password 1')).status).toBe(401);
        expect((await signIn('drums', 'drummer password 2')).status).toBe(200);
    });

    it('disables a user: sessions revoked, sign-in refused; enable restores it', async () => {
        const cookie = cookieOf(await signIn('drums', 'drummer password 2'));
        expect((await me(cookie)).status).toBe(200);

        await run(['disable', '--username', 'drums']);
        expect((await me(cookie)).status).toBe(401);
        const refused = await signIn('drums', 'drummer password 2');
        expect(refused.status).toBe(403);
        expect(refused.headers.get('set-cookie')).toBeNull();
        expect((await run(['list'])).find(l => l.startsWith('drums\t'))).toMatch(/\tdisabled\t/);

        await run(['enable', '--username', 'drums']);
        expect((await signIn('drums', 'drummer password 2')).status).toBe(200);
    });

    it('requireRole refuses a banned user whose session somehow survived', async () => {
        const cookie = cookieOf(await signIn('drums', 'drummer password 2'));
        // ban without revoking sessions, as a ban with an expiry set elsewhere would
        const ctx = await t.auth.$context;
        const found = await ctx.internalAdapter.findUserByEmail('drums@users.livetrak.invalid');
        await ctx.internalAdapter.updateUser(found!.user.id, { banned: true });
        expect((await me(cookie)).status).toBe(403);
        await run(['enable', '--username', 'drums']);
        expect((await me(cookie)).status).toBe(200);
    });
});
