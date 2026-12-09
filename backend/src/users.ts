// Account management for the users script (src/cli/users.ts). Kept apart from
// argv/stdin/stdout so the tests can drive it against PGlite.
//
// Passwords and sessions go through Better Auth's server-side context (its
// hasher and internal adapter) rather than SQL. The admin plugin's
// auth.api.banUser & co. need a signed-in admin, which a script doesn't have.

import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { type Auth, USERNAME_EMAIL_DOMAIN, USERNAME_LENGTH } from './auth.js';
import { ROLES, type Role } from './db/schema.js';

export const USAGE = `usage: npm run users -- <command>

  create --username <username> --name <name> --role <admin|editor|listener> [--generate-password]
                                     password from stdin unless --generate-password;
                                     username: 2-30 letters, digits or _, stored lowercase
  list
  set-role --username <username> --role <admin|editor|listener>
  set-password --username <username> password from stdin; signs the user out everywhere
  disable --username <username>      blocks sign-in and signs the user out everywhere
  enable --username <username>`;

export type Command =
    | { name: 'create', username: string, displayName: string, role: Role, generatePassword: boolean }
    | { name: 'list' }
    | { name: 'set-role', username: string, role: Role }
    | { name: 'set-password', username: string }
    | { name: 'disable', username: string }
    | { name: 'enable', username: string };

export class UsageError extends Error {}

// Parses the arguments after the script name. Throws UsageError on anything off.
export function parseCommand(argv: string[]): Command {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                username: { type: 'string' },
                name: { type: 'string' },
                role: { type: 'string' },
                'generate-password': { type: 'boolean', default: false },
            },
        });
    } catch (e) {
        throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    const { values, positionals } = parsed;
    if (positionals.length !== 1)
        throw new UsageError('expected exactly one command');

    const need = (key: 'username' | 'name' | 'role'): string => {
        const value = values[key];
        if (!value)
            throw new UsageError(`--${key} is required`);
        return value;
    };
    const user = (): string => {
        const value = need('username').toLowerCase();
        const { min, max } = USERNAME_LENGTH;
        if (value.length < min || value.length > max || !/^[a-z0-9_]+$/.test(value))
            throw new UsageError(`--username must be ${min}-${max} letters, digits or _`);
        return value;
    };
    const role = (): Role => {
        const value = need('role');
        if (!(ROLES as readonly string[]).includes(value))
            throw new UsageError(`--role must be one of ${ROLES.join(', ')}`);
        return value as Role;
    };

    const name = positionals[0];
    switch (name) {
        case 'create':
            return {
                name, username: user(), displayName: need('name'), role: role(),
                generatePassword: values['generate-password'] ?? false,
            };
        case 'list':
            return { name };
        case 'set-role':
            return { name, username: user(), role: role() };
        case 'set-password':
        case 'disable':
        case 'enable':
            return { name, username: user() };
        default:
            throw new UsageError(`unknown command: ${name}`);
    }
}

export type CommandIO = {
    // the new password, for create (without --generate-password) and set-password
    readPassword: () => Promise<string>,
    print: (line: string) => void,
};

// 18 random bytes = 24 base64url characters, well above the 12-character minimum
export function generatePassword(): string {
    return randomBytes(18).toString('base64url');
}

export async function runCommand(auth: Auth, cmd: Command, io: CommandIO): Promise<void> {
    const ctx = await auth.$context;
    const adapter = ctx.internalAdapter;

    const checkPassword = (password: string) => {
        const { minPasswordLength, maxPasswordLength } = ctx.password.config;
        if (password.length < minPasswordLength)
            throw new Error(`password must be at least ${minPasswordLength} characters`);
        if (password.length > maxPasswordLength)
            throw new Error(`password must be at most ${maxPasswordLength} characters`);
    };

    const findUser = async (username: string) => {
        const found = await ctx.adapter.findOne<{ id: string, username: string }>({
            model: 'user',
            where: [{ field: 'username', value: username }],
        });
        if (!found)
            throw new Error(`no user ${username}`);
        return found;
    };

    switch (cmd.name) {
        case 'create': {
            const password = cmd.generatePassword ? generatePassword() : await io.readPassword();
            checkPassword(password);
            // No headers: Better Auth treats a header-less server call as trusted.
            if (await ctx.adapter.findOne({ model: 'user', where: [{ field: 'username', value: cmd.username }] }))
                throw new Error(`user ${cmd.username} exists`);
            await auth.api.createUser({
                body: {
                    email: `${cmd.username}@${USERNAME_EMAIL_DOMAIN}`, name: cmd.displayName, password, role: cmd.role,
                    data: { username: cmd.username },
                },
            });
            io.print(`created ${cmd.username} (${cmd.role})`);
            if (cmd.generatePassword)
                io.print(`password: ${password}`);
            return;
        }
        case 'list': {
            const users = await adapter.listUsers(undefined, undefined, { field: 'username', direction: 'asc' });
            for (const u of users) {
                const { username, role, banned } = u as typeof u & { username: string | null, role: string, banned: boolean | null };
                io.print([username ?? u.email, u.name, role, banned ? 'disabled' : 'active', u.id].join('\t'));
            }
            return;
        }
        case 'set-role': {
            const user = await findUser(cmd.username);
            await adapter.updateUser(user.id, { role: cmd.role });
            io.print(`${user.username} is now ${cmd.role}`);
            return;
        }
        case 'set-password': {
            const user = await findUser(cmd.username);
            const password = await io.readPassword();
            checkPassword(password);
            const hash = await ctx.password.hash(password);
            if (await adapter.findCredentialAccount(user.id))
                await adapter.updatePassword(user.id, hash);
            else
                await adapter.linkAccount({ providerId: 'credential', accountId: user.id, userId: user.id, password: hash });
            // a reset usually means the old password leaked
            await adapter.deleteUserSessions(user.id);
            io.print(`password set for ${user.username}; existing sessions revoked`);
            return;
        }
        case 'disable': {
            const user = await findUser(cmd.username);
            // the admin plugin refuses new sessions for banned users
            await adapter.updateUser(user.id, { banned: true, banReason: 'disabled by admin', banExpires: null });
            await adapter.deleteUserSessions(user.id);
            io.print(`disabled ${user.username}; existing sessions revoked`);
            return;
        }
        case 'enable': {
            const user = await findUser(cmd.username);
            await adapter.updateUser(user.id, { banned: false, banReason: null, banExpires: null });
            io.print(`enabled ${user.username}`);
            return;
        }
    }
}
