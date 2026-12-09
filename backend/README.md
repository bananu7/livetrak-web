# livetrak backend

The API behind the player: auth, sessions, track assignments, notes, regions,
mixes, uploads and audio streaming. It replaces File Browser. Session folders on
the volume are immutable after upload; everything editable lives in Postgres.

Stack: [Hono](https://hono.dev) on Node 22, [Kysely](https://kysely.dev) over
`pg`, [Better Auth](https://www.better-auth.com) for login, Postgres 18 with
pgvector. It is a separate npm package from the player (own `package.json` and
lockfile).

## Layout

| Path | |
|---|---|
| `src/db/migrations/` | Schema, as SQL. Shared with the Python analysis worker: change it only through a new migration. |
| `src/db/schema.ts` | Kysely types for the tables (camelCase; the DB is snake_case via `CamelCasePlugin`). |
| `src/db/jobs.ts` | Job queue protocol: enqueue, claim (`FOR UPDATE SKIP LOCKED`), complete, fail, requeue stale. |
| `src/auth.ts` | Better Auth: email + password, public sign-up disabled, roles `admin` / `editor` / `listener`. |
| `src/app.ts` | HTTP routes. `/healthz`, `/api/auth/*`. |
| `src/main.ts` | Server entry; applies migrations on start unless `MIGRATE_ON_START=0`. |
| `src/cli/migrate.ts` | `npm run migrate` (or `-- down` to revert the latest). |
| `src/import/` | Session importer: registers folders from `SESSION_ROOT` (tracks, markers). |
| `src/cli/import.ts` | `npm run import`, see below. |

## Configuration

| Variable | |
|---|---|
| `DATABASE_URL` | e.g. `postgres://livetrak:…@postgres.postgres.svc.cluster.local:5432/livetrak` |
| `SESSION_ROOT` | directory holding the session folders, i.e. `BAIT/` on the volume |
| `UPLOAD_DIR` | staging directory for uploads, on the same volume as `SESSION_ROOT` (e.g. `/data/.livetrak-uploads`) |
| `AUTH_SECRET` | at least 32 random characters; signs session cookies |
| `PUBLIC_URL` | the site's public `https://` URL |
| `PORT` | default 8080 |
| `MIGRATE_ON_START` | `0` to skip migrations at startup |

## Database setup (once, as the Postgres superuser)

```sql
create role livetrak login password '…';
create database livetrak owner livetrak;
\c livetrak
create extension vector;  -- needs superuser; the migration only checks it exists
```

## Importing sessions

`npm run import` registers every session folder under `SESSION_ROOT` that isn't
in the database yet. It needs only `DATABASE_URL` and `SESSION_ROOT`, and a
migrated database. Safe to re-run: folders already imported are left alone,
since after import the database owns their track names and order.

```sh
npm run import                               # all folders, oldest first
npm run import -- --folder 261206_104345     # just this one (repeatable)
npm run import -- --dry-run                  # report what would happen, write nothing
```

Per folder (`YYMMDD_HHMMSS`; anything else, and folders without track files, is skipped):

- `recorded_at` is the folder name read as Europe/Warsaw time.
- One track row per `TRACKnn.m4a` / `TRACKnn_mm.m4a` (stereo, `channel_count` 2).
  Names and mixer order come from the folder's own `tracks.json` if it has a
  valid one (files it leaves out are stored hidden, `position` null);
  otherwise from the closest earlier session in the database (its visible
  tracks, files new here appended with default names like `1`, `9/10`);
  otherwise default names in channel order.
- Markers from `PRJDATA.ZDT` (sample positions at 44.1 kHz); a missing or
  unreadable file means no markers.

## Development

```sh
npm ci
npm test         # runs against PGlite (in-process Postgres with pgvector), no server needed
npm run typecheck
npm run build
```
