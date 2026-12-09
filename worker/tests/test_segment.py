"""Segmentation on synthetic level curves: no audio involved."""

import numpy as np
import pytest

from livetrak_worker.segment import (
    Params, Span, combine_levels, drop_overlapping, is_drum_track, merge_gaps, runs, segment,
)

FS = 0.5  # seconds per frame
QUIET, LOUD = -60.0, -15.0


def curve(*parts: tuple[float, float], noise: float = 1.5, seed: int = 0) -> np.ndarray:
    """Concatenates (seconds, dB) pieces, with a little jitter so it isn't perfectly flat."""
    rng = np.random.default_rng(seed)
    x = np.concatenate([np.full(round(sec / FS), db) for sec, db in parts])
    return x + rng.normal(0, noise, len(x))


def approx(spans: list[Span]) -> list[tuple[float, float]]:
    return [(s.start, s.end) for s in spans]


def test_silence_music_silence() -> None:
    spans = segment(curve((60, QUIET), (180, LOUD), (60, QUIET)))
    assert len(spans) == 1
    assert spans[0].start == pytest.approx(60, abs=2)
    assert spans[0].end == pytest.approx(240, abs=2)
    assert 0.7 < spans[0].confidence <= 1


def test_two_songs() -> None:
    spans = segment(curve((30, QUIET), (120, LOUD), (40, QUIET), (200, LOUD - 5), (30, QUIET)))
    assert approx(spans) == [pytest.approx((30, 150), abs=2), pytest.approx((190, 390), abs=2)]


def test_short_gap_is_merged() -> None:
    # a 5 s break inside a song (a stop, a quiet bar) doesn't split it
    spans = segment(curve((60, QUIET), (100, LOUD), (5, QUIET), (100, LOUD), (60, QUIET)))
    assert len(spans) == 1
    assert spans[0].end - spans[0].start == pytest.approx(205, abs=3)


def test_long_gap_splits() -> None:
    spans = segment(curve((60, QUIET), (100, LOUD), (20, QUIET), (100, LOUD), (60, QUIET)))
    assert len(spans) == 2


def test_short_span_is_dropped() -> None:
    # a 20 s riff between songs isn't a take
    spans = segment(curve((60, QUIET), (120, LOUD), (40, QUIET), (20, LOUD), (40, QUIET), (120, LOUD), (60, QUIET)))
    assert len(spans) == 2
    assert all(s.end - s.start > 100 for s in spans)


def test_snaps_to_marker_within_3_seconds() -> None:
    levels = curve((60, QUIET), (180, LOUD), (60, QUIET))
    spans = segment(levels, markers=[58.2, 241.9, 400.0])
    assert approx(spans) == [(58.2, 241.9)]
    unsnapped = segment(levels)[0]
    assert spans[0].confidence >= unsnapped.confidence


def test_ignores_far_markers() -> None:
    spans = segment(curve((60, QUIET), (180, LOUD), (60, QUIET)), markers=[50.0, 250.0])
    assert spans[0].start == pytest.approx(60, abs=2)
    assert spans[0].end == pytest.approx(240, abs=2)


def test_threshold_adapts_to_gain() -> None:
    a = segment(curve((60, QUIET), (180, LOUD), (60, QUIET)))
    b = segment(curve((60, QUIET - 20), (180, LOUD - 20), (60, QUIET - 20)))
    assert len(a) == len(b) == 1
    assert approx(a)[0] == pytest.approx(approx(b)[0], abs=1)


def test_no_structure_no_spans() -> None:
    assert segment(curve((600, LOUD))) == []
    assert segment(curve((600, QUIET))) == []
    assert segment(np.zeros(0)) == []


def test_clean_take_is_more_confident_than_a_fuzzy_one() -> None:
    clean = segment(curve((60, QUIET), (180, LOUD), (60, QUIET)))[0]
    # noodling around the take: short loud bursts between quiet bits
    noodle = [(1, -30.0), (3, -55.0)] * 15
    fuzzy = segment(curve((60, QUIET), *noodle, (180, LOUD), *noodle, (60, QUIET)))
    assert len(fuzzy) == 1
    assert fuzzy[0].confidence < clean.confidence


def test_take_cut_off_by_recording_start() -> None:
    spans = segment(curve((120, LOUD), (60, QUIET), (120, LOUD), (60, QUIET)))
    assert spans[0].start == 0
    assert spans[0].confidence < spans[1].confidence


def test_combine_levels_weights_drums() -> None:
    quiet = np.full(10, 0.001)
    loud = np.full(10, 0.1)
    # the drum track (weight 3) playing alone moves the mix more than a guitar alone
    drums_only = combine_levels([loud, quiet], [3.0, 1.0])
    gtr_only = combine_levels([quiet, loud], [3.0, 1.0])
    assert drums_only[0] > gtr_only[0]
    # tracks of different lengths: the shorter counts as silence past its end
    assert len(combine_levels([loud, loud[:4]], [1.0, 1.0])) == 10


@pytest.mark.parametrize("name", ["Kick", "kick in", "SN top", "Snare", "BD", "OHL", "OH R", "Ovh",
                                  "Overheads", "Tom 1", "tom2", "HH", "Hi-hat", "Drums", "drumkit", "Perc"])
def test_drum_names(name: str) -> None:
    assert is_drum_track(name)


@pytest.mark.parametrize("name", ["Bartek gtr", "Bass", "Vox", "Tommy vox", "Keys", "Synth", "Ohm amp", "Shaker mic"])
def test_not_drum_names(name: str) -> None:
    assert not is_drum_track(name)


def test_runs_and_merge() -> None:
    mask = np.array([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1], dtype=bool)
    assert runs(mask) == [(1, 3), (5, 6), (10, 12)]
    assert merge_gaps(runs(mask), 3) == [(1, 6), (10, 12)]


def test_drop_overlapping() -> None:
    spans = [Span(0, 100, 0.5), Span(100, 200, 0.5), Span(300, 400, 0.5)]
    assert drop_overlapping(spans, [(150, 160)]) == [spans[0], spans[2]]
    assert drop_overlapping(spans, [(200, 300)]) == spans  # touching isn't overlapping


def test_params_are_tunable() -> None:
    levels = curve((60, QUIET), (30, LOUD), (60, QUIET))
    assert segment(levels) == []
    assert len(segment(levels, params=Params(min_span_seconds=20))) == 1
