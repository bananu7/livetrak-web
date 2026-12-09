import { type Kysely, sql } from 'kysely';

// Mix snapshots and templates (decided 2026-12-09):
// - a session mix can be pinned at a time in its session (at_seconds); during
//   playback the latest pinned snapshot at or before the playhead applies
// - a template is a mix without a session, keyed by track name, reusable anywhere
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`alter table mixes alter column session_id drop not null`.execute(db);
    await sql`alter table mixes add column at_seconds double precision check (at_seconds >= 0)`.execute(db);
    // templates are session-less, so they can't point into a session
    await sql`
        alter table mixes add constraint mixes_template_check
        check (session_id is not null or (region_id is null and at_seconds is null))`.execute(db);
    // one snapshot per point in time, so the one that applies is never ambiguous
    await sql`create unique index mixes_session_at on mixes (session_id, at_seconds) where at_seconds is not null`.execute(db);
    await sql`create index mixes_templates on mixes (name) where session_id is null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await sql`delete from mixes where session_id is null`.execute(db);
    await sql`drop index mixes_templates`.execute(db);
    await sql`drop index mixes_session_at`.execute(db);
    await sql`alter table mixes drop constraint mixes_template_check`.execute(db);
    await sql`alter table mixes drop column at_seconds`.execute(db);
    await sql`alter table mixes alter column session_id set not null`.execute(db);
}
