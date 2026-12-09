"""Song segmentation: where in a rehearsal are the takes?

A rehearsal recording is long stretches of playing separated by silence,
chatter, tuning and noodling. The band plays much louder (and the drums play
at all) during a take, so a loudness envelope with an adaptive threshold finds
the takes well enough to propose regions for a person to confirm.

Everything here is a pure function over per-frame feature arrays, so it can
be tested with synthetic numbers and tuned without decoding audio.

Pipeline (see `segment`):
 1. combine per-track RMS into one level curve, drum tracks weighted higher
    (drums are the clearest "we're playing now" signal: loud during a take,
    silent during chatter, unlike a vocal mic that picks up talking);
 2. convert to dB and smooth over a few seconds;
 3. threshold between the session's noise floor and its loud level
    (percentiles, so it adapts to gain and how loud the band is that day);
 4. active spans; merge gaps < 8 s (a break or a quiet bar inside a song);
    drop spans < 45 s (a riff, a sound check, a tuning burst);
 5. snap each boundary to a Zoom marker within 3 s - someone pressed the
    marker button at that moment, which beats our half-second frames.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np

_DRUM_TOKEN = re.compile(
    r"^(kick|snare|sn|bd|oh|ovh|overheads?|toms?|hh|hats?|hihat|drums?|perc|percussion)[lr]?\d*[lr]?$"
)
# long, unambiguous words that may also appear glued to others ("drumkit", "kickin")
_DRUM_WORDS = ("kick", "snare", "drum", "overhead", "hihat")

SILENCE_DB = -100.0


@dataclass(frozen=True)
class Params:
    frame_seconds: float = 0.5
    drum_weight: float = 3.0
    smooth_seconds: float = 4.0
    # noise floor / loud level of the session, as percentiles of the smoothed level
    floor_percentile: float = 10.0
    loud_percentile: float = 90.0
    # threshold = floor + fraction * (loud - floor)
    threshold_fraction: float = 0.5
    # below this loud-floor spread there is no structure to find (all quiet or all playing)
    min_contrast_db: float = 8.0
    merge_gap_seconds: float = 8.0
    min_span_seconds: float = 45.0
    marker_snap_seconds: float = 3.0
    # confidence: how much audio either side of a span is "outside", how much at an edge is "the edge"
    context_seconds: float = 15.0
    edge_seconds: float = 5.0
    # a span this many dB above its surroundings gets the full contrast score
    contrast_full_db: float = 20.0


@dataclass(frozen=True)
class Span:
    start: float
    end: float
    confidence: float


def is_drum_track(name: str) -> bool:
    """True for track names like "Kick", "SN top", "OHL", "Tom 2", "Hi-hat", "Drums"."""
    lower = name.lower()
    if any(w in lower for w in _DRUM_WORDS):
        return True
    return any(_DRUM_TOKEN.match(t) for t in re.split(r"[^a-z0-9]+", lower) if t)


def track_weights(names: Sequence[str], drum_weight: float = Params.drum_weight) -> list[float]:
    return [drum_weight if is_drum_track(n) else 1.0 for n in names]


def combine_levels(rms_tracks: Sequence[np.ndarray], weights: Sequence[float]) -> np.ndarray:
    """Weighted mean power across tracks, in dBFS per frame.

    Power (not dB) is averaged so a loud track dominates like it does to the
    ear; tracks shorter than the longest are treated as silent past their end.
    """
    if not rms_tracks:
        return np.zeros(0)
    n = max(len(r) for r in rms_tracks)
    power = np.zeros(n)
    for rms, w in zip(rms_tracks, weights, strict=True):
        power[: len(rms)] += w * np.asarray(rms, dtype=np.float64) ** 2
    power /= sum(weights)
    return np.maximum(10.0 * np.log10(np.maximum(power, 1e-12)), SILENCE_DB)


def smooth(x: np.ndarray, frames: int) -> np.ndarray:
    """Centered moving average that doesn't sag at the ends (divides by the frames it actually saw)."""
    if frames <= 1 or len(x) == 0:
        return x.astype(np.float64)
    kernel = np.ones(frames)
    return np.convolve(x, kernel, mode="same") / np.convolve(np.ones(len(x)), kernel, mode="same")


def runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """[start, end) frame index pairs of the True runs in `mask`."""
    padded = np.concatenate([[False], mask.astype(bool), [False]])
    edges = np.flatnonzero(np.diff(padded.astype(np.int8)))
    return [(int(a), int(b)) for a, b in zip(edges[::2], edges[1::2])]


def merge_gaps(spans: list[tuple[int, int]], max_gap: int) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for a, b in spans:
        if out and a - out[-1][1] < max_gap:
            out[-1] = (out[-1][0], b)
        else:
            out.append((a, b))
    return out


def snap(t: float, markers: Sequence[float], within: float) -> tuple[float, bool]:
    """Moves `t` to the nearest marker if one is within `within` seconds."""
    if not markers:
        return t, False
    m = min(markers, key=lambda m: abs(m - t))
    return (float(m), True) if abs(m - t) <= within else (t, False)


def segment(levels_db: np.ndarray, markers: Sequence[float] = (), params: Params = Params()) -> list[Span]:
    """Proposes song spans from a combined level curve (dBFS per frame)."""
    p = params
    fs = p.frame_seconds
    n = len(levels_db)
    if n == 0:
        return []
    raw = np.asarray(levels_db, dtype=np.float64)
    smoothed = smooth(raw, max(1, round(p.smooth_seconds / fs)))
    floor = float(np.percentile(smoothed, p.floor_percentile))
    loud = float(np.percentile(smoothed, p.loud_percentile))
    if loud - floor < p.min_contrast_db:
        return []
    threshold = floor + p.threshold_fraction * (loud - floor)

    spans = merge_gaps(runs(smoothed > threshold), round(p.merge_gap_seconds / fs))
    spans = [(a, b) for a, b in spans if (b - a) * fs >= p.min_span_seconds]

    duration = n * fs
    out: list[Span] = []
    for a, b in spans:
        start, start_snapped = snap(a * fs, markers, p.marker_snap_seconds)
        end, end_snapped = snap(b * fs, markers, p.marker_snap_seconds)
        start = max(start, out[-1].end if out else 0.0)
        end = min(end, duration)
        if end - start < p.min_span_seconds:
            continue
        conf = confidence(raw, a, b, threshold, floor, p,
                          snapped=(start_snapped, end_snapped))
        out.append(Span(round(start, 3), round(end, 3), conf))
    return out


def confidence(raw: np.ndarray, a: int, b: int, threshold: float, floor: float, p: Params,
               snapped: tuple[bool, bool] = (False, False)) -> float:
    """0..1: 0.6 * contrast + 0.4 * edge cleanliness. Deliberately simple.

    contrast: median level inside the span minus the median of the
      `context_seconds` either side (the session floor if there is none),
      scaled so `contrast_full_db` -> 1. A take that towers over the chatter
      around it is clearly a take.
    edges: per edge, the fraction of raw frames in `edge_seconds` inside the
      span that are above the threshold times the fraction outside that are
      below it. Noodling into or out of a song makes the edge fuzzy and the
      boundary less trustworthy. An edge at the very start/end of the
      recording scores 0.5 (the take may be cut off). An edge snapped to a
      Zoom marker gets +0.25: a person marked that moment.
    """
    fs = p.frame_seconds
    n = len(raw)
    ctx = max(1, round(p.context_seconds / fs))
    e = max(1, round(p.edge_seconds / fs))

    inside = raw[a:b]
    outside = np.concatenate([raw[max(0, a - ctx):a], raw[b:min(n, b + ctx)]])
    out_level = float(np.median(outside)) if len(outside) else floor
    contrast = float(np.clip((np.median(inside) - out_level) / p.contrast_full_db, 0.0, 1.0))

    def edge(in_frames: np.ndarray, out_frames: np.ndarray, was_snapped: bool) -> float:
        if len(out_frames) == 0:
            score = 0.5
        else:
            score = float(np.mean(in_frames > threshold) * np.mean(out_frames <= threshold))
        return min(1.0, score + (0.25 if was_snapped else 0.0))

    edges = (edge(raw[a:a + e], raw[max(0, a - e):a], snapped[0])
             + edge(raw[max(a, b - e):b], raw[b:b + e], snapped[1])) / 2
    return round(0.6 * contrast + 0.4 * edges, 3)


def drop_overlapping(spans: Sequence[Span], existing: Sequence[tuple[float, float]]) -> list[Span]:
    """Spans that don't overlap any of the `existing` (start, end) regions.

    Used on re-run: manual and confirmed regions stay, and a new auto
    proposal on top of one would only be noise for the person reviewing.
    """
    return [s for s in spans if all(s.end <= a or s.start >= b for a, b in existing)]
