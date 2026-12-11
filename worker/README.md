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
   3. *How.* Each stretch is tracked on its own, start to end, so a tempo is never carried across the silence between songs. Within a stretch, the tracker runs on 60 s chunks that overlap by 10 s; beats are kept from the middle of each chunk and joined in the middle of the overlap, and each chunk's tempo search starts from the previous chunk's tempo. Chunks keep memory flat (5 MB per track decoded, however long the stretch; the pod has 3 GiB) and suit the tracker, which assumes one tempo for its whole input while songs played back to back differ. At a join the two chunks' beats can be out of phase, which is one odd interval a minute at worst.
   4. *Beats are every n-th tick of a faster pulse.* A tracker that follows the quarter note comes unstuck in mixed meter: in 4/4 + 7/8 every other bar is an eighth short, the quarter pulse lands half a beat late, and the tracker squeezes in a beat three quarters as long to catch up. On synthetic drums in 4/4 + 7/8 with no hi-hat, one beat in four came out that way, and the backend's drift read -11% for a machine that doesn't drift. The eighth note has no such trouble, since every bar is a whole number of them. So in each chunk:
      1. The beat level is chosen as before: librosa's tempo estimate (an autocorrelation of the onset strength that prefers tempi near the previous chunk's, or 120 BPM).
      2. The pulse is the multiple of that tempo (×1 to ×4, up to 420 a minute) at which the onset strength is most periodic: the strongest peak of its spectrum near each multiple. Hits anywhere on the pulse's grid add up there; at the quarter note of a mixed meter they cancel.
      3. `librosa.beat.beat_track` follows that pulse, on an onset strength taken every 11.6 ms (256 samples; librosa's default is 23 ms).
      4. Every n-th tick is a beat: n is the multiple, or whichever carries on at the previous chunk's tempo. Of the n ways to pick them, the one in step with the previous chunk's beats is used, else the one on the strongest onsets (kick and snare, not the hats between).

      In 4/4 the beats are much the same as tracking the quarter note directly. In mixed meter they are evenly two eighths apart, so half of them are off the beat a listener would tap. That doesn't matter for a tempo, a tempo line or a tightness. `tests/test_tempo.py` runs the tracker on synthetic drums with a known tempo: steady 4/4, 4/4 + 7/8, and 4/4 + 7/8 that speeds up.
   5. The result is one `beats` row for the session.
4. **Completion marker.** The job writes an `analysis-run` row for the session.

If a step raises, the job is failed with the error text and retried with backoff (`60 s × attempts`, up to `max_attempts`). A missing track file doesn't fail the job: the track is skipped and listed under `missing` in the `analysis-run` row.

## Region tempo

There is no tempo job. The backend computes a region's BPM on read as 60 / the usual interval between the beat-map beats inside the region's bounds (the mean of the intervals within 15% of the median one; `backend/src/analysis/beats.ts`), and serves those beats for the player's tempo line. A region that is drawn, split, merged or dragged has its tempo on the next read.

Sessions analysed before the beat map have a `tempo` row per region instead (`{"bpm", "beats"}`, measured over the region's bounds at the time, first 5 minutes only). The backend falls back to those until the session is analysed again; this worker no longer writes them.

## How results are stored

| table | row | content |
|---|---|---|
| `analysis` | `kind='peaks'`, `track_id` set | `blob` = .dat bytes, `data` = `{"sampleRate", "samplesPerPixel", "length"}` |
| `analysis` | `kind='peaks-overview'`, `track_id` set | same, 16384 spp |
| `regions` | `source='auto'` | `start_seconds`, `end_seconds`, `confidence` 0..1 |
| `analysis` | `kind='beats'`, session only | `{"beats": [seconds from session start, ascending], "stretches": [[start, end], …], "tracks": [files tracked on], "algorithm"}` |
| `analysis` | `kind='analysis-run'`, session only | `{"version": 4, "regions", "tracks", "beats", "seconds"[, "missing"]}` |

`analysis` rows are upserted on `(kind, session_id, track_id, region_id)`; that unique constraint has NULLS NOT DISTINCT. Each step's `version` constant is in `jobs.py`; bump it when an algorithm changes. A `beats` row of version 1 was tracked at the quarter note in 23 ms steps; the backend reads both, and a session gets a version 2 map when it is analysed again.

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

## Evaluation harness

`python -m livetrak_worker.evaluate` runs the segmentation on the **golden** sessions (the ones a person vouched for in the player: `sessions.golden_at`) and scores what it proposes against what the person tagged. Use it before and after any change to the pipeline or its parameters.

It never writes to the database:

- The pipeline runs against `evaluate.RecordingStore`, an in-memory `Store` built from the truth. It holds no connection and only records what the job would have stored.
- The database is read only to load the truth, with the module's own SELECTs, on a connection whose transactions are all `READ ONLY` (`evaluate.read_only_connection`), so Postgres itself refuses a write. `PgStore` is never constructed.

A golden session starts from nothing in the harness: the pipeline proposes as it would for a fresh upload, with none of the person's regions in its way.

### Running it on a laptop

1. **Export the truth** once, from the live database (a port-forward is enough; read only):

   ```sh
   DATABASE_URL=postgres://... .venv/bin/python -m livetrak_worker.evaluate --export truth.json
   ```

   The file holds everything a run needs: the golden sessions with their tracks, markers and regions (rejected ones too) and the song titles. Add `--include-labelled` to also export sessions that aren't golden but have song-tagged regions; they're never evaluated, only there for a song identifier to learn from. `truth*.json` is git-ignored: it names sessions and songs.

2. **Copy the session folders** it lists, with their track files, under one directory (the same layout as `SESSION_ROOT` on the server: `<root>/<sessions.folder>/<tracks.file>`).

3. **Run**:

   ```sh
   .venv/bin/python -m livetrak_worker.evaluate --truth truth.json --session-root ~/livetrak-sessions
   ```

   It prints a table (a row per session and the total) and writes everything to a results file: `eval-results/<UTC time>.json`, or `--out FILE`. The first run decodes every track once (about as long as the job's peaks step); the loudness envelopes are cached, so later runs take seconds.

4. **Change something and compare**:

   ```sh
   .venv/bin/python -m livetrak_worker.evaluate --truth truth.json --session-root ~/livetrak-sessions \
       --param merge_gap_seconds=5 --param min_span_seconds=60 --out eval-results/try.json
   .venv/bin/python -m livetrak_worker.evaluate --compare eval-results/baseline.json eval-results/try.json
   ```

   `--compare` prints which parameters and pipeline versions differ, then every total metric before, after and the difference, the golden regions by source, and a line per session.

   The table by source is there because the truth is biased: an `auto` golden region is a proposal a person kept, usually with the bounds the pipeline gave it at the time, so it agrees with the pipeline by construction. A `manual` one was drawn or cut by hand. A change that only moves the numbers of the `auto` regions may be worse or just different.

Without `--truth`, the truth is read from `DATABASE_URL` on each run (still read only), and `--session-root` defaults to `SESSION_ROOT`.

| option | |
|---|---|
| `--sessions FOLDER ...` | only these golden sessions; default: all |
| `--truth FILE` | truth file from `--export`; otherwise `DATABASE_URL` |
| `--export FILE` | write the truth file and stop (`--sessions` limits the golden sessions, `--include-labelled` adds training sessions) |
| `--session-root DIR` | where the session folders are; default `SESSION_ROOT` |
| `--param KEY=VALUE` | override a field of `segment.Params`; repeatable |
| `--cache-dir DIR`, `--no-cache` | feature cache; default `$XDG_CACHE_HOME/livetrak-worker/features` (`~/.cache/...`) |
| `--full` | run the whole job in memory (peaks and beat map too, no cache): slow, same regions |
| `--identifier NAME` | score a registered song identifier |
| `--out FILE`, `--results-dir DIR` | results JSON; default a timestamped file in `eval-results/` |
| `--compare A B` | compare two results files and stop |

Exit status 2 means the truth has no golden session.

### Feature cache

Segmentation only needs each track's 0.5 s loudness envelope, the track names and the markers, so that envelope is what's cached: one `.npz` per track under `<cache>/<session folder>/`. An entry is used only for the file it was computed from (same name, size and modification time) and the same `evaluate.FEATURE_VERSION` and frame length; anything else is computed again and replaced. Bump `FEATURE_VERSION` when the envelope would come out differently.

### From Python

For a parameter search, call `run` in a loop with one `FeatureCache`; only the first call touches audio:

```python
import dataclasses
from livetrak_worker import evaluate, segment

truth = evaluate.read_truth(Path("truth.json"))
cache = evaluate.FeatureCache(evaluate.default_cache_dir())
for gap in (4, 6, 8, 10):
    params = dataclasses.replace(segment.Params(), merge_gap_seconds=gap)
    results = evaluate.run(truth.golden, params, session_root="~/livetrak-sessions", cache=cache)
    print(gap, results.total["regions"]["f"], results.total["boundaries"]["5"]["both"]["f"])
```

`run(sessions, params, *, session_root, cache, training, identifier, full) -> Results`: `results.total` and `results.sessions[i].metrics` have the layout of the results file (`results.to_json()`); `results.sessions[i].golden` / `.predicted` say what each region was counted as. The harness calls `jobs.segment_tracks`, the same function the job's step 2 calls, so it can't drift from production.

### Parameter search

`python -m livetrak_worker.tune` tries sets of `segment.Params` overrides through `evaluate.run` over the feature cache and reports the best ones. It reads the truth file and the cache only, and applies nothing. Run it again when more golden sessions arrive:

```sh
.venv/bin/python -m livetrak_worker.tune --truth truth.json --session-root ~/livetrak-sessions \
    --grid merge_gap_seconds=4:10:1 --grid min_span_seconds=45,50,55 --out eval-results/search.json
```

- **Candidates.** `--grid KEY=V1,V2,...` or `KEY=LO:HI:STEP` (inclusive), repeatable: every combination is tried. `--random N` tries N combinations drawn from the grid instead (`--seed`), for a grid over many parameters. `--param KEY=VALUE` moves the starting point. A candidate costs a few milliseconds per session.
- **Objective.** A candidate that misses a golden region in any session is out: a missed song isn't found at all, while an extra proposal is one click to delete. The rest are ranked by region F, then boundary F within 10 s, then by how few parameters they change, so a tie keeps the defaults.
- **Leave one session out.** For each session, the best candidate over the *other* sessions is scored on that session. The `TOTAL held out` rows add those up, next to the baseline. That is the number to believe: the best candidate over all sessions is the most overfitted one there is. If the held-out total is no better than the baseline, or it misses a song, keep the defaults.
- **`IoU>=0.8`.** The report also counts the golden regions that have a proposal with IoU 0.8 or better. It isn't part of the objective; it is the check on it (see below).

Before changing a default, look at what the winner does to each region (two harness runs with `--out`, then `--compare`), because the numbers alone mislead in three ways:

- Region F counts a song as matched from IoU 0.5. A song cut in two is "split" when the cut is in the middle, and "matched" plus a fragment when one piece is a little longer. A candidate can gain F by moving such a cut without finding one more song; the `IoU>=0.8` count doesn't move when it does.
- Boundary scores favour whatever parameters produced the `auto` golden regions (see the table by source of `--compare`).
- A parameter picked on a few sessions sits just past the nearest counter-example in *those* sessions: `min_span_seconds` picked on two sessions whose shortest song is 82 s drops a 57 s song in the third.

The first search (three golden sessions, 61 songs; December 2026; 10,632 candidates over the 13 parameters of steps 1 to 5) kept every default:

- The best candidate over all three sessions had region F 0.90 against 0.79. Chosen on two sessions and scored on the third, the same search (5000 random candidates, run twice) gave 0.80 and 0.86, missed a song both times, and lost boundary F within 10 s (0.72 against 0.78).
- No search found more songs well on the sessions left out. The defaults have a proposal at IoU 0.8 or better for 51 of the 61; the parameters chosen in the folds had one for 42 to 51.
- What the parameters can't fix: two pairs of songs with under 8 s of quiet between them (or none, only the drums pausing) come out glued, and songs with a drum break of 14 s or more inside a span over 7 minutes come out split. In these sessions the shortest pauses between songs are shorter than the longest stops inside songs: 5 s against 7.5 s in the combined level, 8.5 s against 60 s on the drums. So no gap length separates them.
- The extra proposals are mostly real playing that isn't a song. Raising `min_span_seconds` removes the short ones and, past 57 s, a song.

### What is measured

The module docstring of `evaluate.py` is the precise definition; in short, with `G` the session's golden regions (every region that isn't rejected), `R` its rejected ones and `P` the proposals:

- **Boundaries**, within ±5 s and ±10 s, starts and ends separately: predicted and golden times are paired one to one, no further apart than the tolerance (inclusive), as many pairs as possible. Precision = pairs / |P|, recall = pairs / |G|, F their harmonic mean. `both` adds the start and end counts up.
- **Region matching**: pairs with IoU ≥ 0.5, taken best first, each region in at most one pair. Precision, recall and F as above; also the mean IoU and the mean start and end error of the pairs.
- **Each golden region** is one of: `matched`; `split` (two or more proposals lie at least half inside it); `glued` (at least half of it lies inside a proposal that also holds at least half of another golden region); `missed` (anything else, including a song found with hopeless bounds).
- **Each proposal** is one of: `matched`; `glued` (holds at least half of two or more golden regions); `fragment` (at least half inside one golden region); `invented_rejected` (IoU ≥ 0.5 with a rejected region: the pipeline proposed what a person judged not a song); `misbounded` (overlaps a golden region, none of the above); `invented` (overlaps no golden region).
- The kinds are checked in that order, so the counts add up to |G| and |P|. Matched comes first: a proposal that swallows a long and a short song can still match the long one, and then only the short one counts as glued.
- A ratio with nothing in its denominator is `null` in the file and "n/a" on screen (precision with no proposals, recall with no golden regions).
- **Totals** add the counts up over the sessions and compute the ratios from the sums, so a session with many songs weighs more.

### Song identification

Nothing identifies songs yet, so those metrics read "n/a". The interface is in place: an identifier implements `evaluate.SongIdentifier` (`fit(training_sessions, session_root)`, `identify(blind_session, regions) -> [Guess(song_id | None, confidence)]`) and is registered with `evaluate.register_identifier(name, factory)`. The harness enforces leave-one-session-out itself: for each tested session it builds a new identifier, fits it on every other session of the truth, and shows it the tested session without regions or songs (`BlindSession`). It reports top-1 accuracy, the same over songs that occur in the training sessions, and coverage and accuracy per confidence threshold 0.0 … 0.9; once over the predicted bounds of the matched regions, once over the golden bounds (the identifier apart from the segmentation).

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
- `test_evaluate.py`: the evaluation harness: every metric count on hand-built regions, the truth file round trip, the database loader issuing only SELECTs (against a fake connection), the recording store, feature cache hits and invalidation, whole runs, the command line and the comparison by region source on synthetic envelopes, and one run on the encoded session of `test_pipeline.py` (segmentation step and whole job giving the same regions).
- `test_tune.py`: the parameter search on synthetic envelopes: grid and random candidates, a missed song ruling a candidate out, ties keeping the baseline, leave-one-session-out choosing per fold and showing a choice that fails on the session left out, and the command line.

## Not done yet (extension points)

- **Embeddings and song identification** (CLAP or OpenL3, into `embeddings`, then matching against confirmed regions' `song_id`). Like the beat map, embed windows across the session rather than per region, so a region's song guess is also a read. Register new job types in `jobs.HANDLERS`.
- **Tagging review queue.** It belongs in the backend and player; it only needs `regions.confidence`, which this worker already writes.
