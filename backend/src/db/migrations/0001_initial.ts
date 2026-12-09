import { type Kysely, sql } from 'kysely';

// Initial schema. Written as SQL because the Python analysis worker reads and
// writes the same tables: this file (plus src/db/jobs.ts for the queue
// protocol) is the contract between the two pods.
//
// Conventions: snake_case columns (the app's Kysely CamelCasePlugin maps them
// to camelCase), integer identity ids for our tables, text ids for the auth
// tables (Better Auth generates those), timestamptz everywhere.

export async function up(db: Kysely<unknown>): Promise<void> {
    // Needs superuser (or the DB owner on PG 13+ if the extension is trusted).
    // In the cluster it is created when the database is provisioned, so this is
    // a no-op there; in tests it runs against PGlite.
    await sql`create extension if not exists vector`.execute(db);

    // --- Auth: Better Auth core tables + admin plugin fields ----------------
    // Table names are set in src/auth.ts (user -> users, session -> auth_sessions, ...).

    await sql`
        create table users (
            id text primary key,
            name text not null,
            email text not null unique,
            email_verified boolean not null default false,
            image text,
            role text not null default 'listener'
                constraint users_role_check check (role in ('admin', 'editor', 'listener')),
            banned boolean default false,
            ban_reason text,
            ban_expires timestamptz,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);

    await sql`
        create table auth_sessions (
            id text primary key,
            user_id text not null references users (id) on delete cascade,
            token text not null unique,
            expires_at timestamptz not null,
            ip_address text,
            user_agent text,
            impersonated_by text,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index auth_sessions_user_id on auth_sessions (user_id)`.execute(db);

    await sql`
        create table auth_accounts (
            id text primary key,
            user_id text not null references users (id) on delete cascade,
            account_id text not null,
            provider_id text not null,
            access_token text,
            refresh_token text,
            id_token text,
            access_token_expires_at timestamptz,
            refresh_token_expires_at timestamptz,
            scope text,
            password text,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index auth_accounts_user_id on auth_accounts (user_id)`.execute(db);

    await sql`
        create table auth_verifications (
            id text primary key,
            identifier text not null,
            value text not null,
            expires_at timestamptz not null,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index auth_verifications_identifier on auth_verifications (identifier)`.execute(db);

    // --- Rehearsal sessions ---------------------------------------------------
    // One row per recorder project folder. Folders are immutable after upload;
    // everything editable about them lives here.

    await sql`
        create table sessions (
            id integer generated always as identity primary key,
            -- path relative to the session root (BAIT/ on the volume), e.g. 261206_104345
            folder text not null unique,
            -- from the folder name (recorder clock, Europe/Warsaw); null if it doesn't parse
            recorded_at timestamptz,
            title text,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index sessions_recorded_at on sessions (recorded_at desc)`.execute(db);

    // Replaces tracks.json: which files are mixer channels, in what order, and who is on them.
    await sql`
        create table tracks (
            id integer generated always as identity primary key,
            session_id integer not null references sessions (id) on delete cascade,
            -- file name inside the session folder, e.g. TRACK09_10.m4a
            file text not null,
            -- first recorder channel (9 for TRACK09_10); null if the file name doesn't say
            channel integer,
            -- 2 for the recorder's stereo files (TRACK09_10, TRACK11_12)
            channel_count integer not null default 1 check (channel_count in (1, 2)),
            -- who or what is on the track, e.g. "Bartek gtr", "OHL"
            name text not null,
            -- mixer order; null = not shown (tracks left out of tracks.json)
            position integer,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now(),
            unique (session_id, file)
        )`.execute(db);

    // From the Zoom project file (PRJDATA.ZDT).
    await sql`
        create table markers (
            id integer generated always as identity primary key,
            session_id integer not null references sessions (id) on delete cascade,
            -- order in the project file, from 0
            marker_index integer not null,
            position_seconds double precision not null check (position_seconds >= 0),
            label text,
            unique (session_id, marker_index)
        )`.execute(db);

    // --- Songs and regions ------------------------------------------------------

    await sql`
        create table songs (
            id integer generated always as identity primary key,
            title text not null unique,
            notes text,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);

    // A stretch of a session, usually one take of a song. Proposed by the worker
    // (source = auto, with a confidence) or drawn by hand; confirmed by a person.
    await sql`
        create table regions (
            id integer generated always as identity primary key,
            session_id integer not null references sessions (id) on delete cascade,
            start_seconds double precision not null check (start_seconds >= 0),
            end_seconds double precision not null,
            song_id integer references songs (id) on delete set null,
            source text not null check (source in ('auto', 'manual')),
            -- worker's confidence in the boundaries / song guess, 0..1
            confidence real check (confidence between 0 and 1),
            confirmed_by text references users (id) on delete set null,
            confirmed_at timestamptz,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now(),
            check (end_seconds > start_seconds)
        )`.execute(db);
    await sql`create index regions_session on regions (session_id, start_seconds)`.execute(db);
    await sql`create index regions_song on regions (song_id) where song_id is not null`.execute(db);

    // --- Notes and mixes ----------------------------------------------------------

    await sql`
        create table notes (
            id integer generated always as identity primary key,
            session_id integer not null references sessions (id) on delete cascade,
            region_id integer references regions (id) on delete set null,
            -- point in the session the note is about; null = the whole session/region
            at_seconds double precision check (at_seconds >= 0),
            author_id text references users (id) on delete set null,
            body text not null,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index notes_session on notes (session_id)`.execute(db);

    await sql`
        create table mixes (
            id integer generated always as identity primary key,
            session_id integer not null references sessions (id) on delete cascade,
            name text not null,
            author_id text references users (id) on delete set null,
            song_id integer references songs (id) on delete set null,
            region_id integer references regions (id) on delete set null,
            -- fader / pan / mute per track (later: automation); shape given by data_version
            data jsonb not null,
            data_version integer not null default 1,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index mixes_session on mixes (session_id)`.execute(db);

    // --- Analysis results (written by the worker) -----------------------------------

    // One row per (kind, session, track?, region?). Re-running a job upserts.
    await sql`
        create table analysis (
            id integer generated always as identity primary key,
            session_id integer not null references sessions (id) on delete cascade,
            track_id integer references tracks (id) on delete cascade,
            region_id integer references regions (id) on delete cascade,
            -- e.g. peaks, peaks-overview, tempo, beats
            kind text not null,
            -- algorithm version; results with an older version get recomputed
            version integer not null default 1,
            data jsonb,
            -- binary results, e.g. audiowaveform .dat peaks
            blob bytea,
            created_at timestamptz not null default now(),
            unique nulls not distinct (kind, session_id, track_id, region_id)
        )`.execute(db);

    // Audio embeddings for song identification, per window of a region.
    // An ANN index needs a fixed dimension, so the worker's migration adds one
    // per model once the model is chosen, e.g.
    //   create index on embeddings using hnsw ((embedding::vector(512)) vector_cosine_ops) where model = 'clap';
    await sql`
        create table embeddings (
            id integer generated always as identity primary key,
            region_id integer not null references regions (id) on delete cascade,
            model text not null,
            window_start_seconds double precision not null,
            window_end_seconds double precision not null,
            embedding vector not null,
            created_at timestamptz not null default now(),
            unique (region_id, model, window_start_seconds)
        )`.execute(db);

    // --- Job queue ------------------------------------------------------------------------
    // Workers claim with SELECT ... FOR UPDATE SKIP LOCKED; see src/db/jobs.ts.

    await sql`
        create table jobs (
            id integer generated always as identity primary key,
            type text not null,
            payload jsonb not null default '{}',
            status text not null default 'queued'
                check (status in ('queued', 'running', 'done', 'failed')),
            -- higher runs first: fresh uploads before the backfill
            priority integer not null default 0,
            attempts integer not null default 0,
            max_attempts integer not null default 3,
            run_after timestamptz not null default now(),
            -- at most one queued or running job per key, e.g. peaks:session:42
            dedupe_key text,
            locked_by text,
            locked_at timestamptz,
            last_error text,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now(),
            finished_at timestamptz
        )`.execute(db);
    await sql`create index jobs_ready on jobs (priority desc, run_after, id) where status = 'queued'`.execute(db);
    await sql`create index jobs_running on jobs (locked_at) where status = 'running'`.execute(db);
    await sql`create unique index jobs_dedupe on jobs (dedupe_key) where status in ('queued', 'running')`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    for (const table of [
        'jobs', 'embeddings', 'analysis', 'mixes', 'notes', 'regions', 'songs',
        'markers', 'tracks', 'sessions',
        'auth_verifications', 'auth_accounts', 'auth_sessions', 'users',
    ])
        await sql`drop table ${sql.table(table)}`.execute(db);
    // the vector extension is left in place: it may have been created by the provisioning step
}
