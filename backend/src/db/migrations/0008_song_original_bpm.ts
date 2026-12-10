import { type Kysely, sql } from 'kysely';

// The tempo of a song's original recording, typed in by an editor (there is no
// lookup service). The song page shows each take's tempo as a percentage of
// it. Optional; 20..400 keeps typos (12, 1200) out.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        alter table songs add column original_bpm double precision
        check (original_bpm between 20 and 400)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await sql`alter table songs drop column original_bpm`.execute(db);
}
