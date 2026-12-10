# livetrak analysis worker

A Python worker that analyses rehearsal sessions. It takes jobs from the backend's Postgres job queue and writes its results back to the same database:

- **Waveform peaks** for every track. They use BBC audiowaveform's v2 8-bit format and match the old TypeScript peaks worker byte for byte.
- **Song regions**: it finds the takes in a long recording and proposes them as `auto` regions with a confidence for a person to confirm.
- **The session beat map**: every beat in the session, tracked once with librosa. A region's tempo is read off it by the backend, so editing a region needs no job.

The schema belongs to the backend (`backend/src/db/migrations/0001_initial.ts`), and so does the queue protocol (`backend/src/db/jobs.ts`). `livetrak_worker/db.py` mirrors that SQL, so change the two together.

## Job: `analyze-session` `{"sessionId": N}`

The backend enqueues this job after an upload, with priority 10. The backfill enqueues it for every session with priority 0. The dedupe key is `analyze-session:N`. The job is idempotent, so running it again is always safe.

1. **Peaks.** Each track is decoded once by ffmpeg to mono s16le at 44.1 kHz and streamed in chunks; a whole track is never held in memory. The same pass computes:
   - `peaks`: 1024 samples per pixel.
   - `peaks-overview`: 16384 samples per pixel.
   - A 0.5 s RMS loudness envelope, kept in memory for steps 2 and 3.
2. **Segmentation** (`segment.py`, pure functions over the feature arrays):
   1. The per-track loudness is combined into one curve. Drum tracks get 3× weight; they're identified by name: kick, snare, sn, bd, oh, ovh, overhead, tom, hh, hat, drum, perc.
   2. The curve is converted to dB and smoothed over 4 s.
   3. The threshold sits halfway between the session's noise floor (10th percentile) and its loud level (90th percentile).
   4. Gaps under 8 s are merged, and spans under 45 s are dropped.
   5. Spans longer than 7 minutes are re-split on the drum tracks alone. This happens when songs are played back to back and guitars or talking in between keep the combined level up. The drums count as playing within 12 dB of the session's loud drum level (90th percentile), and drum gaps under 5 s stay inside a song. A drum run too short to be a song joins a neighbour within 20 s; otherwise it's left in the drumless stretch around it. A drumless stretch of a minute or more becomes a region of its own, at 0.7× confidence so it gets reviewed early. Shorter drumless stretches are the gaps between songs and are left out. Spans up to 7 minutes are never split, so a song with a quiet breakdown stays whole.
   6. Each boundary snaps to a Zoom marker within 3 s.
   7. Confidence = 0.6 × contrast + 0.4 × edge cleanliness. The docstring of `segment.confidence` explains both terms. For pieces cut out in step 5, it's measured on the drum level, because the combined level stays up between back-to-back songs.
3. **Beat map** (`tempo.py`). Beats are tracked across the whole session, not per region, so the result doesn't depend on where anyone puts region bounds:
   1. *Where.* `segment.playing_stretches` finds every stretch where the drums play: within 20 dB of the session's loud drum level (but never so low that the floor counts), pauses under 4 s bridged, runs under 8 s dropped, 2 s of padding either side. This is deliberately wider than the song spans of step 2 (no minimum song length, a lower bar), because a person may draw a region anywhere. With no drum tracks named, or silent ones, it uses the combined level of all tracks. A level with no contrast is one stretch if it's loud throughout (a session that is one take), none if it's quiet.
   2. *On what.* A mix of the drum tracks at 22.05 kHz, or of all tracks if step 1 fell back to them.
   3. *How.* Each stretch is tracked on its own, start to end, so a tempo is never carried across the silence between songs. Within a stretch, `librosa.beat.beat_track` runs on 60 s chunks that overlap by 10 s; beats are kept from the middle of each chunk and joined in the middle of the overlap, and each chunk's tempo search starts from the previous chunk's tempo. Chunks keep memory flat (5 MB per track decoded, however long the stretch; the pod has 3 GiB) and suit librosa's tracker, which assumes one tempo for its whole input while songs played back to back differ. At a join the two chunks' beats can be out of phase, which is one odd interval a minute at worst.
   4. The result is one `beats` row for the session.
4. **Completion marker.** The job writes an `analysis-run` row for the session.

If a step raises, the job is failed with the error text and retried with backoff (`60 s × attempts`, up to `max_attempts`). A missing track file doesn't fail the job: the track is skipped and listed under `missing` in the `analysis-run` row.

## Region tempo

There is no tempo job. The backend computes a region's BPM on read as 60 / the median interval between the beat-map beats inside the region's bounds (`backend/src/analysis/beats.ts`), and serves those beats for the player's tempo line. A region that is drawn, split, merged or dragged has its tempo on the next read.

Sessions analysed before the beat map have a `tempo` row per region instead (`{"bpm", "beats"}`, measured over the region's bounds at the time, first 5 minutes only). The backend falls back to those until the session is analysed again; this worker no longer writes them.

## How results are stored

| table | row | content |
|---|---|---|
| `analysis` | `kind='peaks'`, `track_id` set | `blob` = .dat bytes, `data` = `{"sampleRate", "samplesPerPixel", "length"}` |
| `analysis` | `kind='peaks-overview'`, `track_id` set | same, 16384 spp |
| `regions` | `source='auto'` | `start_seconds`, `end_seconds`, `confidence` 0..1 |
| `analysis` | `kind='beats'`, session only | `{"beats": [seconds from session start, ascending], "stretches": [[start, end], …], "tracks": [files tracked on], "algorithm"}` |
| `analysis` | `kind='analysis-run'`, session only | `{"version": 3, "regions", "tracks", "beats", "seconds"[, "missing"]}` |

`analysis` rows are upserted on `(kind, session_id, track_id, region_id)`; that unique constraint has NULLS NOT DISTINCT. Each step's `version` constant is in `jobs.py`; bump it when an algorithm changes.

On a re-run, the worker deletes only the session's auto regions that nobody has confirmed, tagged with a song, or attached a mix or note to: `source='auto' AND confirmed_at IS NULL AND song_id IS NULL`, and no row in `mixes` or `notes` points at it. The worker then inserts the new proposals, skipping any that overlap a region that remains (manual or confirmed).

Regions a person rejected as "not a song" (`rejected_at` set; the player hides them) are never deleted, and a proposal that is the same span again is skipped: one whose start and end are both within 5 s of a rejected region's (`segment.REJECTED_TOLERANCE_SECONDS`). A rejected region doesn't block other proposals that overlap it, since it isn't shown: a span with different bounds is a new proposal.

## Re-running a session

Enqueue the job again. If one is already queued or running, this does nothing:

```sql
insert into jobs (type, payload, priority, dedupe_key)
values ('analyze-session', '{"sessionId": 42}', 10, 'analyze-session:42')
on conflict (dedupe_key) where status in ('queued', 'running') do nothing;
```

To re-run everything (the backfill), use priority 0 so fresh uploads go first:

```sql
insert into jobs (type, payload, priority, dedupe_key)
select 'analyze-session', jsonb_build_object('sessionId', id), 0, 'analyze-session:' || id from sessions
on conflict (dedupe_key) where status in ('queued', 'running') do nothing;
```

## Environment

| variable | default | |
|---|---|---|
| `DATABASE_URL` | (required) | `postgres://...` |
| `SESSION_ROOT` | (required) | e.g. `/srv/BAIT`; `sessions.folder` is under it, `tracks.file` inside that |
| `WORKER_ID` | hostname | written to `jobs.locked_by` |
| `POLL_SECONDS` | 5 | sleep when the queue is empty |
| `LOCK_TIMEOUT_SECONDS` | 3600 | running jobs locked longer than this are requeued (their worker died) |
| `LOG_LEVEL` | INFO | |

The session volume can be mounted read-only. ffmpeg must be on `PATH`.

## Running

```sh
python -m livetrak_worker
```

The worker logs one line to stdout when each job starts and one when it finishes, with timings, plus one line per track.

On SIGTERM or SIGINT, the job in progress stops at its next checkpoint: between tracks or beat-map chunks, or on the next ffmpeg read. The worker then releases the job, which goes back to `queued` with its attempt given back, and exits, so another pod picks the job up at once. A running job also refreshes `locked_at` between tracks and chunks, so a long job isn't mistaken for a dead one. If the job's lock was lost anyway, the worker abandons the job.

## Development and tests

The worker targets Python 3.12. Dependencies are pinned with hashes in `requirements.txt` (runtime) and `requirements-dev.txt` (adds pytest). Both locks are generated from `pyproject.toml`:

```sh
uv pip compile pyproject.toml --index-url https://pypi.org/simple --exclude-newer 2026-11-26T00:00:00Z \
    --python-version 3.12 --generate-hashes --no-header -o requirements.txt
uv pip compile pyproject.toml --extra test --index-url https://pypi.org/simple --exclude-newer 2026-11-26T00:00:00Z \
    --python-version 3.12 --generate-hashes --no-header -o requirements-dev.txt
```

To set up and run the tests:

```sh
uv venv --python 3.12
uv pip install --index-url https://pypi.org/simple --require-hashes -r requirements-dev.txt
.venv/bin/python -m pytest
```

The tests need ffmpeg but no database; the pipeline tests use an in-memory `FakeStore` (`tests/fakes.py`):

- `test_peaks.py`: the byte format and both resolutions, checked against golden files written by the old TypeScript code. `tests/golden_input.py` explains how to regenerate them.
- `test_segment.py`: segmentation on synthetic level curves (gaps, short spans, markers, confidence, drum names, re-splitting long spans on the drums), the playing stretches for the beat map, and which proposals a rejected region rules out.
- `test_tempo.py`: chunk planning for the beat map, and joining chunks and stretches.
- `test_pipeline.py`: a synthetic three-track session, encoded to m4a, through the whole job, including re-runs alongside manual, confirmed and rejected regions, and the beat map giving each song (and each half of a split) its tempo.
- `test_main.py`: job outcome → complete, fail or release.

## Not done yet (extension points)

- **Embeddings and song identification** (CLAP or OpenL3, into `embeddings`, then matching against confirmed regions' `song_id`). Like the beat map, embed windows across the session rather than per region, so a region's song guess is also a read. Register new job types in `jobs.HANDLERS`.
- **Tagging review queue.** It belongs in the backend and player; it only needs `regions.confidence`, which this worker already writes.
