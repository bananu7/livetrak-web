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
 5. re-split spans longer than any plausible song (7 min) on drum activity:
    songs played back to back, with guitars noodling or people talking in
    between, keep the combined level up, but the drums stop between songs.
    Inside such a span, runs where the drums play (relative to the
    session's own loud drum level) become the songs; a drumless stretch of
    a minute or more becomes a region of its own (a quiet song, working
    out a part), with lower confidence so it gets reviewed first;
 6. snap each boundary to a Zoom marker within 3 s - someone pressed the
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
    # re-splitting over-long spans on the drums (step 5)
    max_song_seconds: float = 420.0
    drum_smooth_seconds: float = 2.0
    # drums count as playing within this many dB of the session's loud drum level (p90)
    drum_on_below_loud_db: float = 12.0
    # drum gaps shorter than this stay inside a song (a stop, a fill-less bar)
    drum_gap_seconds: float = 5.0
    # a drum run too short to be a song joins a neighbour this close
    drum_join_seconds: float = 20.0
    min_drumless_seconds: float = 60.0
    # confidence factor for drumless sections
    drumless_confidence: float = 0.7
    # the session beat map (`playing_stretches`): deliberately more generous
    # than the song spans, since a person may draw a region anywhere
    beat_on_below_loud_db: float = 20.0
    # a pause this long resets the beat tracker (the next song has its own tempo)
    beat_gap_seconds: float = 4.0
    beat_min_seconds: float = 8.0
    beat_pad_seconds: float = 2.0
    # a level curve with no contrast still counts as playing throughout if it is this loud
    beat_always_on_db: float = -60.0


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


@dataclass(frozen=True)
class DrumCurve:
    """The drum tracks' level alone, for step 5."""
    raw: np.ndarray
    # per frame: are the drums playing?
    on: np.ndarray
    threshold: float
    floor: float


def drum_curve(drum_levels_db: np.ndarray, n: int, p: Params) -> DrumCurve | None:
    """None if the drums never stand out from their own floor (not playing, or not miked)."""
    raw = np.full(n, SILENCE_DB)
    m = min(n, len(drum_levels_db))
    raw[:m] = np.asarray(drum_levels_db, dtype=np.float64)[:m]
    sm = smooth(raw, max(1, round(p.drum_smooth_seconds / p.frame_seconds)))
    loud = float(np.percentile(sm, p.loud_percentile))
    floor = float(np.percentile(sm, p.floor_percentile))
    if loud - floor < p.min_contrast_db:
        return None
    threshold = loud - p.drum_on_below_loud_db
    return DrumCurve(raw=raw, on=sm > threshold, threshold=threshold, floor=floor)


# what a piece of a span is: left whole, a run with the drums playing, or a drumless section
Piece = tuple[int, int, str]


def split_on_drums(a: int, b: int, drums: DrumCurve, p: Params) -> list[Piece]:
    """Frame span [a, b) in pieces; see step 5 above.

    Spans no longer than `max_song_seconds`, and ones where the drums don't
    play for at least `min_span_seconds`, come back whole. A drum run shorter
    than that joins its nearer neighbour if the gap is under
    `drum_join_seconds` (a song's quiet bit), and otherwise counts as part of
    the drumless stretch it sits in. Drumless stretches shorter than
    `min_drumless_seconds` are the gaps between songs and are left out.
    """
    fs = p.frame_seconds
    if (b - a) * fs <= p.max_song_seconds:
        return [(a, b, "whole")]
    on = merge_gaps(runs(drums.on[a:b]), max(1, round(p.drum_gap_seconds / fs)))
    min_run = p.min_span_seconds / fs
    max_join = p.drum_join_seconds / fs
    while True:
        short = sorted((i for i, (x, y) in enumerate(on) if y - x < min_run), key=lambda i: on[i][1] - on[i][0])
        if not short:
            break
        i = short[0]
        gaps = [(on[i][0] - on[i - 1][1], i - 1) if i > 0 else None,
                (on[i + 1][0] - on[i][1], i + 1) if i + 1 < len(on) else None]
        near = min((g for g in gaps if g is not None and g[0] <= max_join), default=None)
        if near is None:
            del on[i]
            continue
        lo, hi = min(i, near[1]), max(i, near[1])
        on[lo:hi + 1] = [(on[lo][0], on[hi][1])]
    if not on:
        return [(a, b, "whole")]

    out: list[Piece] = []
    prev = 0
    min_rest = p.min_drumless_seconds / fs
    for x, y in on:
        if x - prev >= min_rest:
            out.append((a + prev, a + x, "drumless"))
        out.append((a + x, a + y, "drums"))
        prev = y
    if (b - a) - prev >= min_rest:
        out.append((a + prev, b, "drumless"))
    return out


def segment(levels_db: np.ndarray, markers: Sequence[float] = (), params: Params = Params(),
            drum_levels_db: np.ndarray | None = None) -> list[Span]:
    """Proposes song spans from a combined level curve (dBFS per frame).

    `drum_levels_db`, the drum tracks' level alone, lets over-long spans be
    re-split where the drums stop (step 5); without it they stay whole.
    """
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

    drums = drum_curve(drum_levels_db, n, p) if drum_levels_db is not None else None
    pieces: list[Piece] = [piece for a, b in spans for piece in split_on_drums(a, b, drums, p)] \
        if drums is not None else [(a, b, "whole") for a, b in spans]

    duration = n * fs
    out: list[Span] = []
    for a, b, kind in pieces:
        start, start_snapped = snap(a * fs, markers, p.marker_snap_seconds)
        end, end_snapped = snap(b * fs, markers, p.marker_snap_seconds)
        start = max(start, out[-1].end if out else 0.0)
        end = min(end, duration)
        if end - start < p.min_span_seconds:
            continue
        snapped = (start_snapped, end_snapped)
        if kind == "drums" and drums is not None:
            # cut where the drums stop: judge it on the drums, since the
            # combined level stays up between back-to-back songs
            conf = confidence(drums.raw, a, b, drums.threshold, drums.floor, p, snapped=snapped)
        else:
            conf = confidence(raw, a, b, threshold, floor, p, snapped=snapped)
            if kind == "drumless":
                conf = round(conf * p.drumless_confidence, 3)
        out.append(Span(round(start, 3), round(end, 3), conf))
    return out


def playing_stretches(levels_db: np.ndarray, params: Params = Params()) -> list[tuple[float, float]]:
    """(start, end) seconds of every stretch where `levels_db` says someone is playing.

    For the session beat map: beats are tracked over all of these, once, so a
    region's tempo can be read off the map wherever a person later puts its
    bounds. That is why this doesn't reuse the song spans: it has no minimum
    song length, no re-splitting, and a lower bar (`beat_on_below_loud_db`
    under the loud level, so quiet verses and count-ins are in). Pass the drum
    tracks' level when the session has drums, else the combined level.

    Pauses of `beat_gap_seconds` or more separate stretches, so the tracker
    starts afresh after them. A curve with no contrast is one stretch if it is
    loud throughout (a session that is a single take) and none if it is quiet.
    """
    p = params
    fs = p.frame_seconds
    n = len(levels_db)
    if n == 0:
        return []
    raw = np.asarray(levels_db, dtype=np.float64)
    sm = smooth(raw, max(1, round(p.drum_smooth_seconds / fs)))
    loud = float(np.percentile(sm, p.loud_percentile))
    floor = float(np.percentile(sm, p.floor_percentile))
    if loud - floor < p.min_contrast_db:
        return [(0.0, round(n * fs, 3))] if floor > p.beat_always_on_db else []
    # never so low that the floor itself counts as playing
    threshold = max(loud - p.beat_on_below_loud_db, floor + p.min_contrast_db / 2)
    on = merge_gaps(runs(sm > threshold), max(1, round(p.beat_gap_seconds / fs)))
    out: list[tuple[float, float]] = []
    for a, b in on:
        if (b - a) * fs < p.beat_min_seconds:
            continue
        start = max(a * fs - p.beat_pad_seconds, out[-1][1] if out else 0.0)
        end = min(b * fs + p.beat_pad_seconds, n * fs)
        out.append((round(start, 3), round(end, 3)))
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


# A new proposal whose start and end are both this close to a rejected
# region's is the same span found again (bounds wobble by a frame or two, or
# by a marker snap, between runs).
REJECTED_TOLERANCE_SECONDS = 5.0


def drop_rejected(spans: Sequence[Span], rejected: Sequence[tuple[float, float]],
                  tolerance: float = REJECTED_TOLERANCE_SECONDS) -> list[Span]:
    """Spans that aren't a rejected region proposed again.

    A person judged those (start, end) spans "not a song"; proposing the same
    span on every re-run would make them say so again. Only a span with the
    same bounds (within `tolerance`) is dropped: a different span that merely
    overlaps a rejected one is a new proposal, e.g. the song that starts
    halfway through what used to be glued to a rejected jam.
    """
    return [s for s in spans
            if not any(abs(s.start - a) <= tolerance and abs(s.end - b) <= tolerance for a, b in rejected)]
