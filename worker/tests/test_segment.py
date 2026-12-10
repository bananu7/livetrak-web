"""Segmentation on synthetic level curves: no audio involved."""

import numpy as np
import pytest

from livetrak_worker.segment import (
    Params, Span, combine_levels, drop_overlapping, drop_rejected, is_drum_track, merge_gaps, playing_stretches,
    runs, segment,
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


def test_drop_rejected() -> None:
    spans = [Span(0, 100, 0.5), Span(200, 300, 0.5), Span(400, 500, 0.5)]
    # the same span again, give or take the tolerance
    assert drop_rejected(spans, [(202, 297)]) == [spans[0], spans[2]]
    # one edge moved further than the tolerance: a different span
    assert drop_rejected(spans, [(200, 290)]) == spans
    # overlapping or containing isn't enough
    assert drop_rejected(spans, [(150, 450)]) == spans
    assert drop_rejected(spans, [(200, 300)], tolerance=0) == [spans[0], spans[2]]
    assert drop_rejected(spans, []) == spans


def test_params_are_tunable() -> None:
    levels = curve((60, QUIET), (30, LOUD), (60, QUIET))
    assert segment(levels) == []
    assert len(segment(levels, params=Params(min_span_seconds=20))) == 1


# --- step 5: over-long spans re-split on the drums ------------------------------
# Songs back to back with the guitars noodling in between: the combined level
# never drops, only the drums do.

DRUMS_ON, DRUMS_OFF = -20.0, -45.0


def back_to_back(*parts: tuple[float, bool]) -> tuple[np.ndarray, np.ndarray]:
    """(seconds, drums playing?) pieces inside one loud stretch, with silence around it."""
    combined = curve((60, QUIET), *[(sec, LOUD) for sec, _ in parts], (60, QUIET), seed=1)
    drums = curve((60, -70.0), *[(sec, DRUMS_ON if on else DRUMS_OFF) for sec, on in parts], (60, -70.0), seed=2)
    return combined, drums


def test_back_to_back_songs_split_where_the_drums_stop() -> None:
    combined, drums = back_to_back((240, True), (20, False), (200, True), (15, False), (260, True))
    assert len(segment(combined)) == 1  # one 12-minute span without the drums
    spans = segment(combined, drum_levels_db=drums)
    assert approx(spans) == [
        pytest.approx((60, 300), abs=3), pytest.approx((320, 520), abs=3), pytest.approx((535, 795), abs=3),
    ]
    assert all(s.confidence > 0.6 for s in spans)


def test_a_song_of_plausible_length_is_not_split() -> None:
    # a 6-minute song whose drums stop for a 20 s breakdown stays whole
    combined, drums = back_to_back((170, True), (20, False), (170, True))
    assert len(segment(combined, drum_levels_db=drums)) == 1


def test_a_drumless_section_is_its_own_less_confident_region() -> None:
    combined, drums = back_to_back((240, True), (10, False), (150, False), (240, True))
    spans = segment(combined, drum_levels_db=drums)
    assert approx(spans) == [
        pytest.approx((60, 300), abs=3), pytest.approx((300, 460), abs=3), pytest.approx((460, 700), abs=3),
    ]
    assert spans[1].confidence < min(spans[0].confidence, spans[2].confidence)


def test_a_short_drum_run_joins_a_close_song_but_not_a_far_one() -> None:
    # 30 s of drums 10 s after a song: part of it (an ending); one alone in a
    # long drumless stretch stays in that stretch
    combined, drums = back_to_back((240, True), (10, False), (30, True), (100, False), (30, True), (100, False),
                                   (240, True))
    spans = segment(combined, drum_levels_db=drums)
    assert approx(spans) == [
        pytest.approx((60, 340), abs=3), pytest.approx((340, 570), abs=3), pytest.approx((570, 810), abs=3),
    ]


def test_no_drums_at_all_leaves_long_spans_whole() -> None:
    combined, _ = back_to_back((240, True), (20, False), (240, True))
    spans = segment(combined, drum_levels_db=np.full(len(combined), -80.0))
    assert len(spans) == 1


def test_playing_stretches_cover_all_playing_and_break_at_pauses() -> None:
    # 0.5 s frames: quiet, 60 s loud, 3 s pause (stays inside), 30 s loud, 20 s quiet,
    # a 5 s burst (too short), 30 s quiet, then 40 s of soft playing 15 dB under the loud level
    quiet, loud, soft = -70.0, -20.0, -35.0
    levels = np.array([quiet] * 40 + [loud] * 120 + [quiet] * 6 + [loud] * 60 + [quiet] * 40
                      + [loud] * 10 + [quiet] * 60 + [soft] * 80 + [quiet] * 40)
    stretches = playing_stretches(levels)
    assert stretches == [pytest.approx((18, 115), abs=1.5), pytest.approx((166, 210), abs=1.5)]
    # the song spans would drop the soft part (under 45 s); the beat map keeps it
    assert len(segment(levels)) == 1


def test_playing_stretches_without_contrast() -> None:
    assert playing_stretches(np.full(600, -20.0)) == [(0.0, 300.0)]  # one take, start to end
    assert playing_stretches(np.full(600, -90.0)) == []              # nothing recorded
    assert playing_stretches(np.zeros(0)) == []
