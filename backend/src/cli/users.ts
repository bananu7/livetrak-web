// Manages accounts: `npm run users -- <command>` (see USAGE in src/users.ts).
// Needs DATABASE_URL, AUTH_SECRET and PUBLIC_URL, e.g. via kubectl exec in the backend pod.

import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createAuth } from '../auth.js';
import { loadAuthConfig } from '../config.js';
import { createDb } from '../db/connect.js';
import { parseCommand, runCommand, UsageError, USAGE } from '../users.js';

// Prompts on the terminal without echo (asking twice), or reads all of stdin
// when piped, e.g. `printf '%s' "$PW" | npm run users -- set-password ...`.
async function readPassword(): Promise<string> {
    if (!process.stdin.isTTY) {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin)
            chunks.push(chunk as Buffer);
        return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
    }
    const muted = new Writable({ write: (_chunk, _enc, done) => done() });
    const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
    const ask = (prompt: string) => new Promise<string>(resolve => {
        process.stderr.write(prompt);
        rl.question('', answer => {
            process.stderr.write('\n');
            resolve(answer);
        });
    });
    try {
        const first = await ask('Password: ');
        const second = await ask('Repeat: ');
        if (first !== second)
            throw new Error('passwords do not match');
        return first;
    } finally {
        rl.close();
    }
}

let cmd;
try {
    cmd = parseCommand(process.argv.slice(2));
} catch (e) {
    if (!(e instanceof UsageError))
        throw e;
    console.error(`${e.message}\n\n${USAGE}`);
    process.exit(2);
}

let config;
try {
    config = loadAuthConfig();
} catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
}
const db = createDb(config.databaseUrl);
try {
    const auth = createAuth(db, { secret: config.authSecret, baseURL: config.publicUrl });
    await runCommand(auth, cmd, { readPassword, print: line => console.log(line) });
} catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
} finally {
    await db.destroy();
}
