"""Job handlers: `analyze-session` and `region-tempo`.

region-tempo {"regionId": N} is enqueued by the backend when a person draws a
region or moves its bounds (e.g. a split), and by `npm run analyze -- --tempo`
for regions that have none. It redoes step 3 below for that one region.

analyze-session {"sessionId": N} is enqueued by the backend after an upload
(priority 10) and by the backfill (priority 0). It is idempotent: every
result is an upsert, and auto regions are replaced, so re-running a session
is always safe.

Steps, each committed on its own so a retry after a crash doesn't lose
finished work for nothing (it is recomputed anyway, but the player can show
peaks before tempo is done):
 1. per track, one decode: both peak resolutions -> analysis rows, and a
    loudness envelope kept in memory for step 2;
 2. song segmentation -> auto regions (unreviewed ones replaced);
 3. tempo + beats for each new auto region;
 4. an `analysis-run` row marking the session done.

Extension points (TODO, out of scope for now):
 - embeddings per region window (CLAP / OpenL3) into `embeddings`, then song
   identification against confirmed regions (regions.song_id) - add a step
   after 3, or a separate `embed-region` job type enqueued from here so the
   heavy model runs in its own pod;
 - the tagging review queue (low-confidence regions first) lives in the
   backend/player and only needs regions.confidence, written here.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import segment as seg
from . import tempo as tempo_mod
from .audio import Interrupted
from .db import Job, Store, Track
from .features import FRAME_SECONDS, TrackFeatures, analyse_track
from .peaks import encode_dat

log = logging.getLogger(__name__)

# Bump when an algorithm changes in a way that should invalidate stored results.
PEAKS_VERSION = 1
TEMPO_VERSION = 1
# 2: over-long spans re-split on the drums
RUN_VERSION = 2


@dataclass
class Context:
    store: Store
    session_root: Path
    should_stop: Callable[[], bool] = lambda: False
    segment_params: seg.Params = field(default_factory=seg.Params)
    tempo_max_seconds: float = tempo_mod.MAX_SECONDS

    def checkpoint(self) -> None:
        """Between units of work: stop if asked, and keep the job lock fresh."""
        if self.should_stop():
            raise Interrupted()
        self.store.heartbeat()


def analyze_session(ctx: Context, session_id: int) -> dict[str, Any]:
    started = time.monotonic()
    store = ctx.store
    session = store.get_session(session_id)
    if session is None:
        raise ValueError(f"session {session_id} not found")
    folder = ctx.session_root / session.folder
    tracks = store.get_tracks(session_id)

    # 1. peaks + loudness, one decode per track
    features: dict[int, TrackFeatures] = {}
    missing: list[str] = []
    for track in tracks:
        ctx.checkpoint()
        path = folder / track.file
        if not path.is_file():
            # A data problem a retry won't fix: carry on with the other tracks
            # and say so in the analysis-run row.
            log.warning("session %d: track file missing: %s", session_id, path)
            missing.append(track.file)
            continue
        t0 = time.monotonic()
        f = analyse_track(path, should_stop=ctx.should_stop)
        features[track.id] = f
        for kind, peaks in f.peaks.items():
            store.upsert_analysis(
                session_id=session_id, track_id=track.id, region_id=None, kind=kind, version=PEAKS_VERSION,
                data={"sampleRate": peaks.sample_rate, "samplesPerPixel": peaks.samples_per_pixel,
                      "length": peaks.length},
                blob=encode_dat(peaks),
            )
        log.info("session %d: track %s (%.0f s audio) analysed in %.1f s",
                 session_id, track.file, f.duration, time.monotonic() - t0)

    # 2. segmentation
    ctx.checkpoint()
    analysed = [t for t in tracks if t.id in features]
    weights = seg.track_weights([t.name for t in analysed], ctx.segment_params.drum_weight)
    levels = seg.combine_levels([features[t.id].rms for t in analysed], weights)
    params = ctx.segment_params
    if params.frame_seconds != FRAME_SECONDS:
        raise ValueError("segment params frame_seconds must match the feature frame")
    drums = [t for t in analysed if seg.is_drum_track(t.name)]
    drum_levels = seg.combine_levels([features[t.id].rms for t in drums], [1.0] * len(drums)) if drums else None
    spans = seg.segment(levels, store.get_markers(session_id), params, drum_levels)
    regions = store.replace_auto_regions(session_id, spans)
    log.info("session %d: %d song spans found, %d new auto regions", session_id, len(spans), len(regions))

    # 3. tempo per new region, on the drums if we know which tracks they are
    paths = tempo_paths(folder, analysed)
    for region in regions:
        ctx.checkpoint()
        save_tempo(store, session_id, region.id, measure_tempo(ctx, paths, region.start, region.end))

    # 4. done marker
    summary: dict[str, Any] = {
        "version": RUN_VERSION,
        "regions": len(regions),
        "tracks": len(analysed),
        "seconds": round(time.monotonic() - started, 1),
    }
    if missing:
        summary["missing"] = missing
    store.upsert_analysis(session_id=session_id, track_id=None, region_id=None,
                          kind="analysis-run", version=RUN_VERSION, data=summary)
    return summary


def tempo_paths(folder: Path, tracks: list[Track]) -> list[Path]:
    """The files to track the beat on: the drums if we know which tracks they are, else everything."""
    drums = [t for t in tracks if seg.is_drum_track(t.name)]
    return [folder / t.file for t in (drums or tracks)]


def measure_tempo(ctx: Context, paths: list[Path], start: float, end: float) -> tempo_mod.Tempo:
    return tempo_mod.region_tempo(paths, start, end, max_seconds=ctx.tempo_max_seconds, should_stop=ctx.should_stop)


def save_tempo(store: Store, session_id: int, region_id: int, t: tempo_mod.Tempo) -> None:
    store.upsert_analysis(
        session_id=session_id, track_id=None, region_id=region_id, kind="tempo", version=TEMPO_VERSION,
        data={"bpm": t.bpm, "beats": t.beats, "algorithm": tempo_mod.ALGORITHM},
    )


# How often region_tempo starts over when the region moves while it measures.
REGION_TEMPO_ATTEMPTS = 3


def region_tempo(ctx: Context, region_id: int) -> dict[str, Any]:
    store = ctx.store
    for _ in range(REGION_TEMPO_ATTEMPTS):
        region = store.get_region(region_id)
        if region is None:
            # deleted (e.g. merged away) since it was queued: nothing to do
            return {"regionId": region_id, "skipped": "region deleted"}
        session = store.get_session(region.session_id)
        if session is None:
            raise ValueError(f"session {region.session_id} not found")
        folder = ctx.session_root / session.folder
        tracks = [t for t in store.get_tracks(session.id) if (folder / t.file).is_file()]
        if not tracks:
            raise ValueError(f"session {session.id}: no track files in {folder}")
        ctx.checkpoint()
        t = measure_tempo(ctx, tempo_paths(folder, tracks), region.start, region.end)
        # The backend doesn't queue another job for an edit made while this one
        # runs (same dedupe key), so measure again if the bounds moved meanwhile.
        now = store.get_region(region_id)
        if now is None:
            return {"regionId": region_id, "skipped": "region deleted"}
        if (now.start, now.end) != (region.start, region.end):
            log.info("region %d moved while measuring its tempo, measuring again", region_id)
            continue
        save_tempo(store, session.id, region_id, t)
        return {"regionId": region_id, "bpm": t.bpm}
    raise RuntimeError(f"region {region_id} kept moving while its tempo was measured")


def handle_region_tempo(ctx: Context, job: Job) -> dict[str, Any]:
    region_id = job.payload.get("regionId")
    if not isinstance(region_id, int):
        raise ValueError(f"bad payload {job.payload!r}: want {{\"regionId\": int}}")
    return region_tempo(ctx, region_id)


def handle_analyze_session(ctx: Context, job: Job) -> dict[str, Any]:
    session_id = job.payload.get("sessionId")
    if not isinstance(session_id, int):
        raise ValueError(f"bad payload {job.payload!r}: want {{\"sessionId\": int}}")
    return analyze_session(ctx, session_id)


Handler = Callable[[Context, Job], dict[str, Any]]

# job type -> handler. The worker claims only these types.
HANDLERS: dict[str, Handler] = {
    "analyze-session": handle_analyze_session,
    "region-tempo": handle_region_tempo,
}
