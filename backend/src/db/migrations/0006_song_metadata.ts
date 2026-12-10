import { type Kysely, sql } from 'kysely';

// Song metadata: who recorded the original, which release, its cover, and
// links to it. An editor picks the MusicBrainz match by hand (nothing here is
// filled in automatically), so every column is optional.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`alter table songs add column artist text`.execute(db);
    await sql`alter table songs add column release text`.execute(db);
    await sql`alter table songs add column year integer check (year between 1000 and 2100)`.execute(db);
    // MusicBrainz ids (UUIDs) of the recording and of the release picked for it
    await sql`alter table songs add column mb_recording_id uuid`.execute(db);
    await sql`alter table songs add column mb_release_id uuid`.execute(db);
    // the cached cover: a file name inside SONG_COVERS_DIR and its MIME type
    await sql`alter table songs add column cover_file text`.execute(db);
    await sql`alter table songs add column cover_mime text`.execute(db);
    await sql`
        alter table songs add constraint songs_cover_check
        check ((cover_file is null) = (cover_mime is null))`.execute(db);
    // the original recording, as normalised links (see src/metadata/links.ts)
    await sql`alter table songs add column spotify_url text`.execute(db);
    await sql`alter table songs add column youtube_url text`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await sql`alter table songs drop constraint songs_cover_check`.execute(db);
    for (const column of [
        'youtube_url', 'spotify_url', 'cover_mime', 'cover_file',
        'mb_release_id', 'mb_recording_id', 'year', 'release', 'artist',
    ])
        await sql`alter table songs drop column ${sql.ref(column)}`.execute(db);
}
