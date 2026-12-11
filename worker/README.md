# livetrak analysis worker

A Python worker that analyses rehearsal sessions. It takes jobs from the backend's Postgres job queue and writes its results back to the same database:

- **Waveform peaks** for every track. They use BBC audiowaveform's v2 8-bit format and match the old TypeScript peaks worker byte for byte.
- **Song regions**: it finds the takes in a long recording and proposes them as `auto` regions with a confidence for a person to confirm.
- **The session beat map**: every beat in the session, tracked once with librosa. A region's tempo is read off it by the backend, so editing a region needs no job.
- **Song suggestions**: for each region nobody has named yet, the song it sounds like (from the takes people tagged), or the other unnamed regions it repeats. Stored for a person to accept; the worker never names a region itself.

The schema belongs to the backend (`backend/src/db/migrations/`), and so does the queue protocol (`backend/src/db/jobs.ts`). `livetrak_worker/db.py` mirrors that SQL, so change the two together.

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
5. **Queues `identify-session`** for the session (priority 5), once everything above is stored. A failed analysis queues nothing.

If a step raises, the job is failed with the error text and retried with backoff (`60 s × attempts`, up to `max_attempts`). A missing track file doesn't fail the job: the track is skipped and listed under `missing` in the `analysis-run` row.

## Job: `identify-session` `{"sessionId": N}`

Stores the session's fingerprints and a song suggestion for each of its open regions (`identify_job.py`). The dedupe key is `identify-session:N`. It is queued:

- by `analyze-session` when it finishes (priority 5);
- by the backend when a label changes (priority 5, 30 s later, so a burst of edits is one job): for the edited session, and, when a take appeared, changed or went away, for every session that has an open region. Only sessions whose fingerprints are already stored are queued this way, so an edit never starts fingerprinting the archive;
- by hand: `node dist/cli/identify.js` in the backend (priority 0; see the backend README).

Nothing queues it at startup or in a migration.

1. **Fingerprints.** One `chroma` vector (156 numbers) per 10 s window every 5 s of the pitched mix, over the whole session, not per region. Computed from the audio once and stored as one `session_fingerprints` row; later runs reuse the row while the fingerprint's version, the window parameters and the mixed files (name and size) are the same. Alongside: each window's level, whether it is silent, and each mixed track's own level in it.
2. **Suggestions.** An *open* region is one that isn't rejected and has no song a person confirmed. For each, `identify.identify_region` (`chroma-knn`, k = 5) votes among the *takes*: the regions a person confirmed with a song, in every session whose fingerprints are stored and current, this session included. An open region is not a take, so it never votes for itself; a take of the same session that overlaps it in time is left out for that region. One `region_suggestions` row per open region replaces the session's previous ones: the best song (null with no takes to compare with, or no windows that aren't silent), the confidence as measured, the three best songs with their scores (the guess first), the evidence below, and the bounds it was computed for.
3. **Queues `group-unnamed`** (priority -1, 30 s later).

The job never writes to `regions`. A region's song, bounds and confirmation are a person's; `tests/test_identify_job.py` holds that for confirmed, unconfirmed and rejected regions.

**Known or not** is not stored as a verdict. The row has the raw `confidence` and the threshold in force (`min_confidence`); a suggestion counts as a known song when `song_id is not null and confidence >= min_confidence`. The thresholds are named constants in `thresholds.py` (`KNOWN_MIN_CONFIDENCE = 0.984`, `GROUP_MIN_SIMILARITY = 0.973`, `THRESHOLDS_VERSION = 1`), overridable with `IDENTIFY_MIN_CONFIDENCE` and `GROUP_MIN_SIMILARITY`. Both were chosen on the three sessions they were scored on, so expect them to move; since the raw confidence is stored, moving the first needs no audio (the next run of the job rewrites the rows).

**A known song is a suggestion and no more.** The confidence says the region is harmonically close to takes of that song, not that it is a take: on the local truth, four of five unlabelled proposals that scored like takes (0.987 to 0.990) were the band talking a part through, playing around the riff, one guitar alone, and a jam. So each suggestion stores `evidence`, cheap to compute and enough to tell those apart later without the audio:

| field | |
|---|---|
| `windows` | windows of the region that aren't silent |
| `voteShare` | share of the windows' votes that the guessed song got |
| `windowShare` | share of the windows whose own best song is the guessed one |
| `drumsShare` | share of the region inside the beat map's playing stretches, i.e. where the drums play; null with no beat map, or one not tracked on drum tracks |
| `tracks` | per mixed file: `levelDb` (median of the track's level over the region's windows), `loudDb` (90th percentile of the same over the session), `active` (within 12 dB of it) |
| `pitchedActive`, `pitchedTotal` | how many of those tracks are active |

No rule is built on it. Measured leave-one-session-out on that truth (62 takes, 15 unlabelled proposals, 6 of which score at or above 0.984):

| rule | takes kept (of 62) | high-confidence non-takes kept (of 6) |
|---|---|---|
| none | 62 | 6 |
| drums over at least 30% | 62 | 5 |
| 50% | 61 | 5 |
| 70% | 59 | 4 |
| 90% | 51 | 1 |

Only the lone guitar (no drums at all, 2 of 6 pitched tracks active) separates for free; the jam has drums throughout, and takes themselves go down to drums over half the region. Requiring two active pitched tracks as well removes one more non-take and one take. It is evidence for a person, shown next to the suggestion, and for a later rule with more sessions behind it.

**Order of runs.** The job gives up its dedupe key before it reads anything, so a label that changes while it runs queues a new job rather than being missed. Each row carries the time its takes were read (`training_as_of`); of two runs over the same session, the one that read later wins whichever finishes last. A region or song deleted during the run is skipped.

## Job: `group-unnamed` `{}`

One global job (dedupe key `group-unnamed`): every open region whose suggestion is not a known song, in all sessions, is clustered by `grouping.set_similarity` (average linkage, `GROUP_MIN_SIMILARITY`). Clusters of two or more get a number in `region_suggestions.group_id`; the rest get null. It reads stored fingerprints only, never audio.

The whole grouping is recomputed each time rather than patched, because average linkage has no local update and the input is small (unnamed regions only). To keep the numbers steady, a cluster keeps the id most of its members had before; when two clusters claim the same id, the one with more of its old members keeps it; new clusters draw from the sequence `region_group_ids`, so a number is never reused. An id is therefore stable while a group's membership mostly is, which is what a link in the player needs; it is not a permanent name. Naming a group (in the backend) turns its regions into takes, and they leave the grouping on the next run.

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
| `session_fingerprints` | one per session and `kind` (`chroma`) | `version`, `params` (window parameters), `source` (mixed files: name, size), `dimensions`, `window_count`, and four packed little-endian arrays: `vectors` (float32, windows × dimensions), `level_db` (float32 per window), `valid` (one byte per window: not silent), `track_level_db` (float32, windows × files) |
| `region_suggestions` | one per open region | `song_id` or null, `confidence`, `min_confidence`, `candidates` (`[{"songId", "score"}]`, best first, the guess included), `window_count`, `evidence`, `start_seconds`, `end_seconds` (the bounds it was computed for), `group_id`, `grouped_at`, `identifier`, `identifier_version`, `thresholds_version`, `training_as_of`, `computed_at` |

`analysis` rows are upserted on `(kind, session_id, track_id, region_id)`; that unique constraint has NULLS NOT DISTINCT. Each step's `version` constant is in `jobs.py`; bump it when an algorithm changes. A `beats` row of version 1 was tracked at the quarter note in 23 ms steps; the backend reads both, and a session gets a version 2 map when it is analysed again.

Fingerprints are one row per session, packed, rather than one pgvector row per window: every reader wants a whole session at once (the vote and the set similarity are numpy over all its windows), nothing ranks windows in SQL, and the bytes are the float32 values exactly. A 2.5 h session is about 1,800 windows: 1.1 MB of vectors in one row (0.45 MB per session hour, plus 4 bytes per window and mixed file for the levels), against 1,800 rows and their index. There is no vector index; at this size a full scan in numpy takes milliseconds. Bumping `ChromaFingerprint.version` or changing the window parameters makes every stored row stale: each session is fingerprinted again from the audio the next time its job runs, and until then its takes don't vote.

On a re-run, the worker deletes only the session's auto regions that nobody has confirmed, tagged with a song, or attached a mix or note to: `source='auto' AND confirmed_at IS NULL AND song_id IS NULL`, and no row in `mixes` or `notes` points at it. The worker then inserts the new proposals, skipping any that overlap a region that remains (manual or confirmed).

Regions a person rejected as "not a song" (`rejected_at` set; the player hides them) are never deleted, and a proposal that is the same span again is skipped: one whose start and end are both within 5 s of a rejected region's (`segment.REJECTED_TOLERANCE_SECONDS`). A rejected region doesn't block other proposals that overlap it, since it isn't shown: a span with different bounds is a new proposal.

## Re-running a session

From the worker page (`#/admin/jobs`, admins): a button per session, and runs
over all unanalysed or outdated sessions; it also releases held jobs
(`run_after = 'infinity'`), holds queued ones, retries failed ones. The same
by hand:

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
| `--identifier NAME` | score a song identifier: `chroma-knn`, `chroma-centroid`, `chroma-ki-knn`, `mfcc-knn`, `clap-knn`, `clap-centroid`; `chroma-knn-stored` is `chroma-knn` through the job (fingerprints packed, stored and read back, suggestions written by the job, in an in-memory store) and must score the same |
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

An identifier implements `evaluate.SongIdentifier` (`fit(training_sessions, session_root)`, `identify(blind_session, regions) -> [Guess(song_id | None, confidence)]`) and is registered with `evaluate.register_identifier(name, factory)`. The ones over window fingerprints are in `identify.py` (next section); the command line registers them, and without `--identifier` the song metrics read "n/a". The harness enforces leave-one-session-out itself: for each tested session it builds a new identifier, fits it on every other session of the truth, and shows it the tested session without regions or songs (`BlindSession`). It reports top-1 accuracy, the same over songs that occur in the training sessions, and coverage and accuracy per confidence threshold 0.0 … 0.9; once over the predicted bounds of the matched regions, once over the golden bounds (the identifier apart from the segmentation).

## Song identification: fingerprints, identifiers, grouping

The first slice of song identification: which fingerprint and which voting rule recognise a song from the takes of it that people tagged in earlier sessions, measured by the harness. The `identify-session` job above runs the choice it ends on (`chroma`, `knn`) and stores the result; the rest stays for the comparison.

| module | |
|---|---|
| `windows.py` | A session's audio as fixed-hop windows over the whole session timeline (not per region), one embedding each, cached per session, fingerprint and parameters. |
| `fingerprints.py` | The fingerprints, and the CLAP model file: where it comes from and how it is verified. |
| `identify.py` | Nearest-neighbour and centroid voting over the windows; the identifiers registered with the harness. |
| `grouping.py` | Grouping regions that are takes of the same song without knowing the song. |
| `identify_report.py` | The comparison: every table below. |
| `identify_job.py`, `thresholds.py` | The jobs, and the two thresholds they use. |

### Window features

Window `i` of a session starts at `i × hop` seconds from the session start and is `window` seconds long (default 10 s every 5 s). What is embedded is one mono mix of some of the tracks, decoded by ffmpeg at the fingerprint's sample rate and streamed hop by hop, so memory is one window per track however long the session:

- `mix="pitched"` (default): every track that is neither a drum track (the names of step 2.1) nor the aux input: guitars, bass, vocals.
- `mix="all"`: the drums too.
- The aux input (`aux`, `pc`, `playback`, `click` in the track name) is never in the mix: it is the original recording being played along to, not the band.

A window whose mix is quieter than −50 dB re full scale is skipped (no embedding). In the three golden sessions the mix sits at −60 dB or lower when nobody plays and above −46 dB inside every golden region: no window inside a golden region is skipped, and about a quarter of all windows are.

A region's windows are the ones wholly inside it (`SessionWindows.inside`), so moving a region's bounds needs no audio. `embed_session` keeps a session's windows under the harness's cache directory (`<cache>/<session folder>/windows-<fingerprint>-<hash>.npz`), keyed by the track files (name, size, modification time), the fingerprint and its version, and the window parameters.

### Fingerprints

| name | numbers per window | what it is |
|---|---|---|
| `chroma` | 156 | librosa's CQT chroma (93 ms frames at 22.05 kHz). Two parts, each of length 1: the mean chroma (12: which notes sound), and the mean of `chroma[i, t] × chroma[j, t + 0.5 s]` (144: which notes follow which, so chord changes and riffs). No model. |
| `chroma-ki` | 78 | The same made independent of key: the magnitudes of the Fourier transform along the roll that a transposition is. A transposed take gives the same vector; a different song is told apart less well than by `chroma`. |
| `mfcc` | 38 | Mean and deviation of MFCCs 1..19: timbre. A reference point: what it gets right, it gets right by sound, not by song. |
| `clap` | 512 | CLAP audio embeddings: LAION's `larger_clap_music_and_speech` as exported to ONNX by Xenova, run with onnxruntime on the CPU. A window is exactly the model's 10 s input. |

### The CLAP model

The model is not in the repository or the image, and onnxruntime is not a runtime dependency: it is the `clap` extra, locked in `requirements-dev.txt` only (see "Development and tests").

- **Where from**: `https://huggingface.co/Xenova/larger_clap_music_and_speech`, file `onnx/audio_model.onnx`, at the pinned revision `e9fd5ac1dbf3280936a7fc3ec8a020453ff184db`.
- **Where to**: `$LIVETRAK_MODEL_DIR`, or `~/.cache/livetrak-worker/models`, in `larger_clap_music_and_speech-e9fd5ac1dbf3/audio_model.onnx`. `python -m livetrak_worker.fingerprints --download-clap` fetches it; `--verify-clap` checks the file that is there.
- **Verified before every load**: 281,749,092 bytes, SHA-256 `3ecc72d27740e2a09ced20cf22fd6244122e5e506008763a0f368b3b4ff6eac8` (`fingerprints.verify_model`). Any other file is refused with `ModelError`; a download that doesn't verify is deleted.
- **Graph**: input `input_features` (batch, 1, 1001, 64) float32, output `audio_embeds` (batch, 512), not scaled to length 1.
- **Input features** (`fingerprints.clap_features`) reimplement transformers' `ClapFeatureExtractor` for this model's `preprocessor_config.json` (same revision) in numpy: 48 kHz; power spectrum from a periodic Hann window of 1024 with hop 480, frames centred with reflect padding; 64 mel bands from 50 Hz to 14 kHz on the Slaney scale with Slaney normalisation (that is what `truncation: "rand_trunc"` selects; `"fusion"` would use HTK filters and four stacked mels); `10 × log10(max(x, 1e-10))`, no range clipping. Shorter input is repeated a whole number of times and zero-padded to 10 s (`padding: "repeatpad"`). Longer input is refused: the reference crops it at random, and a fingerprint must not depend on chance.
- **Validated against the reference** (transformers 5.27.0, in a throwaway environment outside the repo; transformers and torch are not dependencies): on eight windows (four of real audio, two short ones for the padding, noise, near silence) the features differ from `ClapFeatureExtractor`'s by at most 7.6e-6 dB, the mel filters by 0, and the model's embeddings of the two have cosine 1.000000 (0.99999988 at worst). `test_identify.py` checks the same recipe against librosa's mel spectrogram, which needs neither.

### Identifiers

Training windows are those of the other sessions' confirmed, song-tagged, not rejected regions, as the harness hands them over (leave one session out).

- **`knn`**: each window of the region looks up its `k` most similar training windows (cosine) and gives each one's song a vote weighted by the similarity. The region's score for a song is the mean of its windows' votes; its guess is the best song.
- **`centroid`**: each song is one vector, the mean of its training windows; a window's score for a song is its cosine to that.
- **Confidence**: the median, over the region's windows, of the window's best cosine to a training window of the guessed song. It measures closeness to something known rather than the winner's lead: a jam's windows all vote for some song. Below `Method.min_confidence` the answer is "unknown" (`Guess(None, confidence)`); the registered identifiers always name a song (threshold 0) so that the harness's own table is complete.
- **Index**: brute force, one matrix product per region against all training windows (about 1,750 windows of 156 numbers here: well under a millisecond per window). An approximate index (pgvector HNSW, FAISS) is only worth it past a few hundred thousand windows; it would want unit-length vectors and the cosine or inner-product metric, which is what `identify.Index` holds.

Registered with the harness (`identify.METHODS`; `evaluate`'s command line registers them): `chroma-knn`, `chroma-centroid`, `chroma-ki-knn`, `mfcc-knn`, `clap-knn`, `clap-centroid`.

```sh
.venv/bin/python -m livetrak_worker.evaluate --truth truth.json --session-root ~/livetrak-sessions --identifier chroma-knn
```

The harness's coverage table steps the confidence by 0.1, which is too coarse for cosines that all lie above 0.9; the thresholds that matter are in the comparison's own tables.

### Running the comparison

```sh
.venv/bin/python -m livetrak_worker.identify_report --truth truth.json --session-root ~/livetrak-sessions \
    --out-dir eval-results/phase4a
.venv/bin/python -m livetrak_worker.identify_report --truth truth.json --session-root ~/livetrak-sessions \
    --cost clap --session FOLDER --threads 2
```

The first writes `identify-report.json` (every region's answer) and `identify-report.md` (the tables) for every configuration in `identify_report.CONFIGS` (`--only NAME ...` for some). It reads the truth file and the audio only. The first run embeds every session with every fingerprint (minutes; the `clap` rows need the model); later runs take seconds. `--cost` embeds one session without the cache in a process of its own and prints what it took.

What is asked, leave one session out: every golden region (`known` if its song has a take in the other sessions, `unseen` if not), the rejected regions, and the segmenter's proposals that overlap no golden region (`invented`: mostly jams; those inside a rejected region are left out, since that audio is already asked about).

### Results (three golden sessions, December 2026)

61 confirmed takes of 10 songs; takes per song 20, 9, 8, 6, 5, 5, 5, 1, 1, 1. Five songs have takes in two or more sessions (three of them in all three); five occur in one session only. So 44 of the 61 regions are of a known song when their session is held out, and 17 are unseen. 3 rejected regions, 15 invented proposals.

**Identification.** Golden bounds, known songs. 10 s windows every 5 s and the pitched mix unless said otherwise.

| configuration | fold 1 (21) | fold 2 (17) | fold 3 (6) | top-1 of 44 | top-3 | windows right |
|---|---|---|---|---|---|---|
| chroma, knn k=5 | 100% | 100% | 100% | **100%** | 100% | 90% |
| chroma, knn k=1 | 100% | 100% | 100% | 100% | 100% | 88% |
| chroma, knn k=15 | 100% | 100% | 100% | 100% | 100% | 88% |
| chroma, centroid | 100% | 94% | 100% | 98% | 98% | 77% |
| chroma, knn k=5, with drums | 100% | 100% | 100% | 100% | 100% | 88% |
| chroma, knn k=5, 20 s / 10 s | 100% | 94% | 100% | 98% | 100% | 93% |
| chroma, knn k=5, 5 s / 2.5 s | 100% | 100% | 100% | 100% | 100% | 84% |
| chroma-ki, knn k=5 | 71% | 82% | 100% | 80% | 98% | 53% |
| mfcc, knn k=5 | 67% | 53% | 67% | 61% | 89% | 42% |
| mfcc, knn k=5, with drums | 81% | 59% | 67% | 70% | 91% | 45% |
| clap, knn k=5 | 81% | 94% | 50% | 82% | 98% | 60% |
| clap, knn k=1 | 90% | 94% | 50% | 86% | 98% | 61% |
| clap, knn k=15 | 71% | 94% | 50% | 77% | 98% | 60% |
| clap, centroid | 57% | 71% | 50% | 61% | 91% | 50% |
| clap, knn k=1, centred | 81% | 88% | 50% | 80% | 98% | 58% |
| clap, knn k=1, with drums | 90% | 88% | 100% | 91% | 100% | 64% |

"Windows right" is the share of single windows inside those regions whose own label is the region's song. Through the harness (`--identifier chroma-knn`) the same identifier is right for 39 of 39 known songs over the predicted bounds of the matched regions, and the segmentation metrics are those of the baseline.

**Open set**: can the confidence tell a known song from what is not one? The threshold is the one that keeps 95% of the known regions; the other columns are the share of each kind that falls below it (flagged "unknown"). "Held out" chooses the threshold on two folds and applies it to the third.

| configuration | AUC | unseen songs flagged (17) | invented flagged (15) | rejected flagged (3) | held out: known kept | unseen | invented |
|---|---|---|---|---|---|---|---|
| chroma, knn k=5 | 0.93 | 82% | 53% | 3 of 3 | 89% | 76% | 53% |
| chroma, centroid | 0.91 | 82% | 47% | 3 of 3 | 75% | 59% | 67% |
| chroma, knn k=5, with drums | 0.94 | 76% | 53% | 3 of 3 | 93% | 65% | 67% |
| chroma, knn k=5, 20 s / 10 s | 0.95 | 88% | 60% | 3 of 3 | 93% | 59% | 60% |
| chroma, knn k=5, 5 s / 2.5 s | 0.93 | 88% | 67% | 3 of 3 | 91% | 82% | 53% |
| chroma-ki, knn k=5 | 0.84 | 35% | 33% | 3 of 3 | 82% | 41% | 33% |
| mfcc, knn k=5 | 0.68 | 0% | 13% | 1 of 3 | 84% | 0% | 20% |
| clap, knn k=1 | 0.89 | 29% | 60% | 2 of 3 | 91% | 12% | 47% |
| clap, centroid | 0.92 | 24% | 73% | 3 of 3 | 86% | 0% | 53% |
| clap, knn k=1, with drums | 0.94 | 0% | 33% | 0 of 3 | 91% | 0% | 27% |

For chroma knn the confidences are, 5th percentile / median / 95th: known 0.985 / 0.992 / 0.995, unseen songs 0.974 / 0.981 / 0.990, invented 0.953 / 0.984 / 0.991, rejected 0.936 / 0.949 / 0.969. The winner's share of the votes separates worse than the closeness (AUC 0.82 against 0.93), and so does the mean in place of the median (unseen flagged 47% against 82%).

So identification names the known songs but only half removes the jam proposals: about half of the invented proposals are as close to a known song as its real takes are. Whether those are jams on a song's chords, or takes that nobody tagged, the numbers cannot say; a person has to listen to them.

**Boundaries.** Pairs of golden regions at most 20 s apart, both songs known when held out: 23 pairs, of which only 3 are two different songs; 20 are the same song played twice (3 of those inside one proposal).

| | chroma knn | clap knn k=1 |
|---|---|---|
| different songs: window labels change within 5 s of the gap | 2 of 3 | 1 of 3 |
| ... within 10 s | 2 of 3 | 1 of 3 |
| ... and both songs named right | 3 of 3 | 2 of 3 |
| same song twice: a restart found within 5 s of the gap | 5 of 20 | 3 of 20 |
| ... within 10 s | 6 of 20 | 5 of 20 |

A song's label cannot change between two takes of the same song, which is what nearly all back-to-back pairs in these sessions are. The restart test looks for the place where the most similar training window jumps from late in its take back to early (`identify.matched_positions`); songs repeat their own sections too much for that to work as it is.

**PC aux.** 9 golden regions have signal on the aux input for a quarter of their length or more; 6 of them are of a known song. They are identified (chroma: 6 of 6) but look *less* like the other takes, not more: 83% of their windows are right against 90% for the other 38, median confidence 0.988 against 0.993; with CLAP 4 of 6 are right against 84% of the others. Six regions is too few to say why.

**Grouping** (takes of a song that nobody has named yet). Every region is compared with every other, and the regions are clustered by average linkage down to a similarity threshold. Two tests: every label hidden at once (61 takes and the 18 regions that are no song; pair precision and recall against the true songs), and one song hidden at a time (each of the five songs with takes in two or more sessions, pooled with what is truly unknown: the invented proposals, the rejected regions and the takes of the five songs that occur in one session only).

At the threshold with the best pair F for each (set similarity, not centred):

| fingerprint | threshold | pair precision | recall | F | ARI | cross-session pairs found | same-session | hidden song: takes in its group | purity of that group | jams joining a song's group (of 18) |
|---|---|---|---|---|---|---|---|---|---|---|
| chroma | 0.973 | 84% | 94% | 0.88 | 0.87 | 91% | 96% | 98% | 91% | 3.6 |
| chroma, with drums | 0.980 | 90% | 89% | 0.89 | 0.88 | 90% | 87% | 95% | 98% | 1.2 |
| chroma-ki | 0.972 | 71% | 89% | 0.79 | 0.76 | 87% | 91% | 80% | 78% | 6.2 |
| mfcc | 0.988 | 40% | 32% | 0.36 | 0.29 | 9% | 55% | 57% | 62% | 2.0 |
| clap | 0.894 | 47% | 48% | 0.47 | 0.42 | 17% | 79% | 73% | 80% | 5.4 |
| clap, with drums | 0.894 | 70% | 44% | 0.54 | 0.50 | 26% | 62% | 70% | 89% | 1.2 |

How chroma moves with the threshold:

| threshold | pair precision | recall | F | groups | hidden song: takes in its group | purity | groups of jams only (pairs) | jams joining a song's group |
|---|---|---|---|---|---|---|---|---|
| 0.957 | 59% | 94% | 0.73 | 12 | 98% | 65% | 2.6 | 8.0 |
| 0.965 | 69% | 94% | 0.79 | 15 | 98% | 80% | 2.6 | 6.8 |
| 0.973 | 84% | 94% | 0.88 | 19 | 98% | 91% | 2.8 | 3.6 |
| 0.981 | 92% | 61% | 0.74 | 30 | 82% | 97% | 1.0 | 0.2 |

- **Which similarity.** `set_similarity` (each window's best match in the other region, both ways) is the one to use: at its best threshold it has the same F as the mean vector (0.88 against 0.87) and keeps one more of the short takes (7 of the 8 takes under 100 s are in their song's group, against 6); false starts and partial takes are otherwise not harder than whole ones (long takes: 100%). Centring (taking the mean window off) helps neither with chroma (F 0.84).
- **Cross-session takes group as well as same-session ones with chroma, and not with CLAP or MFCC.** The median similarity of two takes of the same song is 0.984 in the same session and 0.982 across sessions, against 0.928 and 0.924 for two different songs. With CLAP, two takes of the same song from different sessions (0.890) are no closer than two *different* songs from the same session (0.888): it hears the day's sound before the song. That is also why its identification suffers.
- **Jams.** At the chroma threshold, of the 18 regions that are no song, 3 to 4 end up in a song's group and 5 to 6 pair up among themselves (never more than two together); the rest stay alone.
- **The threshold is fragile.** Chroma cosines are squeezed into 0.9 to 1, so the usable range is about 0.965 to 0.975, and it was chosen on the same regions it is scored on. Above it the groups fall apart quickly.

**Cost**, one 2.3 h session, pitched mix (6 track files), onnxruntime and BLAS held to 2 threads (the pod has 2 CPUs and 3 GiB), on an Apple M2 Pro; ffmpeg's decoding included:

| fingerprint | wall seconds per session hour | CPU seconds per session hour | peak memory | embeddings, float32, per session hour |
|---|---|---|---|---|
| chroma | 23 | 51 | 300 MB | 0.32 MB |
| mfcc | 9 | 38 | 236 MB | 0.08 MB |
| clap | 130 | 265 | 692 MB | 1.05 MB |

CLAP would fit the pod (a 2.5 h session in about five and a half minutes, 0.7 GiB); it is not left out for its cost. The model file is 282 MB and onnxruntime adds 75 MB to a linux/amd64 install.

### What to carry into the next slice

- **Fingerprint**: `chroma`, pitched mix, 10 s windows every 5 s. It names every known song in every fold, its windows are right 90% of the time on their own, it groups takes across sessions, and it needs no model. The drums add nothing to identification (88% of windows against 90%) and three more files to decode. 5 s and 20 s windows are within the noise of 10 s at region level; 10 s keeps window labels both local and mostly right.
- **Rule**: `knn`, k = 5 (k hardly matters; one centroid per song is worse at window level, 77%, and its threshold doesn't carry over to a held-out session). Confidence: the median best cosine. As an unknown threshold, 0.984 kept 95% of the known regions here (89% when chosen on the other sessions).
- **CLAP** is not carried: it is 9 to 18 points behind on known songs, flags few of the unseen songs (0 to 29%), and does not group across sessions. onnxruntime therefore stays out of the image.
- **Jam removal**: not by this alone. Use the confidence to order the review queue rather than to delete proposals.
- **Boundaries**: labels can cut two different songs apart (2 of 3 here) but not two takes of the same song, which is the common case. That needs something that follows the position in the song (alignment against a training take), not just its name.
- **Grouping**: set similarity over chroma windows, average linkage, threshold near 0.97, to be re-measured.

### How thin this is

Three sessions by one band in one room. Ten songs, five of which can be tested at all, and one song is a third of all takes. The third fold has 6 known regions. Every "100%" is 44 regions; one miss would be 98%. The open-set and grouping thresholds are chosen on the data they are scored on (the held-out columns show how much that flatters), on 15 invented proposals and 3 rejected regions. Every take matched in plain chroma, so no song here seems to be played in two keys, and nothing tests what chroma is weak at: a transposed take (that needs `chroma-ki`, which is otherwise worse) and two songs on the same chord progression. More golden sessions change this in two ways: more songs become "known" (each song needs a tagged take in one earlier session), and the thresholds can be chosen on sessions other than the ones they are tested on. Run `identify_report` again when they arrive.

## Environment

| variable | default | |
|---|---|---|
| `DATABASE_URL` | (required) | `postgres://...` |
| `SESSION_ROOT` | (required) | e.g. `/srv/BAIT`; `sessions.folder` is under it, `tracks.file` inside that |
| `WORKER_ID` | hostname | written to `jobs.locked_by` |
| `POLL_SECONDS` | 5 | sleep when the queue is empty |
| `LOCK_TIMEOUT_SECONDS` | 3600 | running jobs locked longer than this are requeued (their worker died) |
| `LOG_LEVEL` | INFO | |
| `IDENTIFY_MIN_CONFIDENCE` | 0.984 | a suggestion at or above this is a known song (`thresholds.py`) |
| `GROUP_MIN_SIMILARITY` | 0.973 | unnamed regions at least this similar are one group |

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
uv pip compile pyproject.toml --extra test --extra clap --index-url https://pypi.org/simple --exclude-newer 2026-11-26T00:00:00Z \
    --python-version 3.12 --generate-hashes --no-header -o requirements-dev.txt
```

The `clap` extra is onnxruntime, for the CLAP fingerprint of the identification comparison. It is in the development lock only: the image installs `requirements.txt`, which doesn't have it.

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
- `test_identify.py`: window features, fingerprints, identifiers and grouping on synthetic audio (chord loops written to wav files): the mix leaving out the aux input, silent windows skipped, the window cache, two loops told apart, a noisy take matched, a transposed take matched by the key-invariant chroma, "unknown" below the threshold, window labels changing where the song does, the identifiers through the harness and its command line, clustering and its scores, the comparison report end to end. For CLAP: the input features against librosa's mel spectrogram, the padding, and the model file's size and hash check refusing a wrong file. Nothing needs the model or the network; the one test that runs the model is skipped when the file is absent.
- `test_identify_job.py`: the two jobs on synthetic audio against an in-memory store: the stored fingerprints equal to the computed ones and reused on the next run, recomputed when a file or the version changes; a suggestion per open region equal to the in-memory identifier's; confirmed, unconfirmed and rejected regions left exactly as they were; a region never voting for itself; the evidence; the threshold stored with the raw confidence; an older run not overwriting a newer one; group numbers kept when membership shifts; and the stored identifier through the harness.
- `test_tune.py`: the parameter search on synthetic envelopes: grid and random candidates, a missed song ruling a candidate out, ties keeping the baseline, leave-one-session-out choosing per fold and showing a choice that fails on the session left out, and the command line.

## Not done yet (extension points)

- **Showing suggestions.** They are stored and served by the backend (`SessionRegion.suggestion`); the player doesn't show them yet.
- **Telling a take from playing around a song.** The evidence is stored; no rule uses it (see `identify-session` above).
- **Tagging review queue.** It belongs in the backend and player; it only needs `regions.confidence`, which this worker already writes.
