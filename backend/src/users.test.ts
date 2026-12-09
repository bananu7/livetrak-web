import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './test/app.js';
import { type Command, parseCommand, runCommand, UsageError } from './users.js';

describe('parseCommand', () => {
    it('parses each command', () => {
        expect(parseCommand(['create', '--email', 'a@x.com', '--name', 'A', '--role', 'editor'])).toEqual({
            name: 'create', email: 'a@x.com', userName: 'A', role: 'editor', generatePassword: false,
        });
        expect(parseCommand(['create', '--email=a@x.com', '--name=A', '--role=admin', '--generate-password']))
            .toMatchObject({ role: 'admin', generatePassword: true });
        expect(parseCommand(['list'])).toEqual({ name: 'list' });
        expect(parseCommand(['set-role', '--email', 'a@x.com', '--role', 'listener']))
            .toEqual({ name: 'set-role', email: 'a@x.com', role: 'listener' });
        for (const name of ['set-password', 'disable', 'enable'])
            expect(parseCommand([name, '--email', 'a@x.com'])).toEqual({ name, email: 'a@x.com' });
    });

    it('rejects bad input', () => {
        for (const argv of [
            [],
            ['nope'],
            ['list', 'extra'],
            ['create', '--email', 'a@x.com', '--name', 'A'],
            ['create', '--email', 'a@x.com', '--name', 'A', '--role', 'superuser'],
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
    const signIn = (email: string, password: string) =>
        t.request('/api/auth/sign-in/email', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email, password }),
        });
    const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0];
    const me = (cookie: string) => t.request('/api/me', { headers: { cookie } });

    beforeAll(async () => { t = await createTestApp(); });
    afterAll(async () => { await t.close(); });

    it('creates a user with a password from stdin', async () => {
        nextPassword = 'drummer password 1';
        expect(await run(['create', '--email', 'Drums@Example.com', '--name', 'Drums', '--role', 'editor']))
            .toEqual(['created drums@example.com (editor)']);
        const res = await signIn('drums@example.com', 'drummer password 1');
        expect(res.status).toBe(200);
        expect(await (await me(cookieOf(res))).json()).toMatchObject({ email: 'drums@example.com', role: 'editor' });
    });

    it('creates a user with a generated password, printed once', async () => {
        const lines = await run(['create', '--email', 'bass@example.com', '--name', 'Bass', '--role', 'listener', '--generate-password']);
        expect(lines[0]).toBe('created bass@example.com (listener)');
        const password = lines[1].replace(/^password: /, '');
        expect(password.length).toBeGreaterThanOrEqual(12);
        expect((await signIn('bass@example.com', password)).status).toBe(200);
    });

    it('refuses short passwords and duplicate emails', async () => {
        nextPassword = 'short';
        await expect(run(['create', '--email', 'x@example.com', '--name', 'X', '--role', 'listener'])).rejects.toThrow(/at least 12/);
        nextPassword = 'long enough password';
        await expect(run(['create', '--email', 'drums@example.com', '--name', 'D2', '--role', 'listener'])).rejects.toThrow();
    });

    it('lists users', async () => {
        const lines = await run(['list']);
        expect(lines.map(l => l.split('\t').slice(0, 4))).toEqual([
            ['bass@example.com', 'Bass', 'listener', 'active'],
            ['drums@example.com', 'Drums', 'editor', 'active'],
        ]);
    });

    it('changes roles, effective on the next request', async () => {
        nextPassword = 'drummer password 1';
        const cookie = cookieOf(await signIn('drums@example.com', 'drummer password 1'));
        await run(['set-role', '--email', 'drums@example.com', '--role', 'admin']);
        expect(await (await me(cookie)).json()).toMatchObject({ role: 'admin' });
        await expect(run(['set-role', '--email', 'nobody@example.com', '--role', 'admin'])).rejects.toThrow(/no user/);
    });

    it('sets a password and revokes existing sessions', async () => {
        const cookie = cookieOf(await signIn('drums@example.com', 'drummer password 1'));
        nextPassword = 'drummer password 2';
        expect(await run(['set-password', '--email', 'drums@example.com'])).toEqual([
            'password set for drums@example.com; existing sessions revoked',
        ]);
        expect((await me(cookie)).status).toBe(401);
        expect((await signIn('drums@example.com', 'drummer password 1')).status).toBe(401);
        expect((await signIn('drums@example.com', 'drummer password 2')).status).toBe(200);
    });

    it('disables a user: sessions revoked, sign-in refused; enable restores it', async () => {
        const cookie = cookieOf(await signIn('drums@example.com', 'drummer password 2'));
        expect((await me(cookie)).status).toBe(200);

        await run(['disable', '--email', 'drums@example.com']);
        expect((await me(cookie)).status).toBe(401);
        const refused = await signIn('drums@example.com', 'drummer password 2');
        expect(refused.status).toBe(403);
        expect(refused.headers.get('set-cookie')).toBeNull();
        expect((await run(['list'])).find(l => l.startsWith('drums@'))).toMatch(/\tdisabled\t/);

        await run(['enable', '--email', 'drums@example.com']);
        expect((await signIn('drums@example.com', 'drummer password 2')).status).toBe(200);
    });

    it('requireRole refuses a banned user whose session somehow survived', async () => {
        const cookie = cookieOf(await signIn('drums@example.com', 'drummer password 2'));
        // ban without revoking sessions, as a ban with an expiry set elsewhere would
        const ctx = await t.auth.$context;
        const found = await ctx.internalAdapter.findUserByEmail('drums@example.com');
        await ctx.internalAdapter.updateUser(found!.user.id, { banned: true });
        expect((await me(cookie)).status).toBe(403);
        await run(['enable', '--email', 'drums@example.com']);
        expect((await me(cookie)).status).toBe(200);
    });
});
