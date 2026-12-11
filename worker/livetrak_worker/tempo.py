"""The session beat map: every beat in the session, tracked once.

A region's tempo is then a query (the beats between its start and end; the
backend computes BPM from the intervals between them), so splitting, merging
or dragging a region needs no job.

The tracker runs on a mix of the drum tracks if the session has any (cleanest
onsets, no bleed of sustained guitars), else every track, over each "playing"
stretch (`segment.playing_stretches`). It starts afresh at every stretch, so
a tempo is never carried across the silence between songs.

Beats are every n-th tick of a faster pulse
-------------------------------------------
A beat tracker that looks for the quarter note comes unstuck on a song in
mixed meter: in 4/4 + 7/8 a bar is an eighth short every other time, the
quarter pulse lands half a beat late, and the tracker either squeezes a beat
of three quarters' length in to catch up or drifts until it locks again. Its
beats are then uneven, and the tightness the backend reads off them (beat
variation, drift) says more about the meter than about the band.

The eighth note (the sixteenth, the triplet) has no such trouble: every bar,
whatever its length, is a whole number of them. So, per chunk (`track`):

 1. the beat level is chosen as it always was: librosa's tempo estimate, an
    autocorrelation of the onset strength with a preference for tempi near
    `start_bpm`;
 2. the pulse is the multiple of that tempo (x1..x4, up to `MAX_PULSE_BPM`)
    at which the onset strength is most periodic: the strongest peak of its
    spectrum near each multiple. Hits anywhere on the pulse's grid add up
    there, while at the quarter note of a mixed meter they cancel. The
    spectrum also gives the pulse's rate to a hundredth of a BPM, where the
    autocorrelation only knows whole frames;
 3. librosa's beat tracker (dynamic programming over the onset strength)
    follows that pulse;
 4. every n-th tick is a beat, n being the multiple of step 2, or whichever
    carries on at the previous chunk's tempo. Of the n ways to pick them, the
    one that continues the previous chunk's beats, else the one on the
    strongest onsets (the kick and snare rather than the hats between them).

In 4/4 this gives much the same beats as tracking the quarter note directly.
In mixed meter the beats are evenly two eighths apart: half of them are off
the beat a listener would tap, which is of no consequence for a tempo, a
tempo line or a tightness.

The pulse is tracked on an onset strength taken every `HOP_LENGTH` samples
(11.6 ms): a pulse can be as short as 143 ms, and with librosa's default of
23 ms the backend's beat variation read 0.4-0.8% on machine-steady drums
(tests/test_tempo.py has such drums), which is as much as a band's.

Chunks
------
Stretches are tracked whole, in chunks: `CHUNK_SECONDS` at a time, each
overlapping the previous by `OVERLAP_SECONDS`, the beats taken from the
middle of each chunk and joined in the middle of the overlap. Two reasons:
 - memory: a stretch can be an hour of back-to-back songs. A chunk is
   60 s x 22.05 kHz x 4 B = 5 MB per track decoded, whatever the stretch;
 - the tracker assumes one tempo for its whole input, and songs played back
   to back differ. A minute is long enough to lock on and short enough that
   one tempo holds.
Each chunk's search starts from the previous chunk's tempo (within a stretch),
which keeps it from flipping between a tempo and its double mid-song. At a
join the two chunks' beats can be out of phase, which shows as one odd
interval a minute at worst; the backend's numbers are medians and trimmed
means and don't notice.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .audio import decode_span

SAMPLE_RATE = 22050
CHUNK_SECONDS = 60.0
OVERLAP_SECONDS = 10.0
ALGORITHM = "librosa.beat.beat_track on the pulse (tempo x1..x4), every n-th tick, 60 s chunks"
DEFAULT_START_BPM = 120.0

# samples between two values of the onset strength the pulse is tracked on
HOP_LENGTH = 256
# ...and of the one the tempo is estimated from: librosa's own, so the beat level is chosen as before
TEMPO_HOP_LENGTH = 512
# the pulse is looked for at these multiples of the tempo...
PULSE_MULTIPLES = (1, 2, 3, 4)
# ...within this share of each (the tempo estimate is good to a frame of lag: 4% at 180 BPM)...
PULSE_TOLERANCE = 0.08
# ...and no faster than this: 143 ms, 12 values of the onset strength
MAX_PULSE_BPM = 420.0
# spectrum length for the pulse: 2^18 values of onset strength is 0.02 BPM a bin
_SPECTRUM_SIZE = 1 << 18


@dataclass(frozen=True)
class Tracked:
    """What `track` found in a span of audio."""
    # the beat tempo: the pulse's rate / step. 0 if nothing was tracked
    bpm: float
    # every tick of the pulse, seconds from the start of the audio, ascending
    ticks: np.ndarray
    # ticks per beat
    step: int = 1
    # the beats are ticks[offset::step] for the offset on the strongest onsets
    offset: int = 0

    def beats(self, offset: int | None = None) -> np.ndarray:
        return self.ticks[(self.offset if offset is None else offset)::self.step]


NOTHING = Tracked(0.0, np.zeros(0))


def pulse_rate(onset_strength: np.ndarray, frames_per_second: float, bpm: float) -> tuple[float, int]:
    """(rate per minute, multiple of `bpm`) of the pulse under a tempo of `bpm`.

    The strongest peak of the onset strength's spectrum within
    `PULSE_TOLERANCE` of bpm x 1, 2, 3 and 4; multiples whose range goes over
    `MAX_PULSE_BPM` are left out (x1 never is).
    """
    x = np.asarray(onset_strength, dtype=np.float64)
    x = (x - x.mean()) * np.hanning(len(x))
    size = max(_SPECTRUM_SIZE, 1 << int(np.ceil(np.log2(max(len(x), 2)))))
    magnitude = np.abs(np.fft.rfft(x, size))
    per_bin = frames_per_second * 60.0 / size
    best = (bpm, 1, -1.0)
    for multiple in PULSE_MULTIPLES:
        lo, hi = multiple * bpm * (1 - PULSE_TOLERANCE), multiple * bpm * (1 + PULSE_TOLERANCE)
        if multiple > 1 and hi > MAX_PULSE_BPM:
            break
        a, b = int(np.ceil(lo / per_bin)), min(int(hi / per_bin), len(magnitude) - 1)
        if b < a:
            continue
        i = a + int(np.argmax(magnitude[a:b + 1]))
        if magnitude[i] > best[2]:
            best = (i * per_bin, multiple, float(magnitude[i]))
    return best[0], best[1]


def beat_step(pulse_bpm: float, multiple: int, previous_bpm: float | None) -> int:
    """Ticks of the pulse per beat: the one that carries on at the previous
    chunk's tempo if any does (within `PULSE_TOLERANCE`), else `multiple`."""
    if previous_bpm is not None and previous_bpm > 0:
        off, step = min((abs(pulse_bpm / n / previous_bpm - 1), n) for n in PULSE_MULTIPLES)
        if off <= PULSE_TOLERANCE:
            return step
    return multiple


def track(y: np.ndarray, sr: int = SAMPLE_RATE, start_bpm: float = DEFAULT_START_BPM,
          previous_bpm: float | None = None) -> Tracked:
    """The pulse of `y` and which of its ticks are beats (see the top of the file).

    `start_bpm` is where the tempo search starts; `previous_bpm` the tempo of
    the chunk before this one in the same stretch, if there was one.
    """
    import librosa  # slow import (numba); keep it off the worker's startup path

    if len(y) < sr:  # under a second: nothing to track
        return NOTHING
    coarse = librosa.onset.onset_strength(y=y, sr=sr, hop_length=TEMPO_HOP_LENGTH, aggregate=np.median)
    onset_strength = librosa.onset.onset_strength(y=y, sr=sr, hop_length=HOP_LENGTH, aggregate=np.median)
    if not np.any(onset_strength > 0):
        return NOTHING
    tempo = float(np.atleast_1d(librosa.feature.tempo(
        onset_envelope=coarse, sr=sr, hop_length=TEMPO_HOP_LENGTH, start_bpm=start_bpm))[0])
    if not tempo > 0:
        return NOTHING
    pulse_bpm, multiple = pulse_rate(onset_strength, sr / HOP_LENGTH, tempo)
    _, frames = librosa.beat.beat_track(onset_envelope=onset_strength, sr=sr, hop_length=HOP_LENGTH,
                                        bpm=pulse_bpm, units="frames")
    frames = np.asarray(frames, dtype=np.int64)
    if len(frames) == 0:
        return NOTHING
    step = beat_step(pulse_bpm, multiple, previous_bpm)
    # the n ways to take every n-th tick: the one on the strongest onsets
    strength = [float(onset_strength[frames[o::step]].mean()) if len(frames) > o else 0.0 for o in range(step)]
    ticks = librosa.frames_to_time(frames, sr=sr, hop_length=HOP_LENGTH).astype(np.float64)
    return Tracked(pulse_bpm / step, ticks, step, int(np.argmax(strength)))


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


def continuing_offset(tracked: Tracked, earlier: Sequence[float]) -> int:
    """Which of the ways to take every n-th tick carries on from `earlier`:
    the previous chunk's beats where the two chunks overlap, on the same clock
    as `tracked.ticks`. The one whose beats lie nearest to them; the one on
    the strongest onsets when there is nothing to carry on from."""
    if tracked.step == 1 or len(earlier) == 0:
        return tracked.offset
    before = np.asarray(earlier, dtype=np.float64)

    def distance(offset: int) -> float:
        beats = tracked.beats(offset)
        if len(beats) == 0:
            return float("inf")
        return float(np.mean(np.min(np.abs(before[:, None] - beats[None, :]), axis=1)))

    distances = [distance(o) for o in range(tracked.step)]
    best = int(np.argmin(distances))
    # as good as the strongest? then that one: equal distances mean the chunks' pulses disagree anyway
    return tracked.offset if distances[tracked.offset] <= distances[best] else best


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
        tracked = track(y, start_bpm=bpm or DEFAULT_START_BPM, previous_bpm=bpm or None)
        if tracked.bpm <= 0:
            continue
        bpm = tracked.bpm
        # in step with the beats the previous chunk left in the overlap
        earlier = [t - a for t in beats[-64:] if t >= a]
        times = tracked.beats(continuing_offset(tracked, earlier))
        # at a join, a beat right on top of the previous chunk's last one is the same beat
        min_spacing = 0.5 * 60.0 / bpm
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
