import { type Kysely, sql } from 'kysely';

// Song suggestions (song identification plan, phase 4b). The worker's
// `identify-session` and `group-unnamed` jobs write these tables; the backend
// only reads them. Like 0001, this file is the contract between the two.
//
// 1. `embeddings` goes. It was made in 0001 for one pgvector row per window
//    of a *region*, and nothing ever wrote to it. Fingerprints are kept per
//    session instead (below), so a region's windows are a lookup by time and
//    survive its bounds being edited, like the beat map. The table is dropped
//    only if it is empty: with rows in it the migration fails and changes
//    nothing.
//
// 2. `session_fingerprints`: one row per session and fingerprint kind, the
//    whole session's windows packed into bytea. Window i starts at
//    i * params.hopSeconds from the session start. Packed rather than a
//    pgvector row per window because every reader wants whole sessions: the
//    worker compares a region with *all* windows of the tagged takes (k
//    nearest with a vote, in numpy), and one 2.5 h session is one row of
//    about 1.1 MB instead of 1,800 rows. Nothing ranks windows in SQL, and at
//    this size nothing needs an index on them.
//
// 3. `region_suggestions`: at most one row per region that has no confirmed
//    song: the worker's best guess, how close it is, and the group the region
//    is in when it sounds like other unnamed regions. The worker never writes
//    to `regions`; a suggestion becomes a label only when a person accepts it.
//
//    A suggestion is **known** when `song_id is not null and confidence >=
//    min_confidence`: `confidence` is stored as measured and the threshold
//    next to it, so the threshold can move without measuring again. Otherwise
//    it **repeats unnamed** when `group_id` is set and another unnamed region
//    has the same one, and matches nothing if not.

export async function up(db: Kysely<unknown>): Promise<void> {
    // nothing may add a row between the count and the drop
    await sql`lock table embeddings in access exclusive mode`.execute(db);
    const { rows } = await sql<{ n: string | number }>`select count(*) as n from embeddings`.execute(db);
    const n = Number(rows[0]?.n ?? 0);
    if (n > 0)
        throw new Error(`embeddings has ${n} row(s): refusing to drop it. Nothing in this repository writes to that table; `
            + 'find out what did, move or delete the rows, then migrate again');
    await sql`drop table embeddings`.execute(db);

    await sql`
        create table session_fingerprints (
            session_id integer not null references sessions (id) on delete cascade,
            -- the fingerprint's name in the worker (fingerprints.py), e.g. chroma
            kind text not null,
            -- that fingerprint's version; rows of another version are recomputed
            version integer not null,
            -- how the windows were cut: {"windowSeconds", "hopSeconds", "mix", "silenceDb", "sampleRate", "windowsVersion"}
            params jsonb not null,
            -- the track files that were mixed: [{"file", "size"}]
            source jsonb not null,
            dimensions integer not null check (dimensions >= 0),
            window_count integer not null check (window_count >= 0),
            -- float32, little endian: window_count rows of "dimensions" numbers
            vectors bytea not null check (octet_length(vectors) = 4 * window_count * dimensions),
            -- float32, little endian: the mix's RMS in each window, dB re full scale
            level_db bytea not null check (octet_length(level_db) = 4 * window_count),
            -- one byte per window: 1 = fingerprinted, 0 = too quiet, skipped (its vector is all zero)
            valid bytea not null check (octet_length(valid) = window_count),
            -- float32, little endian: each mixed track's own RMS in each window, dB re
            -- full scale; one run of window_count numbers per file of "source", in its order
            track_level_db bytea not null check (octet_length(track_level_db) = 4 * window_count * jsonb_array_length(source)),
            -- what computing them took
            seconds real,
            computed_at timestamptz not null default now(),
            primary key (session_id, kind)
        )`.execute(db);

    await sql`
        create table region_suggestions (
            region_id integer primary key references regions (id) on delete cascade,
            -- the best guess, also when it is below the threshold; null with nothing to compare with
            song_id integer references songs (id) on delete set null,
            -- 0..1 as measured: the median, over the region's windows, of the best cosine to a window of that song
            confidence real check (confidence between 0 and 1),
            -- the threshold in force when it was computed: known = confidence >= min_confidence
            min_confidence real not null,
            -- the best songs, best first, the guess included: [{"songId", "score"}], score = share of the votes
            candidates jsonb not null default '[]',
            -- how many windows of the region the guess is made from; 0 = none (too short or silent)
            window_count integer not null check (window_count >= 0),
            -- what else is known about the region, to tell a take from talk about the
            -- song or one guitar trying its riff (the confidence cannot): {"voteShare",
            -- "windowShare", "drumsShare", "pitchedActive", "pitchedTotal", "tracks": [...]};
            -- the worker's identify_job.py says what each is
            evidence jsonb not null default '{}',
            -- the bounds the region had when this was computed
            start_seconds double precision not null,
            end_seconds double precision not null,
            -- set by group-unnamed: regions with the same number sound like the same song
            group_id integer,
            grouped_at timestamptz,
            -- which rule made the guess (e.g. chroma-knn) and its version
            identifier text not null,
            identifier_version integer not null,
            -- which set of thresholds min_confidence is from
            thresholds_version integer not null,
            -- the tagged takes it was compared with were read at this time; an
            -- older run never overwrites a newer one
            training_as_of timestamptz not null,
            computed_at timestamptz not null default now()
        )`.execute(db);
    await sql`create index region_suggestions_group on region_suggestions (group_id) where group_id is not null`.execute(db);
    // group numbers: never reused, so a number seen once means the same group or nothing
    await sql`create sequence region_group_ids as integer`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    // fingerprints and suggestions are derived: the worker computes them again
    await sql`drop sequence region_group_ids`.execute(db);
    await sql`drop table region_suggestions`.execute(db);
    await sql`drop table session_fingerprints`.execute(db);
    // as in 0001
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
}
