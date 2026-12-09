"""Tempo and beats of one region, with librosa's beat tracker.

The tracker runs on a mix of the region's audio: the drum tracks if the
session has any (cleanest onsets, no bleed of sustained guitars), else every
track. Only the first `MAX_SECONDS` of a region are analysed: a take's tempo
is settled well before then, and it bounds memory (5 min x 22.05 kHz x 4 B =
26 MB per track decoded, summed in place) and time.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .audio import decode_span

SAMPLE_RATE = 22050
MAX_SECONDS = 300.0
ALGORITHM = "librosa.beat.beat_track"


@dataclass(frozen=True)
class Tempo:
    bpm: float
    beats: list[float]  # seconds from session start


def estimate(y: np.ndarray, sr: int = SAMPLE_RATE) -> tuple[float, np.ndarray]:
    """(bpm, beat times in seconds from the start of `y`)."""
    import librosa  # slow import (numba); keep it off the worker's startup path

    if len(y) < sr:  # under a second: nothing to track
        return 0.0, np.zeros(0)
    bpm, beats = librosa.beat.beat_track(y=y, sr=sr, units="time")
    return float(np.atleast_1d(bpm)[0]), np.asarray(beats, dtype=np.float64)


def region_tempo(paths: Sequence[Path], start: float, end: float, *,
                 max_seconds: float = MAX_SECONDS,
                 should_stop: Callable[[], bool] | None = None) -> Tempo:
    duration = min(end - start, max_seconds)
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
        return Tempo(0.0, [])
    peak = float(np.max(np.abs(mix)))
    if peak > 0:
        mix /= peak
    bpm, beats = estimate(mix)
    return Tempo(round(bpm, 2), [round(start + float(t), 3) for t in beats])
