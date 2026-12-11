"""The beat map: chunk planning and stitching (pure), the pulse under a tempo,
and the whole tracker on synthetic drums with a known tempo."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from pathlib import Path

import numpy as np
import pytest

from livetrak_worker import tempo

from . import drums


def test_a_short_stretch_is_one_chunk() -> None:
    assert tempo.plan_chunks(10.0, 50.0) == [(10.0, 50.0, 10.0, 50.0)]
    # up to a chunk plus two overlaps: still one, no stub at the end
    assert tempo.plan_chunks(0.0, 79.0) == [(0.0, 79.0, 0.0, 79.0)]
    assert tempo.plan_chunks(5.0, 5.0) == []


def test_chunks_overlap_and_their_kept_parts_tile_the_stretch() -> None:
    chunks = tempo.plan_chunks(100.0, 400.0, chunk=60.0, overlap=10.0)
    assert chunks[0][:2] == (100.0, 160.0)
    assert chunks[1][0] == 150.0  # 10 s back into the previous one
    assert chunks[0][2] == 100.0 and chunks[-1][1] == chunks[-1][3] == 400.0
    for prev, nxt in zip(chunks, chunks[1:]):
        assert nxt[2] == prev[3]                 # kept parts meet exactly...
        assert prev[0] < nxt[2] < prev[1]        # ...inside the overlap
        assert nxt[0] < nxt[2]
    # no chunk longer than a chunk plus the tail it may absorb
    assert all(b - a <= 60.0 + 2 * 10.0 for a, b, _, _ in chunks)
    assert chunks[-1][1] - chunks[-1][0] >= 2 * 10.0


def test_stretches_are_tracked_separately_and_joined_in_order(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[float, float]] = []

    def fake_mix(paths, start, duration, should_stop=None):  # noqa: ANN001
        calls.append((start, duration))
        return np.zeros(int(duration * 10), dtype=np.float32)

    starts: list[tuple[float, float | None]] = []

    def fake_track(y, sr=tempo.SAMPLE_RATE, start_bpm=tempo.DEFAULT_START_BPM, previous_bpm=None):  # noqa: ANN001
        starts.append((start_bpm, previous_bpm))
        # a beat every 0.5 s from the start of whatever was decoded
        return tempo.Tracked(100.0, np.arange(0, len(y) / 10, 0.5))

    monkeypatch.setattr(tempo, "mix_span", fake_mix)
    monkeypatch.setattr(tempo, "track", fake_track)
    checkpoints = 0

    def checkpoint() -> None:
        nonlocal checkpoints
        checkpoints += 1

    beats = tempo.beat_map([Path("x")], [(0.0, 100.0), (200.25, 230.25)], chunk_seconds=40, overlap_seconds=10,
                           checkpoint=checkpoint)
    assert calls == [(0.0, 40.0), (30.0, 40.0), (60.0, 40.0), (200.25, 30.0)]
    assert checkpoints == 4
    # the previous chunk's tempo seeds the next, but not across a gap
    assert starts == [(tempo.DEFAULT_START_BPM, None), (100.0, 100.0), (100.0, 100.0), (tempo.DEFAULT_START_BPM, None)]
    # every beat once: no doubles at the joins, none in the gap
    assert beats == [*np.arange(0, 100, 0.5).tolist(), *np.arange(200.25, 230.25, 0.5).tolist()]


def test_a_chunk_carries_on_in_step_with_the_one_before(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every second tick is a beat; which of the two ways is for the first chunk
    to say, and the following chunks keep to it even if they would rather not."""
    monkeypatch.setattr(tempo, "mix_span", lambda paths, start, duration, should_stop=None:
                        np.zeros(int(duration * 10), dtype=np.float32))
    chunk = 0

    def fake_track(y, sr=tempo.SAMPLE_RATE, start_bpm=tempo.DEFAULT_START_BPM, previous_bpm=None):  # noqa: ANN001
        nonlocal chunk
        chunk += 1
        # a tick every 0.25 s; the first chunk's beats are the ticks on the half
        # second, the later chunks would pick the ones in between (offset 1)
        return tempo.Tracked(120.0, np.arange(0, len(y) / 10, 0.25), step=2, offset=0 if chunk == 1 else 1)

    monkeypatch.setattr(tempo, "track", fake_track)
    beats = tempo.track_stretch([Path("x")], 0.0, 100.0, chunk_seconds=40, overlap_seconds=10)
    assert beats == np.arange(0, 100, 0.5).tolist()


def test_continuing_offset() -> None:
    tracked = tempo.Tracked(90.0, np.arange(0, 20, 1 / 3), step=2, offset=1)
    assert tracked.beats().tolist() == pytest.approx(np.arange(1 / 3, 20, 2 / 3).tolist())
    # nothing before: the offset on the strongest onsets
    assert tempo.continuing_offset(tracked, []) == 1
    # the chunk before left its beats on the even ticks (give or take a little)
    assert tempo.continuing_offset(tracked, [0.01, 0.66, 1.34, 2.0]) == 0
    assert tempo.continuing_offset(tracked, [0.34, 1.0, 1.66]) == 1
    # every tick is a beat: nothing to choose
    assert tempo.continuing_offset(tempo.Tracked(180.0, np.arange(0, 20, 1 / 3)), [0.1, 0.4]) == 0


def onsets(times: Sequence[float], seconds: float, frames_per_second: float,
           weight: Callable[[int], float] = lambda i: 1.0) -> np.ndarray:
    """An onset strength with a spike at each of `times`."""
    out = np.zeros(int(seconds * frames_per_second))
    for i, t in enumerate(times):
        out[int(round(t * frames_per_second))] += weight(i)
    return out


FPS = tempo.SAMPLE_RATE / tempo.HOP_LENGTH


def test_the_pulse_of_four_four_is_whatever_is_played_most_evenly() -> None:
    # hits on every quarter at 120 BPM and nothing between: the quarter is the pulse
    quarters = onsets(np.arange(0, 60, 0.5), 60, FPS)
    rate, multiple = tempo.pulse_rate(quarters, FPS, 117.5)   # the tempo estimate is a little off
    assert multiple == 1 and rate == pytest.approx(120.0, abs=0.2)
    # hats on the eighths between them, quieter: the eighth is
    eighths = onsets(np.arange(0, 60, 0.25), 60, FPS, weight=lambda i: 0.6 if i % 2 else 1.0)
    rate, multiple = tempo.pulse_rate(eighths, FPS, 117.5)
    assert multiple == 2 and rate == pytest.approx(240.0, abs=0.4)
    # triplets: three to the beat
    triplets = onsets(np.arange(0, 60, 0.6 / 3), 60, FPS, weight=lambda i: 1.0 if i % 3 == 0 else 0.7)
    rate, multiple = tempo.pulse_rate(triplets, FPS, 100.0)
    assert multiple == 3 and rate == pytest.approx(300.0, abs=0.5)


def test_the_pulse_of_mixed_meter_is_the_eighth_note() -> None:
    """4/4 + 7/8 with hits two eighths apart, an eighth early every second bar:
    no hit ever says "eighth note", but only the eighth-note grid holds them all."""
    eighth = 60 / 176
    times = [(15 * phrase + n) * eighth for phrase in range(22) for n in (0, 2, 4, 6, 8, 10, 12, 13)]
    strength = onsets(times, 15 * 22 * eighth + 1, FPS)
    # the tempo estimate lands near the quarter note (2 eighths), a bit fast: 8 hits to 15 eighths
    rate, multiple = tempo.pulse_rate(strength, FPS, 91.0)
    assert multiple == 2 and rate == pytest.approx(176.0, abs=0.3)
    # the pulse is never taken faster than MAX_PULSE_BPM, even where something is
    fast = onsets(np.arange(0, 60, 60 / 480), 60, FPS, weight=lambda i: 0.8 if i % 2 else 1.0)
    rate, multiple = tempo.pulse_rate(fast, FPS, 240.0)
    assert multiple == 1 and rate == pytest.approx(240.0, abs=0.5)


def test_beat_step() -> None:
    # nothing before: the multiple the pulse was found at
    assert tempo.beat_step(176.0, 2, None) == 2
    # the chunk before was at 88: every second tick, whatever this chunk's own tempo estimate said
    assert tempo.beat_step(176.0, 4, 88.0) == 2
    assert tempo.beat_step(180.0, 1, 88.0) == 2      # and the band may have sped up a little
    assert tempo.beat_step(300.0, 2, 100.0) == 3
    # another song altogether: no way to carry on, so again the multiple
    assert tempo.beat_step(176.0, 2, 120.0) == 2


def track_drums(monkeypatch: pytest.MonkeyPatch, y: np.ndarray, seconds: float) -> np.ndarray:
    """The beats of `y` as the job tracks a stretch: in chunks, joined."""

    def mix_span(paths, start, duration, should_stop=None):  # noqa: ANN001
        a = int(start * tempo.SAMPLE_RATE)
        span = y[a:a + int(duration * tempo.SAMPLE_RATE)].copy()
        peak = float(np.max(np.abs(span))) if len(span) else 0.0
        return span / peak if peak > 0 else span

    monkeypatch.setattr(tempo, "mix_span", mix_span)
    return np.array(tempo.track_stretch([Path("x")], 0.0, seconds))


def uneven(beats: np.ndarray, expected: float | np.ndarray, tolerance: float = 0.1) -> float:
    """The share of beat intervals more than `tolerance` (as a ratio) off `expected` seconds."""
    intervals = np.diff(beats)
    return float(np.mean(np.abs(intervals / expected - 1) > tolerance))


def test_steady_four_four_drums(monkeypatch: pytest.MonkeyPatch) -> None:
    y, _ = drums.play(90, drums.steady(240), [drums.FOUR_FOUR])     # 120 BPM, hats on the eighths
    beats = track_drums(monkeypatch, y, 90)
    inside = beats[(beats > 5) & (beats < 85)]
    assert 60 / np.mean(np.diff(inside)) == pytest.approx(120.0, rel=0.002)
    assert uneven(inside, 0.5) == 0
    # on the beat (kick and snare), not on the hats between: eighths fall every 0.25 s from 0.5 s
    assert np.all(np.abs((inside - 0.5 + 0.125) % 0.5 - 0.125) < 0.05)


def test_mixed_meter_drums_get_even_beats(monkeypatch: pytest.MonkeyPatch) -> None:
    """4/4 + 7/8 with kick and snare only, at 176 eighths a minute. Tracked at
    the quarter note (as this was before the pulse), one beat in four came out
    three quarters as long, and the backend's drift read -11% for a machine
    that does not drift."""
    y, _ = drums.play(150, drums.steady(176), [drums.FOUR_FOUR, drums.SEVEN_EIGHT], hat=0)
    beats = track_drums(monkeypatch, y, 150)
    inside = beats[(beats > 5) & (beats < 145)]
    quarter = 2 * 60 / 176
    assert 60 / np.mean(np.diff(inside)) == pytest.approx(88.0, rel=0.003)
    # every beat two eighths after the last one, at the joins between chunks too (two of them here)
    assert uneven(inside, quarter) == 0
    # and the same from the first third to the last: no drift
    third = len(inside) // 3
    assert np.mean(np.diff(inside[:third])) == pytest.approx(float(np.mean(np.diff(inside[-third:]))), rel=0.003)


def test_mixed_meter_drums_that_speed_up(monkeypatch: pytest.MonkeyPatch) -> None:
    """The same song played from 150 to 180 eighths a minute: the beats follow."""
    faster = drums.speeding_up(150, 180, 150)
    y, _ = drums.play(150, faster, [drums.FOUR_FOUR, drums.SEVEN_EIGHT])
    beats = track_drums(monkeypatch, y, 150)
    inside = beats[(beats > 5) & (beats < 145)]
    intervals = np.diff(inside)
    # tracked at the eighth or at the quarter, the whole way through
    per_beat = round(float(np.median(intervals)) / (60 / 165))
    assert per_beat in (1, 2)
    expected = per_beat * 60 / np.array([faster(t) for t in inside[:-1]])
    assert uneven(inside, expected) < 0.02
    third = len(intervals) // 3
    sped_up = float(np.mean(intervals[:third]) / np.mean(intervals[-third:]))
    assert sped_up == pytest.approx((150 + 30 * 5 / 6) / (150 + 30 / 6), rel=0.02)   # +13%


def test_silence_and_scraps_track_nothing() -> None:
    assert tempo.track(np.zeros(tempo.SAMPLE_RATE // 2, dtype=np.float32)).bpm == 0
    silence = tempo.track(np.zeros(5 * tempo.SAMPLE_RATE, dtype=np.float32))
    assert silence.bpm == 0 and len(silence.beats()) == 0
