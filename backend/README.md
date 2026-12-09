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
| `src/app.ts` | HTTP app: `/healthz`, `/api/auth/*`, and the route modules. |
| `src/routes/` | Route modules, one per area (`sessions.ts`: the read API and file streaming). |
| `src/api/types.ts` | Response types, no runtime imports: the player imports them. |
| `src/files.ts` | Serving session files: name whitelist, path containment, Range and conditional requests. |
| `src/main.ts` | Server entry; applies migrations on start unless `MIGRATE_ON_START=0`. |
| `src/cli/migrate.ts` | `npm run migrate` (or `-- down` to revert the latest). |

## Endpoints

All `/api/*` endpoints except `/api/auth/*` need a signed-in user (401 otherwise);
roles are `listener` < `editor` < `admin` (403 below the required one). Errors
are `{ "error": "…" }`. Response types are in `src/api/types.ts`.

| Method | Path | Role | |
|---|---|---|---|
| GET | `/healthz` | – | `{ ok }`; 503 if the database doesn't answer |
| GET | `/api/sessions` | listener | `SessionSummary[]`, newest first (undated last): folder, title, track/region/note counts, song titles |
| GET | `/api/sessions/:id` | listener | `SessionDetail`: tracks (by position, hidden ones last with `hidden: true`), markers, regions with song title, notes with author name, mixes with data, and the servable `files` in the folder. 400 for a malformed id, 404 if unknown |
| GET, HEAD | `/api/sessions/:id/files/:name` | listener | A file from the session's folder, streamed |

### Files

Only these names are served; anything else is a 404, as is a file whose real
path (after symlinks) leaves the session folder, or a folder that leaves the
session root:

- `TRACKnn.<ext>`, `TRACKnn_mm.<ext>` with `ext` one of m4a, wav, mp3, flac, ogg, aac
- `TRACKnn[_mm].peaks.dat`, `TRACKnn[_mm].peaks-overview.dat`
- `PRJDATA.ZDT`

Responses carry `Accept-Ranges: bytes`, `Content-Type` (`audio/mp4` for m4a,
`application/octet-stream` for peaks and the ZDT), `Content-Length`, a strong
`ETag` (size + mtime), `Last-Modified` and `Cache-Control: private, max-age=604800`
(files never change, but responses depend on the login, so no shared caches).

- `Range: bytes=a-b`, `bytes=a-`, `bytes=-n` → 206 with `Content-Range`; the end
  and an oversized suffix are clamped to the file.
- Several ranges → one 206 spanning the lowest start to the highest end (no
  `multipart/byteranges`; media elements never ask for more than one).
- No satisfiable range (start past the end, `bytes=-0`, any range on an empty
  file) → 416 with `Content-Range: bytes */size`.
- A Range header that doesn't parse, or uses another unit → ignored, 200.
- `If-None-Match` (weak comparison, `*` and lists) or else `If-Modified-Since` → 304.
- `If-Range` with the current ETag or `Last-Modified` → the range applies;
  otherwise the whole file, 200.
- `HEAD` → the same headers, no body.

Files are read in 256 KiB chunks only as the client consumes them, and the file
is closed when the client disconnects.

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

## Development

```sh
npm ci
npm test         # runs against PGlite (in-process Postgres with pgvector), no server needed
npm run typecheck
npm run build
```
