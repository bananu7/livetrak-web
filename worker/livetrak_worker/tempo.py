"""The session beat map: every beat in the session, tracked once.

A region's tempo is then a query (the beats between its start and end; the
backend computes BPM as the median beat interval), so splitting, merging or
dragging a region needs no job.

The tracker (librosa's) runs on a mix of the drum tracks if the session has
any (cleanest onsets, no bleed of sustained guitars), else every track, over
each "playing" stretch (`segment.playing_stretches`). It starts afresh at
every stretch, so a tempo is never carried across the silence between songs.

Stretches are tracked whole, in chunks: `CHUNK_SECONDS` at a time, each
overlapping the previous by `OVERLAP_SECONDS`, the beats taken from the
middle of each chunk and joined in the middle of the overlap. Two reasons:
 - memory: a stretch can be an hour of back-to-back songs. A chunk is
   60 s x 22.05 kHz x 4 B = 5 MB per track decoded, whatever the stretch;
 - librosa's tracker assumes one tempo for its whole input, and songs played
   back to back differ. A minute is long enough to lock on and short enough
   that one tempo holds.
Each chunk's search starts from the previous chunk's tempo (within a stretch),
which keeps it from flipping between a tempo and its double mid-song. At a
join the two chunks' beats can be out of phase, which shows as one odd
interval a minute at worst; a median over a region doesn't notice.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from pathlib import Path

import numpy as np

from .audio import decode_span

SAMPLE_RATE = 22050
CHUNK_SECONDS = 60.0
OVERLAP_SECONDS = 10.0
ALGORITHM = "librosa.beat.beat_track, 60 s chunks"
DEFAULT_START_BPM = 120.0


def estimate(y: np.ndarray, sr: int = SAMPLE_RATE, start_bpm: float = DEFAULT_START_BPM) -> tuple[float, np.ndarray]:
    """(bpm, beat times in seconds from the start of `y`)."""
    import librosa  # slow import (numba); keep it off the worker's startup path

    if len(y) < sr:  # under a second: nothing to track
        return 0.0, np.zeros(0)
    bpm, beats = librosa.beat.beat_track(y=y, sr=sr, units="time", start_bpm=start_bpm)
    return float(np.atleast_1d(bpm)[0]), np.asarray(beats, dtype=np.float64)


def mix_span(paths: Sequence[Path], start: float, duration: float,
             should_stop: Callable[[], bool] | None = None) -> np.ndarray:
    """`paths` summed over [start, start + duration), peak-normalised."""
    mix: np.ndarray | None = None
    for path in paths:
        y = decode_span(path, SAMPLE_RATE, start, duration, should_stop=should_stop)
        if mix is None:
            mix = y
        else:
            # tracks can differ by a few samples (or end early): sum over the common part, keep the longer
            if len(y) > len(mix):
                mix, y = y, mix
            mix[: len(y)] += y
    if mix is None or len(mix) == 0:
        return np.zeros(0, dtype=np.float32)
    peak = float(np.max(np.abs(mix)))
    if peak > 0:
        mix /= peak
    return mix


# (decode from, decode to, keep beats from, keep beats before), seconds
Chunk = tuple[float, float, float, float]


def plan_chunks(start: float, end: float, chunk: float = CHUNK_SECONDS, overlap: float = OVERLAP_SECONDS) -> list[Chunk]:
    """Splits [start, end) into overlapping chunks whose kept parts tile it exactly.

    A tail shorter than two overlaps is added to the last chunk instead of
    getting a chunk too short to track.
    """
    if end <= start:
        return []
    out: list[Chunk] = []
    a = start
    while True:
        b = a + chunk
        if end - b < 2 * overlap:
            b = end
        keep_from = start if not out else a + overlap / 2
        keep_to = end if b >= end else b - overlap / 2
        out.append((a, b, keep_from, keep_to))
        if b >= end:
            return out
        a = b - overlap


def track_stretch(paths: Sequence[Path], start: float, end: float, *,
                  chunk_seconds: float = CHUNK_SECONDS, overlap_seconds: float = OVERLAP_SECONDS,
                  should_stop: Callable[[], bool] | None = None,
                  checkpoint: Callable[[], None] | None = None) -> list[float]:
    """Beat times (seconds from session start) in one playing stretch."""
    beats: list[float] = []
    bpm = 0.0
    for a, b, keep_from, keep_to in plan_chunks(start, end, chunk_seconds, overlap_seconds):
        if checkpoint is not None:
            checkpoint()
        y = mix_span(paths, a, b - a, should_stop=should_stop)
        chunk_bpm, times = estimate(y, start_bpm=bpm or DEFAULT_START_BPM)
        if chunk_bpm <= 0:
            continue
        bpm = chunk_bpm
        # at a join, a beat right on top of the previous chunk's last one is the same beat
        min_spacing = 0.5 * 60.0 / chunk_bpm
        for t in times:
            t = a + float(t)
            if keep_from <= t < keep_to and (not beats or t - beats[-1] >= min_spacing):
                beats.append(round(t, 3))
    return beats


def beat_map(paths: Sequence[Path], stretches: Sequence[tuple[float, float]], *,
             chunk_seconds: float = CHUNK_SECONDS, overlap_seconds: float = OVERLAP_SECONDS,
             should_stop: Callable[[], bool] | None = None,
             checkpoint: Callable[[], None] | None = None) -> list[float]:
    """Every beat in the session, ascending: each stretch tracked on its own."""
    beats: list[float] = []
    for start, end in stretches:
        beats += track_stretch(paths, start, end, chunk_seconds=chunk_seconds, overlap_seconds=overlap_seconds,
                               should_stop=should_stop, checkpoint=checkpoint)
    return beats
