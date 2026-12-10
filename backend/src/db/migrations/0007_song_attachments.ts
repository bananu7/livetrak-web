import { type Kysely, sql } from 'kysely';

// Files attached to a song: sheet music, tabs, charts. The bytes live in
// SONG_FILES_DIR under `stored_name` (random, never derived from user input);
// `mime_type` comes from the server's own type whitelist (src/songFiles.ts),
// never from the uploading browser.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        create table song_attachments (
            id integer generated always as identity primary key,
            song_id integer not null references songs (id) on delete cascade,
            -- the name the file is downloaded as; path separators and control characters removed
            filename text not null,
            -- file name inside SONG_FILES_DIR
            stored_name text not null unique,
            mime_type text not null,
            size bigint not null check (size > 0),
            -- e.g. "Guitar tab"
            label text,
            -- e.g. "Bass"
            instrument text,
            uploaded_by text references users (id) on delete set null,
            created_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index song_attachments_song on song_attachments (song_id, created_at)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await sql`drop table song_attachments`.execute(db);
}
