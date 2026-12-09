import { type Kysely, sql } from 'kysely';

// Upload batches: one per session folder being uploaded through the web UI.
// The files are staged in UPLOAD_DIR/<upload id>/<folder>/ and moved into the
// session root when the batch is finished. These rows record what was declared
// and how far each file got, so an upload can be resumed from a new page load.

export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        create table uploads (
            id integer generated always as identity primary key,
            -- the session folder this becomes, e.g. 261206_104345
            folder text not null,
            created_by text not null references users (id) on delete cascade,
            status text not null default 'open'
                check (status in ('open', 'finished', 'aborted')),
            -- set once finished
            session_id integer references sessions (id) on delete set null,
            created_at timestamptz not null default now(),
            -- bumped by every write, so stale batches can be cleaned up
            updated_at timestamptz not null default now(),
            finished_at timestamptz
        )`.execute(db);
    // two people uploading the same rehearsal at once would race for the folder
    await sql`create unique index uploads_open_folder on uploads (folder) where status = 'open'`.execute(db);
    await sql`create index uploads_created_by on uploads (created_by, status)`.execute(db);

    await sql`
        create table upload_files (
            id integer generated always as identity primary key,
            upload_id integer not null references uploads (id) on delete cascade,
            -- file name inside the session folder, e.g. TRACK09_10.m4a
            name text not null,
            -- declared size in bytes; the tus upload must match it exactly
            size bigint not null check (size > 0),
            -- bytes on disk after the last write (the staged file itself is the source of truth)
            received bigint not null default 0,
            updated_at timestamptz not null default now(),
            unique (upload_id, name)
        )`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await sql`drop table upload_files`.execute(db);
    await sql`drop table uploads`.execute(db);
}
