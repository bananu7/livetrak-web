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
| `src/routes/uploads.ts` | Upload batches and the tus endpoint (see [Uploads](#uploads)). |
| `src/upload/batches.ts` | Upload flow: validation, finish (rename into the session root), abort, stale cleanup. |
| `src/main.ts` | Server entry; applies migrations on start unless `MIGRATE_ON_START=0`; aborts stale uploads hourly. |
| `src/cli/migrate.ts` | `npm run migrate` (or `-- down` to revert the latest). |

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

## Uploads

A session folder is uploaded as a **batch**: declare the folder and its files,
send each file with [tus 1.0.0](https://tus.io/protocols/resumable-upload)
(resumable, in chunks), then finish. Every request needs the `editor` role
(session cookie; 401 without one, 403 below editor), and a batch can only be
seen and written by the user who created it (404 for anyone else).

Staged files live in `UPLOAD_DIR/<batch id>/<folder>/`. Finishing renames that
directory to `SESSION_ROOT/<folder>`, so a session folder appears complete or
not at all, then imports it and queues an `analyze-session` job (priority 10).
Batches nobody has written to for 7 days are aborted by an hourly cleanup in
the server process.

### 1. Declare the batch

```
POST /api/uploads
Content-Type: application/json

{ "folder": "261206_104345",
  "files": [ { "name": "TRACK01.m4a", "size": 104857600 }, …, { "name": "PRJDATA.ZDT", "size": 4096 } ] }
```

- `folder`: `YYMMDD_HHMMSS`. 409 if the session folder or a session with that
  name exists already, or another upload of that folder is open.
- `files`: 1–64 entries, names unique and one of `TRACK<n>.<ext>`,
  `TRACK<n>_<m>.<ext>` (ext `m4a wav mp3 flac ogg aac`), `PRJDATA.ZDT`,
  `tracks.json`; at least one `TRACK` file; `size` in bytes, 1 B to 4 GiB.

Answers `201` with the batch (same shape as `GET /api/uploads/:id`):

```json
{ "id": 7, "folder": "261206_104345", "status": "open", "sessionId": null,
  "createdAt": "…", "updatedAt": "…",
  "files": [ { "id": 31, "name": "PRJDATA.ZDT", "size": 4096, "received": 0, "uploadUrl": "/api/uploads/tus/31" }, … ] }
```

### 2. Upload each file with tus

Each declared file already has a tus upload URL (`uploadUrl`); its
`Upload-Length` is the declared size. With tus-js-client:

```js
new tus.Upload(file, {
    endpoint: '/api/uploads/tus',
    uploadUrl: f.uploadUrl,            // resume directly: HEAD, then PATCH from the offset
    metadata: { batch: String(batch.id), filename: file.name },
    chunkSize: 8 * 1024 * 1024,        // see "Chunk size" below
    retryDelays: [0, 1000, 3000, 5000, 10000, 20000, 30000, 60000],
    // cookie auth, same origin: nothing else to send
}).start();
```

On the wire (all tus requests carry `Tus-Resumable: 1.0.0`, otherwise 412):

| Request | Headers | Answer |
|---|---|---|
| `HEAD /api/uploads/tus/:fileId` | | `200`, `Upload-Offset` (bytes stored), `Upload-Length`. A file of a finished batch reports its full length; aborted → 404. |
| `PATCH /api/uploads/tus/:fileId` | `Content-Type: application/offset+octet-stream`, `Upload-Offset` = the offset from HEAD; body = the next bytes | `204`, new `Upload-Offset`. `409` (with the real `Upload-Offset`) if the offset is wrong, `423` while an earlier request is still writing this file (retry), `400` past the declared length, `415` wrong content type. |
| `POST /api/uploads/tus` (creation, optional) | `Upload-Length`, `Upload-Metadata: batch <base64 id>,filename <base64 name>` | `201`, `Location: /api/uploads/tus/:fileId`. 400 if the file wasn't declared or the length differs. Creating again returns the same URL and keeps what was received (the client's PATCH at 0 gets 409, then it resumes via HEAD). |
| `DELETE /api/uploads/tus/:fileId` (termination) | | `204`; discards this file's bytes, it can be sent again from 0. |
| `OPTIONS /api/uploads/tus` | | `Tus-Version`, `Tus-Extension: creation,termination`, `Tus-Max-Size`. |

If a PATCH is cut off, the bytes that arrived are kept; HEAD says where to
continue. Offsets reported by PATCH and HEAD are on disk (fsynced).

**Chunk size.** Each PATCH has to complete within the proxy's and Node's
request timeouts (Traefik v3's entry point `readTimeout` defaults to 60 s;
Node's `requestTimeout` is 300 s). 8 MiB takes 13 s at 5 Mbit/s up. Don't send
a whole 140 MB file in one request.

### 3. Resume after a reload

`GET /api/uploads` lists the user's open batches (with per-file `received` and
`uploadUrl`); `GET /api/uploads/:id` is one batch. Ask the user to pick the
same folder again, match files by name and size, and start tus uploads with
the stored `uploadUrl` for files where `received < size`.

### 4. Finish, or abort

`POST /api/uploads/:id/finish` → `200 { "sessionId": 12 }` once every file has
`received == size`; otherwise `409 { "error": "some files are incomplete",
"incomplete": [ { name, size, received } ] }`. Also 409 if the session folder
appeared meanwhile (nothing is touched; abort and investigate). Calling it again
after success returns the same `sessionId`; after a failure (e.g. import
error) it carries on from where it stopped.

`DELETE /api/uploads/:id` → `204`, deletes the staged files; repeatable; 409 if
the batch is already finished.

## Development

```sh
npm ci
npm test         # runs against PGlite (in-process Postgres with pgvector), no server needed
npm run typecheck
npm run build
```
