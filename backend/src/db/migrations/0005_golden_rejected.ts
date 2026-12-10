import { type Kysely, sql } from 'kysely';

// Ground truth for the analysis (song identification plan, phase 1):
// - a golden session is one an admin has checked by hand from end to end: every
//   song labelled, bounds right, no false regions. The evaluation harness
//   compares the worker's output against these.
// - a rejected region is one a person judged "not a song" (a jam, noodling,
//   talking, tuning). It is hidden from the player but kept as a negative
//   example, and the worker won't propose the same span again.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`alter table sessions add column golden_at timestamptz`.execute(db);
    await sql`alter table sessions add column golden_by text references users (id) on delete set null`.execute(db);
    await sql`alter table regions add column rejected_at timestamptz`.execute(db);
    await sql`alter table regions add column rejected_by text references users (id) on delete set null`.execute(db);
    // "not a song" and a song label contradict each other: rejecting clears the label
    await sql`
        alter table regions add constraint regions_rejected_unlabelled
        check (rejected_at is null or song_id is null)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    // rejected regions would come back as ordinary ones: drop them
    await sql`delete from regions where rejected_at is not null`.execute(db);
    await sql`alter table regions drop constraint regions_rejected_unlabelled`.execute(db);
    await sql`alter table regions drop column rejected_by`.execute(db);
    await sql`alter table regions drop column rejected_at`.execute(db);
    await sql`alter table sessions drop column golden_by`.execute(db);
    await sql`alter table sessions drop column golden_at`.execute(db);
}
