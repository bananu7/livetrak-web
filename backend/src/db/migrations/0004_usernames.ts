import { type Kysely, sql } from 'kysely';

// Sign-in by username (Better Auth's username plugin). Stored lowercased by the
// plugin; nullable because Better Auth itself doesn't require it, but the users
// script always sets one. Every user also keeps an email: Better Auth needs it,
// and for accounts made by username it is an internal placeholder.

export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`alter table users add column username text unique`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await sql`alter table users drop column username`.execute(db);
}
