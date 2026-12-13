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
| `src/analysis/` | Queueing analysis (`backfill.ts`) and song identification (`identify.ts`), reading stored song suggestions (`suggestions.ts`), the drum-name rule (`drums.ts`), region tempo from the beat map (`beats.ts`), take types (`takeType.ts`). |
| `src/db/jobs.ts` | Job queue protocol: enqueue, claim (`FOR UPDATE SKIP LOCKED`), complete, fail, requeue stale. |
| `src/auth.ts` | Better Auth: username + password (username plugin), public sign-up disabled, roles `admin` / `editor` / `listener`; rate limits, cookie and origin settings. |
| `src/http.ts` | Session middleware and `requireRole` (listener < editor < admin). |
| `src/app.ts` | HTTP app: `/healthz`, `/api/auth/*`, and the route modules. |
| `src/slowLog.ts` | Middleware: one log line per request slower than `SLOW_REQUEST_MS`. |
| `src/routes/` | Route modules, one per area: `me.ts` (`GET /api/me`), `sessions.ts` (read API and file streaming), `suggestions.ts` (accepting a suggestion, groups of unnamed takes), `songs.ts` (`GET /api/songs/:id`), `edit.ts` (edit API); `input.ts` checks request bodies. |
| `src/routes/metadata.ts`, `src/metadata/` | Song metadata from outside: MusicBrainz search, cover download and cache, link checks; see [Song metadata](#song-metadata). `outbound.ts` is the only code that calls other sites. |
| `src/mix/format.ts` | The stored mix format (v1) and its validator; see [Mixes](#mixes). |
| `src/mix/match.ts` | Matching a mix's channels to another session's tracks by name; see [Mixes of other sessions](#mixes-of-other-sessions). |
| `src/api/types.ts` | Response types, no runtime imports: the player imports them. |
| `src/routes/attachments.ts`, `src/songFiles.ts` | Song attachments (sheet music, tabs): routes; accepted types, naming, storage (see [Song attachments](#song-attachments)). |
| `src/files.ts` | Serving session files: name whitelist, path containment, Range and conditional requests. |
| `src/users.ts`, `src/cli/users.ts` | `npm run users`: create / list / change accounts. |
| `src/routes/uploads.ts` | Upload batches and the tus endpoint (see [Uploads](#uploads)). |
| `src/upload/batches.ts` | Upload flow: validation, finish (rename into the session root), abort, stale cleanup. |
| `src/main.ts` | Server entry; applies migrations on start unless `MIGRATE_ON_START=0`; aborts stale uploads hourly. |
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
| GET | `/api/sessions` | listener | `SessionSummary[]`, newest first (undated last): folder, title, `goldenAt`, track/region/note counts, song titles |
| GET | `/api/sessions/:id` | listener | `SessionDetail`: tracks (by position, hidden ones last with `hidden: true`), markers, regions with song title and `takeType`, notes with author name, mixes with data, and the servable `files` in the folder. 400 for a malformed id, 404 if unknown |
| GET, HEAD | `/api/sessions/:id/files/:name` | listener | A file from the session's folder, streamed |
| GET | `/api/sessions/:id/tracks/:trackId/peaks/:resolution` | listener | Waveform peaks from the analysis worker (`overview`: 16384 samples per pixel, `full`: 1024), audiowaveform v2 8-bit `.dat`; `ETag`, 304 on `If-None-Match`. Tracks that have them say `hasPeaks: true` |
| GET | `/api/region-groups` | listener | `RegionGroup[]`: `{ groupId, takes }`, the groups of unnamed regions that sound like takes of one song, largest first; see [Song suggestions](#song-suggestions) |
| GET | `/api/suggestions` | listener | `SuggestedRegions`: `{ total, suggestions }`, the regions of all sessions whose suggestion is `known`, for the review page: each with its session (`sessionId`, `sessionFolder`, `sessionTitle`, `recordedAt`), bounds, `songId`, `songTitle`, `confidence`, `minConfidence`, `evidence`, `stale` and `computedAt`. Most confident first, then newest session. `?limit=` (1..200, default 50) and `?offset=` page through them; `total` counts them all. One query. 400 for a malformed `limit` or `offset` |
| GET | `/api/regions/:id/tempo` | listener | `RegionTempo`: `{ bpm, beats }`, the beats (seconds from the session start) inside the region's current bounds, read off the session's beat map, for the player's tempo line; `{ bpm: null, beats: [] }` if the worker hasn't analysed the session or nobody plays there |
| GET | `/api/songs/:id/cover` | listener | The song's cached cover image (JPEG, PNG or WebP); 404 without one. The URL in `coverUrl` carries a version, so it is cached for a year |
| GET | `/api/songs/:id` | listener | `SongDetail`: the song with its metadata (artist, release, year, MusicBrainz ids, `coverUrl`, links), its `takes` (every region labelled with it, across sessions: session folder/title/date, bounds, bpm, `confirmed`, `takeType`, and `tempoPercent` and `tightness` from [Song stats](#song-stats); newest session first), `typicalSeconds` (see [Take types](#take-types)), `stats` (first and last played, takes by type, sessions, the tempo reference) and `sessionNotes`, the notes in those takes (attached to the take's region, or unattached with `atSeconds` inside it, start ≤ at < end) with author name, session and the take's `regionId`. 400 for a malformed id, 404 if unknown |
| GET | `/api/songs/:id/attachments` | listener | `SongAttachment[]`, oldest first: the song's sheet music, tabs and charts |
| GET, HEAD | `/api/song-attachments/:id/file` | listener | The file, as a download (`Content-Disposition: attachment`) |
| GET, HEAD | `/api/song-attachments/:id/inline` | listener | PDFs and images only (404 for the rest): the same bytes with `Content-Disposition: inline`, for the song page's preview |

### Editing

Writes take a JSON body and answer 400 `{ "error": "invalid request", "details": [ … ] }`
listing every problem (unknown fields included), 404 for unknown ids. A user is
an editor or admin unless noted; everyone sees everything, editors change
anything shared, notes belong to their author.

| Method | Path | Body | |
|---|---|---|---|
| PATCH | `/api/sessions/:id` | `{ title }` (null clears) | `{ id, title }` |
| PUT | `/api/sessions/:id/tracks` | `{ tracks: [{ id, name, hidden? }] }` | Every track of the session exactly once, in mixer order; visible ones get positions 0…n-1. Returns `SessionTrack[]`. Queues the session's analysis when this changes which tracks are drums (and some are) |
| GET | `/api/songs` | – (listener) | `Song[]` by title, with `regionCount` (every region labelled with the song) and that count by [take type](#take-types): `fullTakes`, `partialTakes`, `falseStarts`; `sessionCount`, `lastPlayedAt` and `createdAt` for the [overview](#song-stats) |
| POST | `/api/songs` | `{ title, notes?, …metadata }` | 201 `Song`; 409 if the title exists |
| PATCH, DELETE | `/api/songs/:id` | `{ title?, notes?, artist?, release?, year?, mbRecordingId?, mbReleaseId?, spotifyUrl?, youtubeUrl?, originalBpm? }` | Metadata fields: null clears. `originalBpm` is a number, 20..400 (kept to 2 decimals). Links must be a Spotify track/album or a YouTube video link and are stored in one form. Deleting keeps the regions, unlabelled, and removes the cached cover |
| GET | `/api/metadata/search?title=…&artist=…` | – | `{ candidates: MetadataCandidate[] }` from MusicBrainz, best first (at most 12). 503 if `METADATA_CONTACT` isn't set or MusicBrainz is busy, 502 if it answers badly, 504 if it is too slow |
| POST | `/api/songs/:id/cover` | – | Finds, downloads and caches the song's cover -> `Song` + `coverSource`. 404 `no cover found`, 409 if the song has neither an artist nor a MusicBrainz release, 503/502/504 as above |
| DELETE | `/api/songs/:id/cover` | | 204 |
| POST | `/api/sessions/:id/regions` | `{ startSeconds, endSeconds, songId? }` | 201 `SessionRegion`, `source: manual`, confirmed by the caller |
| PATCH | `/api/regions/:id` | `{ startSeconds?, endSeconds?, songId?, confirm? }` | Any edit confirms it (it's no longer the worker's guess); `confirm: false` withdraws |
| DELETE | `/api/regions/:id` | | 204. A real delete, for mistakes; see [Ground truth](#ground-truth) |
| POST | `/api/regions/:id/reject` | | 204. "Not a song": hidden, kept as a negative example. 404 if unknown or already rejected |
| POST | `/api/regions/:id/restore` | | `SessionRegion`: a rejected region back, unlabelled and confirmed by the caller. 404 if it isn't rejected |
| GET | `/api/sessions/:id/rejected-regions` | – (listener) | `RejectedRegion[]` by start |
| POST | `/api/regions/:id/suggestion/accept` | `{ songId }` | `SessionRegion`, now tagged with the song and confirmed by the caller. 404 if the region is unknown, rejected or already a confirmed take; 409 if `songId` is not the song stored as its suggestion (it changed since the caller saw it) |
| POST | `/api/region-groups/:id/name` | `{ songId }` or `{ title }`, `regionIds?` | `{ song, regionIds }`: tags every region of the group (or only `regionIds`, which must be in it) with the song, confirmed by the caller; a region someone confirmed with a song meanwhile is left as it is and not in the result. `title` creates the song (409 if one has that title). 400 for an unknown song or a region outside the group, 404 if the group has no unnamed regions |
| PUT, DELETE | `/api/sessions/:id/golden` | – (**admin**) | `{ id, goldenAt }`: marks the session golden, or takes the mark back. Marking again keeps the first mark |
| POST | `/api/sessions/:id/notes` | `{ body, atSeconds?, regionId? }` | 201 `SessionNote`; the region must be in the session |
| PATCH, DELETE | `/api/notes/:id` | `{ body?, atSeconds?, regionId? }` | Author or admin only (403) |
| POST | `/api/sessions/:id/mixes` | `{ name, data, atSeconds?, songId?, regionId? }` | 201 `SessionMix`; 409 if another snapshot is pinned at `atSeconds` |
| PATCH, DELETE | `/api/mixes/:id` | same fields, all optional | Templates take only `name` and `data` |
| POST | `/api/songs/:id/attachments` | `multipart/form-data`: `file`, optional `label`, `instrument` | 201 `SongAttachment`; 413 over 50 MB, 415 for a type that isn't accepted or content that doesn't match the extension |
| PATCH | `/api/song-attachments/:id` | `{ filename?, label?, instrument? }` | Uploader or admin only (403). A new filename must keep the extension |
| DELETE | `/api/song-attachments/:id` | | 204; uploader or admin only. Removes the file too |
| GET | `/api/mix-templates` | – (listener) | `MixTemplate[]` by name |
| POST | `/api/mixes/:id/template` | `{ name }` | 201 `MixTemplate` + `unmatched` |
| POST | `/api/sessions/:id/mixes/from-template` | `{ templateId, name?, atSeconds? }` | 201 `SessionMix` + `unmatched` |
| GET | `/api/sessions/:id/mix-sources` | – (listener) | `MixSource[]`: the mixes of other sessions that match this one's tracks by name, without their data; see [Mixes of other sessions](#mixes-of-other-sessions) |
| GET | `/api/sessions/:id/mix-sources/:mixId` | – (listener) | `MixSourceData`: `{ data, unmatched }`, that mix keyed by this session's track files. 404 for an unknown session or mix, 400 for a template or a mix of this session, 409 if the stored mix isn't in the current format |

### Ground truth

Two marks tell the analysis what people have checked (migration `0005_golden_rejected`):

- **Golden sessions** (`sessions.golden_at`, `golden_by`). An admin marks a
  session golden once it has been checked by hand from end to end: every song
  labelled, bounds right, no false regions. `goldenAt` is in the session list
  and detail. The analysis is tuned and scored against these sessions, by the
  worker's evaluation harness (`worker/README.md`), which only reads them.
- **Rejected regions** (`regions.rejected_at`, `rejected_by`). An editor rejects
  a region that isn't a song (a jam, noodling, talking, tuning). The row stays
  as a negative example, and the worker won't propose the same span again
  (see `worker/README.md`), but it's left out of every other response: session
  detail and counts, song takes, `regionId` on new notes and mixes, PATCH (404).
  Rejecting clears the region's song label (a check constraint keeps the two
  apart) and detaches its mixes and notes: they stay in the session with
  `regionId` null, so a song mix becomes a plain saved mix and a note keeps
  its `atSeconds`. Restoring brings back the bounds only, confirmed by whoever
  restored it.

`DELETE /api/regions/:id` is still a real delete, for regions made by mistake:
nothing is kept, so the worker may propose that span again.

### Take types

Not every region labelled with a song is the whole song: the band stops after
the intro, or plays only the ending. Each labelled region gets a `takeType`,
judged by its length alone (no audio analysis):

- `full`: at least half the song's typical take length;
- `partial`: shorter than that, but 30 seconds or more;
- `false-start`: shorter than that and under 30 seconds.

The song's typical length comes from its own takes:

1. Its confirmed takes are used. With fewer than three confirmed, all its
   labelled takes are used, confirmed or not (one or two confirmed takes say
   too little: the only confirmed one may be a false start). Rejected regions
   never count: they hold no song.
2. Short takes must not drag the length down (a song the band keeps restarting
   has more false starts than full takes), so it isn't a plain median. The
   75th percentile of the lengths is found first, and the typical length is the
   median of the takes at least half that long. It holds until three takes in
   four are short, and one over-long region (two songs in one) barely moves it.

What follows:

- a song with a single take: that take is full, whatever its length;
- a very short song: a 25-second take of a 40-second piece is full. Under 30
  seconds only makes a false start of a take that is also under half the song;
- a take longer than the typical length is full;
- a region without a song has `takeType: null`.

Nothing is stored. Like the tempo, the type is worked out by the query that
reads the regions, so a new label, a split or a dragged edge changes it (and
the type of the song's other takes, if the typical length moved) on the next
read. The typical lengths of all songs are one grouped pass over the labelled
regions (the partial index `regions_song`), joined into the session detail,
the song list and the song page; no request runs it more than once. The
numbers (half, 30 s, three confirmed takes, 75th percentile) are constants at
the top of `src/analysis/takeType.ts`.

Where it shows: `takeType` on `SessionRegion` and on a song page's takes
(`SongDetail.takes` holds every take; the player lists the full ones and
offers the rest), `typicalSeconds` on `SongDetail`, and the counts on `Song`.
`regionCount` and a session's song titles still mean any labelled region.

### Song stats

A song page shows how often and how well the song is played. All of it is
worked out when the page is read, from the regions, their take types and the
session beat maps. The only thing stored is the original recording's tempo.

What counts:

- A **take** is a region labelled with the song. A rejected region holds no
  song, so it is never counted.
- A session **touched** the song if it has any take of it, full or not. First
  played, last played, the session count and the timeline (a dot per session)
  go by that. Sessions without a date count, but have no place on the timeline.
- Takes are counted by [take type](#take-types). The player's charts show full
  takes, and partial takes and false starts when asked, like the takes table.

**Tempo against the original.** `songs.original_bpm` (migration 0008, 20..400)
is typed in by an editor under "Edit details" on the song page, where a Tap
button works it out from taps on the beat. Nothing looks it up. Each take's
`tempoPercent` is its BPM as a percentage of the reference: 104 means 4%
faster. The reference (`stats.tempoReference`) is:

- the original BPM, if the song has one (`source: "original"`);
- else the median BPM of the song's confirmed full takes
  (`source: "confirmed-median"`, with how many). Unconfirmed takes are left
  out: they are the worker's guesses;
- else nothing, and `tempoPercent` is null.

The beat tracker sometimes locks onto double or half the tempo. A take at 1.5
times the reference or more is compared at half its BPM, one at two thirds or
less at double; `tempoFolded` says which (`halved`, `doubled`), and `bpm`
itself stays as measured.

**Tightness** (`tightness` on a take) comes from the beats of the session beat
map that fall inside the take, so only sessions with a beat map have it; a take
in an older session has only its old per-region BPM. Single beat intervals are
too coarse to compare: beat times come in steps of 12 ms (23 ms in beat maps
of version 1), which at 120 BPM is 2.3% (4.6%) of a beat. So the tempo is
measured over stretches of 8 beats, and:

- `beatVariation`: how much the tempo typically changes from one 8-beat
  stretch to the next, in percent of the take's tempo (the median of those
  changes). Lower is steadier; a metronome is 0. It is the change between
  neighbours, not the spread around the average, so a take that steadily
  speeds up is not called unsteady.
- `drift`: the tempo of the last third of the take against the first third, in
  percent (the median stretch of each). +3 means it ended 3% faster.
  `startBpm` and `endBpm` are those two tempos.

Three things that are not the band's doing are kept out
(`src/analysis/tightness.ts`):

- a skipped beat (an interval twice the usual) counts as two beats and a
  double-time tick as half a beat, so an 8-beat stretch has the same tempo
  either way;
- a gap of more than 4.5 beats is a pause: the stretch under way is dropped;
- the odd interval where the worker's 60-second chunks join (about one a
  minute) lands in one stretch out of about fifteen, and the medians ignore it.

A take needs 6 stretches (about 50 beats) for either number; shorter ones have
`tightness: null`.

**Cost.** A song page needs the beat map of every session the song was played
in, each 10-15 thousand numbers. Parsed maps are kept in memory
(`src/analysis/beatMaps.ts`, up to 300 of them, about 30 MB). A map is named by
its `analysis` row's id and `created_at`, which the worker renews when it
rewrites the row, so each request asks for those two columns and fetches only
the maps it does not hold in that version; a re-analysed session is read again.
Per take the work is then a binary search and a pass over its beats. Measured
on PGlite with 70 sessions of 13,000 beats and a song with 130 takes in 65 of
them: 44 ms a page, 230 ms for the first one after a start. The song's typical
take length is read once per page (joined per take, it cost half a second).

**Overview.** The song list (`GET /api/songs`) carries `sessionCount`,
`lastPlayedAt` (the latest session with any take of the song) and `createdAt`,
from which the player lists the most played songs (by full takes), the ones
added last, and the ones not played for more than 60 days. That query reads
regions and sessions only, never a beat map.

### Mixes

`data` is a snapshot of the whole mixer (`src/mix/format.ts`, `dataVersion` 1):
`channels` (volume dB, mute, solo, pan −1…1, FX send 0…1, EQ), `master` and
`fxReturn` (volume dB, mute). Values are physical, not knob positions. There's
no automation: a session's timeline is a set of snapshots pinned with
`atSeconds` (at most one per time); unpinned mixes are just saved mixes.
The player uses a mix with a `regionId` as that region's **song mix**: while the
playhead is in the region, the mixer plays it (the newest one, should a region
have several); outside song regions the mixer is the listener's own, unsaved.

A session mix keys channels by track file (`TRACK09_10.m4a`) and every key must
be a track of that session. A template (`sessionId` null) keys them by track
name (`Keys`), so it carries over to other sessions: saving a mix as a template
maps file → name, applying one maps name → file (visible tracks first).
Channels with no counterpart are dropped and listed in `unmatched`.

#### Mixes of other sessions

A mix that works in one session usually works in every session with the same
tracks, so the player can load one into the mixer ("Copy mix from another
session…" in the Mixes tab). Both routes only read: the result is the
listener's unsaved mixer, saved (or not) the usual way.

Channels go by track name (`src/mix/match.ts`): source file → the track's name
in the mix's session → the track with that name here → its file. Names match
exactly once trimmed and with case ignored (`Git A` is ` git a `, not `GitA`);
order and files don't matter. Where a session has a name more than once,
visible tracks come first, in mixer order, then hidden ones, and the first with
a name there goes to the first here, the second to the second.

`GET /api/sessions/:id/mix-sources` lists every mix (version 1, not a template)
of the other sessions that has at least one channel for a track here, with its
session, the song for a song's mix, and `matched` out of `total` channels.
Mixes with every channel matched come first, then the newest source session
(undated last), then the mix changed last. It reads the mixes' channel keys,
not their data: two queries whatever the number of mixes.

`unmatched` says what doesn't carry over, as track names: `mixOnly` are the
mix's channels with no track of that name here (a channel whose file is no
longer a track there is listed by file), `sessionOnly` this session's visible
tracks the mix has nothing for.

### Song metadata

A song can carry its original recording: artist, release, year, the
MusicBrainz recording and release ids, a cover, and Spotify / YouTube links.
**Nothing is filled in automatically.** An editor searches
(`GET /api/metadata/search`), picks a candidate, and the player saves that pick
with `PATCH /api/songs/:id`; the fields can also be typed by hand. A search or
a re-analysis never changes a song.

Covers: `POST /api/songs/:id/cover` tries the Cover Art Archive's front cover
of the picked release (`mbReleaseId`), then the first Deezer hit for artist +
title, then iTunes. The two fallbacks search by name, so they need an artist.
The image is downloaded once into `SONG_COVERS_DIR` under a random name and
served from `/api/songs/:id/cover`; the player never loads it from the source.
What is stored must be a JPEG, PNG or WebP by its first bytes (the source's
`Content-Type` is ignored), at most 5 MB, and is served with that type,
`X-Content-Type-Options: nosniff` and a `sandbox` CSP.

Calling other sites (`src/metadata/outbound.ts`):

- Only `https://` to `musicbrainz.org`, `coverartarchive.org`, `api.deezer.com`
  and `itunes.apple.com`; images only from `coverartarchive.org`,
  `archive.org`, `dzcdn.net` and `mzstatic.com` (and their subdomains), with
  every redirect checked against that list. URLs are our constants plus
  encoded query values.
- MusicBrainz asks for [at most one request a second and a User-Agent with a
  contact](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting). Searches
  go through an in-process queue, 1.1 s apart, at most 5 waiting (more get a
  503). The User-Agent is `livetrak-web/1.0 ( <METADATA_CONTACT> )`. Without
  `METADATA_CONTACT` the search and the cover download answer 503 and no
  request leaves the pod; fields typed by hand still save.
- 10 s timeout per lookup; answers are capped (2 MB JSON, 5 MB image).

The Spotify and YouTube links are shown as the sites' own embedded players
(`open.spotify.com/embed/…`, `youtube-nocookie.com/embed/…`). The Spotify Web
API is not used. If a `Content-Security-Policy` is ever added in front of the
player, it needs `frame-src https://open.spotify.com https://www.youtube-nocookie.com`.

### Song attachments

Sheet music, tabs and charts attached to a song (`src/songFiles.ts`,
`src/routes/attachments.ts`). Files go to `SONG_FILES_DIR`, a directory of
their own on the volume, never into a session folder. Each is stored under a
random name (a UUID); the name the uploader's browser sent is cleaned (last
path component only, no control or text-direction characters, at most 200
characters) and kept only in the database and in `Content-Disposition`.

Uploads are one file per request, as plain `multipart/form-data`, at most
50 MB. A declared `Content-Length` over the limit is refused before the body
is read, and a body that runs past it is cut off mid-stream. The file is held
in memory while it is checked (so at most ~50 MB per upload in flight).

The site is public, so nothing uploaded may ever run as HTML or script on our
origin:

- **Whitelist, by extension and content.** Accepted: PDF (`%PDF-` at byte 0),
  PNG and JPEG (magic numbers), Guitar Pro `.gp` (zip), `.gpx` (`BCFZ`/`BCFS`),
  `.gp5`/`.gp4` (`FICHIER GUITAR PRO` header), MusicXML `.musicxml`/`.xml`
  (UTF-8 text with a `score-partwise`/`score-timewise` element) and `.mxl`
  (zip), MIDI `.mid`/`.midi` (`MThd`), and chord sheets `.txt .crd .cho
  .chopro .chordpro .tab` (UTF-8 text without control characters). The
  extension and the content must agree. HTML, SVG, scripts and everything
  else are refused (415).
- **The MIME type is ours.** It comes from the whitelist; the browser's
  `Content-Type` for the part is ignored. On download the type is looked up in
  the whitelist again, so a row with any other type is not served.
- **Downloads** carry `Content-Disposition: attachment` (ASCII fallback plus
  RFC 5987 `filename*`), `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: default-src 'none'; base-uri 'none'; form-action
  'none'; frame-ancestors 'self'; sandbox`, `Cross-Origin-Resource-Policy:
  same-origin` and `Cache-Control: private, no-cache`. Range and conditional
  requests work as for session files.
- **Inline** (`/inline`) exists only for PDFs and images, with the same
  headers except `Content-Disposition: inline`. PDFs go without the CSP's
  `sandbox` keyword, since browsers' PDF viewers refuse a sandboxed document;
  a PDF is not HTML, and with the fixed type and `nosniff` it can't script our
  origin. A text file containing HTML is `text/plain`, download only. A file
  that is valid as two types (a PDF with HTML inside) is only ever served as
  the one type its extension and magic number gave it.
- **Renaming** keeps the extension, so a checked `.pdf` can't become `.html`.
- **Writes are same-origin only.** POST, PATCH and DELETE need an `Origin`
  header equal to `PUBLIC_URL`'s origin (403 otherwise). The session cookie is
  `SameSite=Lax` already; this also covers sibling subdomains, since a
  multipart POST needs no CORS preflight.

Deleting a song deletes its attachment rows; their files, and leftovers of
interrupted uploads, are removed by the hourly cleanup in the server process
once they are an hour old.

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

#### `?stream=1`: audio in slices

The player's `<audio>` elements add `?stream=1`. With it, a 206 for an audio
file carries at most `STREAM_RANGE_BYTES` (default 262144): `Range: bytes=0-`
is answered with `Content-Range: bytes 0-262143/size` and exactly that many
bytes, and the element asks for the next slice when it wants it (a 206 may hold
less than was asked for, RFC 9110 §15.3.7). Ranges that fit in a slice, requests
without `Range` (200, the whole file), 304, 416 and `If-Range` behave as above.
Without the flag, and for peaks and the ZDT, ranges are served whole, so a
download that resumes with `Range` still gets the rest in one response.

Why: a media element stops reading once it has buffered enough. Over HTTP/2 the
unread rest of every open response counts against the one flow-control window
the whole connection shares; with ten tracks of whole-file responses that
window was at 0 while they played, and a small API answer's body arrived 8 to
15 s late or not within the page's 15 s timeout. The reasoning behind the
default size is next to `DEFAULT_STREAM_RANGE_BYTES` in `src/files.ts`.

## Configuration

| Variable | |
|---|---|
| `DATABASE_URL` | e.g. `postgres://livetrak:…@postgres.postgres.svc.cluster.local:5432/livetrak` |
| `SESSION_ROOT` | directory holding the session folders, i.e. `BAIT/` on the volume |
| `UPLOAD_DIR` | staging directory for uploads, on the same volume as `SESSION_ROOT` (e.g. `/data/.livetrak-uploads`) |
| `SONG_FILES_DIR` | optional: where song attachments are stored. Default: `song-files` inside `UPLOAD_DIR` (e.g. `/data/.livetrak-uploads/song-files`), created at startup. Inside, because that is the directory the deployment gives to the backend's user, so the deployment needs no change; the staging cleanup only removes batch directories (named by a number) |
| `AUTH_SECRET` | at least 32 random characters; signs session cookies |
| `PUBLIC_URL` | the site's public `https://` URL |
| `PORT` | default 8080 |
| `MIGRATE_ON_START` | `0` to skip migrations at startup |
| `METADATA_CONTACT` | optional: a URL or email address MusicBrainz can reach the operator at, sent in the User-Agent of metadata lookups. Unset = MusicBrainz search and cover downloads are off (503) |
| `SONG_COVERS_DIR` | optional: cache for downloaded song covers. Default `song-covers` inside `UPLOAD_DIR` (same volume, same reason as `SONG_FILES_DIR`); created at start |
| `TRUSTED_PROXIES` | optional, comma-separated IPs/CIDRs of proxies in front of Traefik (see below) |
| `SLOW_REQUEST_MS` | optional: a request that takes at least this many milliseconds gets one log line (see [Slow request log](#slow-request-log)). Default `500`; `0` turns the log off |
| `STREAM_RANGE_BYTES` | optional: the most bytes in one answer to an `<audio>` element's range request (see [`?stream=1`](#stream1-audio-in-slices)). Default `262144`; `0` serves ranges whole, as before |

`npm run users` needs only `DATABASE_URL`, `AUTH_SECRET` and `PUBLIC_URL`.

### Slow request log

A request that takes `SLOW_REQUEST_MS` (default 500 ms) or longer is logged
when it ends, one line on stdout:

```
slow request: PATCH /api/regions/412 200 1834 ms
```

Method, path, status, time until the handler returned its response. The path
keeps its ids and has no query string; the body, the cookies and who asked are
not logged. It is there to tell a slow server from a request that never
reached it: if the page reports a save that hung or timed out (the player
writes its own `[api] slow request` line to the browser console) and nothing
is logged here around that time, the time was lost before the backend.

Requests that are long by nature are logged only from 30 s: upload chunks
(`/api/uploads/tus`), finishing and aborting an upload, song attachment
uploads, file, attachment and peaks reads, and the MusicBrainz and cover
lookups (`src/slowLog.ts` has the list).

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
kubectl exec -it $B -- node dist/cli/users.js create --username ania --name Ania --role editor
# ^ prompts for the password twice, without echo. Or pipe it in:
printf '%s' "$PW" | kubectl exec -i $B -- node dist/cli/users.js create --username … --name … --role listener
# or have one generated and printed once:
kubectl exec $B -- node dist/cli/users.js create --username … --name … --role listener --generate-password

kubectl exec $B -- node dist/cli/users.js list            # username, name, role, active/disabled, id
kubectl exec $B -- node dist/cli/users.js set-role --username ania --role admin
kubectl exec -it $B -- node dist/cli/users.js set-password --username ania   # also signs her out everywhere
kubectl exec $B -- node dist/cli/users.js disable --username ania   # blocks sign-in, signs her out everywhere
kubectl exec $B -- node dist/cli/users.js enable --username ania
```

People sign in with username + password (`POST /api/auth/sign-in/username`
`{ username, password }`). Usernames are 2–30 letters, digits or `_`, case-insensitive
(stored lowercase) and can't be changed; `--name` is the display name. Better
Auth still needs an email per user: the script stores a placeholder,
`<username>@users.livetrak.invalid` (a reserved domain, so nothing is ever
mailed). Signing in with that email also works, under the same rate limit.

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

## Analysis

The analysis worker (`worker/`, Python) takes `analyze-session` jobs from the
queue and writes peaks, auto song regions and the session's beat map to the
database.

It finds the songs on the drums, so **only sessions with a drum track are
queued**: one whose name the worker's rule recognises ("Kick", "SN top", "OH L",
"Tom 2", "Drums"…; `src/analysis/drums.ts`, kept in step with
`worker/livetrak_worker/segment.py`). An upload queues its session (priority
10) if it has one; otherwise, saving the track list with drum tracks named
queues it (priority 10, and again whenever which tracks are drums changes).
The API marks such tracks `drums: true`. For the archive, or to redo sessions
after the worker changes:

```sh
kubectl exec $B -- node dist/cli/analyze.js                 # every session not analysed yet (priority 0)
kubectl exec $B -- node dist/cli/analyze.js --folder 261206_104345 --force   # redo one
kubectl exec $B -- node dist/cli/analyze.js --without-drums  # also sessions with no drum track named
kubectl exec $B -- node dist/cli/analyze.js --beats          # analysed sessions that have no beat map yet
```

A session counts as analysed once the worker wrote its `analysis-run` row.

### Song suggestions

After analysing a session the worker runs `identify-session` on it: it stores
the session's fingerprints and, for every region that isn't a confirmed take
or rejected, which song it sounds like (compared with the takes people
tagged, in all sessions), plus one global `group-unnamed` job that groups the
regions that sound like each other but like no known song. The worker only
writes `session_fingerprints` and `region_suggestions`; it never changes a
region. The details and the measurements are in `worker/README.md`.

### Worker controls

The worker page (`#/admin/jobs`, "Worker" in the header) and the player's
analysis menu drive the queue with these, all **admin** only. They write to
the `jobs` table and nothing else, and nothing calls them but an admin's
click: no job is queued, released, held or deleted at startup or in a
migration. A **held** job has `run_after = 'infinity'`, which `claim()` never
reaches; releasing sets `run_after = now()`. A running job is never touched
(409): it is the worker's until it finishes, fails or its lock times out.

| Method | Path | Body | |
|---|---|---|---|
| GET | `/api/admin/jobs` | | Counts by type and status (`held` among the queued), `oldestReadyAt`, the running / queued / recently finished jobs, `versions` (below), `sessions`: every session's state, and `plans`: what each bulk run would do now |
| GET | `/api/admin/sessions/:id/worker` | | `{ now, versions, session }`: one session's entry of the above |
| POST | `/api/admin/sessions/:id/jobs` | `{ type: "analyze-session" \| "identify-session", force?, withoutDrums? }` | `{ result, jobId }`. `queued` (priority 20: first in line); `released`: the session had a held or waiting job of that type, which is made ready and raised to priority 20 instead; `already queued`; `running`; `no drums` (unless `withoutDrums`); `already analysed` / `already identified` (unless `force`) |
| POST | `/api/admin/jobs/bulk` | `{ action: "release", type?, limit? }` | `{ released }`: held jobs made ready: all, one type, or the first `limit` by priority then id |
| | | `{ action: "hold", type? }` | `{ held }`: queued jobs that aren't held yet become held |
| | | `{ action: "analyze", scope: "unanalysed" \| "outdated" \| "all", withoutDrums? }` | `{ queue, release, alreadyQueued, running, noDrums, noRegions, done }`: per session, a new job at priority 0 (newest folder first), or its held job released |
| | | `{ action: "identify", scope: "missing" \| "all" }` | the same counts; sessions without a region are `noRegions` |
| POST | `/api/admin/jobs/:id/release`, `/hold`, `/retry` | | `{ id, result }`. `retry`: a failed job is queued again, `attempts` back at 0; 409 if a newer job with its dedupe key is queued or running |
| DELETE | `/api/admin/jobs/:id` | | Deletes a queued (or held) job |

A session's state: `drumTracks`, `analysis` (`version`, `at`, `current`),
`beats` (`version`, `current`), `fingerprints` (`at`), `regions`
(`confirmed`: takes; `open`: no confirmed song, not rejected; `suggested`:
open, with a known song suggested) and `jobs`: per job type the running job,
else the queued one (`queued`, `held`, or `waiting` for a retry), else the
last one if it `failed`. `current` compares with `WORKER_VERSIONS` in
`src/analysis/control.ts`, which repeats `RUN_VERSION` and `BEATS_VERSION` of
`worker/livetrak_worker/jobs.py`; a test reads that file and fails when they
differ. (The highest version stored would not do: right after the worker's
version goes up, nothing is stored at the new one.) All of it is three queries
whatever the number of sessions: 25 ms for 200 sessions on PGlite.

What a run changes is the worker's business (`worker/README.md`): analysing
again replaces the automatic regions nobody has touched, the beat map and the
peaks, and keeps every region a person confirmed, named, drew, rejected or
attached a mix or note to; identifying writes fingerprints and suggestions,
never a region.

Each region in `GET /api/sessions/:id` has `suggestion`, read from what is
stored (two queries per session, whatever the number of regions): null for a
confirmed take, and for a region the worker hasn't looked at yet. Otherwise:

| Field | |
|---|---|
| `state` | `known`: sounds like `songId`. `repeats-unnamed`: like no known song, but like the regions in `groupTakes`. `none`: neither |
| `songId`, `songTitle` | the best match, also when `state` isn't `known` (it was below the threshold); null with nothing to compare with |
| `confidence`, `minConfidence` | the score as measured, 0..1, and the threshold it was held against: `known` means `confidence >= minConfidence` |
| `runnersUp` | `[{ songId, songTitle, score }]`, the next best songs |
| `evidence` | `{ windows, voteShare, windowShare, drumsShare, pitchedActive, pitchedTotal, tracks: [{ file, name, levelDb, loudDb, active }] }`; any number may be null. `drumsShare` is the share of the region where the drums play |
| `groupId`, `groupTakes` | for `repeats-unnamed`: the group, and its other regions as `{ regionId, sessionId, sessionFolder, sessionTitle, recordedAt, startSeconds, endSeconds }`, newest session first |
| `stale` | the region's bounds changed since this was computed; a new job is already queued |
| `identifier`, `identifierVersion`, `computedAt` | what computed it, and when |

`known` is a suggestion, never a label: the score says the region is
harmonically close to that song, and the band talking a part through or one
guitar trying the riff score like a take. That is what `evidence` is for
("sounds like X, no drums for most of it"). Nothing is confirmed without a
person: accepting (`POST /api/regions/:id/suggestion/accept`) and naming a
group (`POST /api/region-groups/:id/name`) are ordinary edits by the caller,
and what a person confirmed is never changed by the worker.

Edits queue the job again (priority 5, 30 s later, one job per session however
many edits): for the edited session when a region is drawn, moved, tagged,
confirmed, rejected, restored or deleted, and for every session with an
unnamed region when that changed the set of takes (a song deleted, too). Only
sessions that already have fingerprints are queued this way; a session gets
its first run from `analyze-session` or from the command below. Nothing is
queued at startup or by a migration:

```sh
kubectl exec $B -- node dist/cli/identify.js                          # every session with regions and no fingerprints yet (priority 0)
kubectl exec $B -- node dist/cli/identify.js --folder 260101_100000   # one session
kubectl exec $B -- node dist/cli/identify.js --force                  # also those that have fingerprints: suggestions again
```

The first run of a session reads its audio (minutes per session); later runs
only the stored fingerprints.

### Tempo

The worker tracks every beat of a session once (one `beats` row per session).
A region's tempo is a query over that row, computed on read
(`src/analysis/beats.ts`): the beats between the region's start and end, and
BPM = 60 / the usual interval between them (null with fewer than 5 beats).
The usual interval is the mean of the intervals within 15% of the median one.
The median picks them, so a pause, a skipped beat or a double-time tick is
left out; the mean is taken over them because the median alone is stuck on
the steps beat times come in: at 136 BPM it could only say 129.3, 136.1 or
143.5. Against the takes' own pulse on the golden sessions, the typical error
went from 1.2% to 0.4% on the same beat maps.
It is what `SessionRegion.bpm`, the takes on song pages and
`GET /api/regions/:id/tempo` return. Drawing a region or changing its bounds
(a split, a merge, a dragged edge) therefore queues nothing: the next read
has the new tempo.

Sessions analysed before the beat map existed have a `tempo` row per region
instead, measured over the bounds the region had then. Those are still served
for a session until it has a beat map, and ignored after. `analyze --beats`
queues exactly those sessions (priority 0); like any re-analysis it also
replaces the session's unreviewed auto regions.

A beat map is as good as the worker that tracked it. Maps of version 1 (the
`version` column of the `beats` row) follow the quarter note, which a song in
mixed meter (4/4 + 7/8) throws off; version 2 follows the eighth-note pulse
and keeps every n-th tick (`worker/README.md`). Both are read the same way.
`analyze --force` (optionally with `--folder`) tracks a session again.

## Uploads

A session folder is uploaded as a **batch**: declare the folder and its files,
send each file with [tus 1.0.0](https://tus.io/protocols/resumable-upload)
(resumable, in chunks), then finish. Every request needs the `editor` role
(session cookie; 401 without one, 403 below editor), and a batch can only be
seen and written by the user who created it (404 for anyone else).

Staged files live in `UPLOAD_DIR/<batch id>/<folder>/`. Finishing renames that
directory to `SESSION_ROOT/<folder>`, so a session folder appears complete or
not at all, then imports it and queues an `analyze-session` job (priority 10)
if a track is named as drums (see Analysis).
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

With the player: run the backend on :8080 with `PUBLIC_URL=http://localhost:5174`
(the sign-in origin check compares against it), then `npm run dev` in the repo
root; Vite proxies `/api` to the backend, so the player and API share an origin
as they do in the cluster.
