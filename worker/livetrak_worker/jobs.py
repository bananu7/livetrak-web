"""Job handlers. `analyze-session` is here; `identify-session` and
`group-unnamed` are in identify_job.py and registered at the bottom.

analyze-session {"sessionId": N} is enqueued by the backend after an upload
(priority 10) and by the backfill (priority 0). It is idempotent: every
result is an upsert, and auto regions are replaced, so re-running a session
is always safe.

Steps, each committed on its own so a retry after a crash doesn't lose
finished work for nothing (it is recomputed anyway, but the player can show
peaks before the beats are done):
 1. per track, one decode: both peak resolutions -> analysis rows, and a
    loudness envelope kept in memory for steps 2 and 3;
 2. song segmentation -> auto regions (unreviewed ones replaced);
 3. the session beat map: every beat in every stretch of playing, one
    session-level `beats` row. Nothing is stored per region: a region's tempo
    is the beats between its bounds, which the backend reads off the map, so
    editing a region needs no job;
 4. an `analysis-run` row marking the session done.

When it is done, the handler queues `identify-session` for the session: the
regions are new, so their song suggestions are too.

Extension points (TODO, out of scope for now):
 - the tagging review queue (low-confidence regions first) lives in the
   backend/player and only needs regions.confidence, written here.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from . import segment as seg
from . import tempo as tempo_mod
from .audio import Interrupted
from .db import Job, Store, Track
from .features import FRAME_SECONDS, TrackFeatures, analyse_track
from .peaks import encode_dat
from .thresholds import Thresholds

log = logging.getLogger(__name__)

# Bump when an algorithm changes in a way that should invalidate stored results.
PEAKS_VERSION = 1
# 2: beats are every n-th tick of a faster pulse (even in mixed meter), in 11.6 ms steps
BEATS_VERSION = 2
# 2: over-long spans re-split on the drums
# 3: the session beat map replaces a tempo row per region
# 4: the beat map is version 2
RUN_VERSION = 4

# identify-session: above the archive backfill of analyze-session (0), below a
# fresh upload's analysis (10)
IDENTIFY_PRIORITY = 5


@dataclass
class Context:
    store: Store
    session_root: Path
    should_stop: Callable[[], bool] = lambda: False
    segment_params: seg.Params = field(default_factory=seg.Params)
    beat_chunk_seconds: float = tempo_mod.CHUNK_SECONDS
    beat_overlap_seconds: float = tempo_mod.OVERLAP_SECONDS
    # song identification (identify_job.py)
    thresholds: Thresholds = field(default_factory=Thresholds)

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
    params = ctx.segment_params
    found = segment_tracks(analysed, {t.id: features[t.id].rms for t in analysed},
                           store.get_markers(session_id), params)
    spans, levels, drums, drum_levels = found.spans, found.levels, found.drums, found.drum_levels
    regions = store.replace_auto_regions(session_id, spans)
    log.info("session %d: %d song spans found, %d new auto regions", session_id, len(spans), len(regions))

    # 3. the beat map, on the drums if we know which tracks they are
    ctx.checkpoint()
    beat_tracks, stretches = beat_sources(analysed, drums, levels, drum_levels, params)
    beats = tempo_mod.beat_map(
        [folder / t.file for t in beat_tracks], stretches,
        chunk_seconds=ctx.beat_chunk_seconds, overlap_seconds=ctx.beat_overlap_seconds,
        should_stop=ctx.should_stop, checkpoint=ctx.checkpoint,
    )
    store.upsert_analysis(
        session_id=session_id, track_id=None, region_id=None, kind="beats", version=BEATS_VERSION,
        data={"beats": beats, "stretches": [list(s) for s in stretches], "algorithm": tempo_mod.ALGORITHM,
              "tracks": [t.file for t in beat_tracks]},
    )
    log.info("session %d: %d beats in %d stretches (%.0f s) on %d track(s)", session_id, len(beats),
             len(stretches), sum(e - s for s, e in stretches), len(beat_tracks))

    # 4. done marker
    summary: dict[str, Any] = {
        "version": RUN_VERSION,
        "regions": len(regions),
        "tracks": len(analysed),
        "beats": len(beats),
        "seconds": round(time.monotonic() - started, 1),
    }
    if missing:
        summary["missing"] = missing
    store.upsert_analysis(session_id=session_id, track_id=None, region_id=None,
                          kind="analysis-run", version=RUN_VERSION, data=summary)
    return summary


@dataclass
class Segmentation:
    spans: list[seg.Span]
    # the combined level curve, and the drum tracks with theirs (None without drum tracks)
    levels: np.ndarray
    drums: list[Track]
    drum_levels: np.ndarray | None


def segment_tracks(tracks: list[Track], rms: dict[int, np.ndarray], markers: Sequence[float],
                   params: seg.Params) -> Segmentation:
    """Step 2 on its own: the song spans, from each track's loudness envelope.

    Pure (no audio, no store), so the evaluation harness runs exactly what
    the job runs, over cached envelopes, as often as it likes.
    """
    if params.frame_seconds != FRAME_SECONDS:
        raise ValueError("segment params frame_seconds must match the feature frame")
    weights = seg.track_weights([t.name for t in tracks], params.drum_weight)
    levels = seg.combine_levels([rms[t.id] for t in tracks], weights)
    drums = [t for t in tracks if seg.is_drum_track(t.name)]
    drum_levels = seg.combine_levels([rms[t.id] for t in drums], [1.0] * len(drums)) if drums else None
    return Segmentation(seg.segment(levels, markers, params, drum_levels), levels, drums, drum_levels)


def beat_sources(tracks: list[Track], drums: list[Track], levels: np.ndarray, drum_levels: np.ndarray | None,
                 params: seg.Params) -> tuple[list[Track], list[tuple[float, float]]]:
    """What to track the beat on, and where: the drum tracks over the stretches
    where the drums play; or, with no drum tracks (or silent ones), every
    track over the stretches where anything plays."""
    if drums and drum_levels is not None:
        stretches = seg.playing_stretches(drum_levels, params)
        if stretches:
            return drums, stretches
    return tracks, seg.playing_stretches(levels, params)


def handle_analyze_session(ctx: Context, job: Job) -> dict[str, Any]:
    session_id = job.payload.get("sessionId")
    if not isinstance(session_id, int):
        raise ValueError(f"bad payload {job.payload!r}: want {{\"sessionId\": int}}")
    summary = analyze_session(ctx, session_id)
    # the same key and priority as the backend's (backend/src/analysis/identify.ts)
    ctx.store.enqueue("identify-session", {"sessionId": session_id},
                      dedupe_key=f"identify-session:{session_id}", priority=IDENTIFY_PRIORITY)
    return summary


# identify_job is imported when a job runs, not here: it imports identify,
# which imports evaluate, which imports this module.

def handle_identify_session(ctx: Context, job: Job) -> dict[str, Any]:
    from .identify_job import identify_session

    session_id = job.payload.get("sessionId")
    if not isinstance(session_id, int):
        raise ValueError(f"bad payload {job.payload!r}: want {{\"sessionId\": int}}")
    return identify_session(ctx, session_id)


def handle_group_unnamed(ctx: Context, job: Job) -> dict[str, Any]:
    from .identify_job import group_unnamed

    return group_unnamed(ctx)


Handler = Callable[[Context, Job], dict[str, Any]]

# job type -> handler. The worker claims only these types.
HANDLERS: dict[str, Handler] = {
    "analyze-session": handle_analyze_session,
    "identify-session": handle_identify_session,
    "group-unnamed": handle_group_unnamed,
}
