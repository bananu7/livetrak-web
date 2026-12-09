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
| `src/auth.ts` | Better Auth: email + password, public sign-up disabled, roles `admin` / `editor` / `listener`; rate limits, cookie and origin settings. |
| `src/http.ts` | Session middleware and `requireRole` (listener < editor < admin). |
| `src/app.ts` | HTTP app: `/healthz`, `/api/auth/*`, and the route modules. |
| `src/routes/` | Route modules, one per area: `me.ts` (`GET /api/me`), `sessions.ts` (read API and file streaming). |
| `src/api/types.ts` | Response types, no runtime imports: the player imports them. |
| `src/files.ts` | Serving session files: name whitelist, path containment, Range and conditional requests. |
| `src/users.ts`, `src/cli/users.ts` | `npm run users`: create / list / change accounts. |
| `src/main.ts` | Server entry; applies migrations on start unless `MIGRATE_ON_START=0`. |
| `src/cli/migrate.ts` | `npm run migrate` (or `-- down` to revert the latest). |
| `src/import/` | Session importer: registers folders from `SESSION_ROOT` (tracks, markers). |
| `src/cli/import.ts` | `npm run import`, see below. |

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
| `TRUSTED_PROXIES` | optional, comma-separated IPs/CIDRs of proxies in front of Traefik (see below) |

`npm run users` needs only `DATABASE_URL`, `AUTH_SECRET` and `PUBLIC_URL`.

## Auth

- Sessions last 30 days and slide (refreshed at most once a day while used).
  Cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` when `PUBLIC_URL` is `https://`.
- Browser POSTs to `/api/auth/*` (and any POST carrying the session cookie) must
  come from `PUBLIC_URL`'s origin; others get 403.
- Rate limits per client IP, in memory (fine for one pod, reset on restart):
  5 sign-in attempts a minute, 100 requests a minute to any other `/api/auth/*` path.
  Over the limit: 429 with an `X-Retry-After` header (seconds).
- The client IP is taken from `X-Forwarded-For`, which Traefik sets to a single
  address (it drops what the client sent). If the header ever holds a chain
  (another proxy in front), list those proxies in `TRUSTED_PROXIES`, or every
  client lands in one shared rate-limit bucket. The same happens if Traefik only
  sees a node IP (k3s ServiceLB with `externalTrafficPolicy: Cluster`).

## Managing users

There is no sign-up page. Accounts are made with the users script, run in the
backend pod (it already has the environment); locally it is `npm run users -- …`.
`B` below is the backend deployment, e.g. `deploy/livetrak-backend`.

```sh
kubectl exec -it $B -- node dist/cli/users.js create --email ania@example.com --name Ania --role editor
# ^ prompts for the password twice, without echo. Or pipe it in:
printf '%s' "$PW" | kubectl exec -i $B -- node dist/cli/users.js create --email … --name … --role listener
# or have one generated and printed once:
kubectl exec $B -- node dist/cli/users.js create --email … --name … --role listener --generate-password

kubectl exec $B -- node dist/cli/users.js list            # email, name, role, active/disabled, id
kubectl exec $B -- node dist/cli/users.js set-role --email ania@example.com --role admin
kubectl exec -it $B -- node dist/cli/users.js set-password --email ania@example.com   # also signs her out everywhere
kubectl exec $B -- node dist/cli/users.js disable --email ania@example.com   # blocks sign-in, signs her out everywhere
kubectl exec $B -- node dist/cli/users.js enable --email ania@example.com
```

Roles: `listener` plays and reads; `editor` also uploads and edits; `admin` also
manages users. Passwords are at least 12 characters.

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
