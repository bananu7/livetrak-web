"""The parameter search: candidates, the objective, leave one session out,
and the command line, on synthetic envelopes (no audio)."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from livetrak_worker import evaluate as ev
from livetrak_worker import segment as seg
from livetrak_worker import tune
from livetrak_worker.evaluate import TruthRegion

from .test_evaluate import fake_audio, truth_session  # noqa: F401  (the fixture)

A, B, C = "270103_100000", "270110_100000", "270117_100000"


def test_parse_axis() -> None:
    assert tune.parse_axis("merge_gap_seconds=4:6:0.5") == ("merge_gap_seconds", [4.0, 4.5, 5.0, 5.5, 6.0])
    assert tune.parse_axis("threshold_fraction=0.4:0.6:0.1") == ("threshold_fraction", [0.4, 0.5, 0.6])
    assert tune.parse_axis("min_span_seconds=45,60,45") == ("min_span_seconds", [45.0, 60.0])
    for bad in ("nonsense=1", "min_span_seconds", "min_span_seconds=a,b", "min_span_seconds=5:1:1",
                "min_span_seconds=1:5:0", "min_span_seconds=1:5"):
        with pytest.raises(SystemExit, match="--grid"):
            tune.parse_axis(bad)
    # the envelopes have one frame length; the job refuses another
    with pytest.raises(SystemExit, match="--grid"):
        tune.parse_axis("frame_seconds=0.25,0.5")


def test_candidates_grid_and_random() -> None:
    axes = {"merge_gap_seconds": [4.0, 8.0], "min_span_seconds": [30.0, 45.0, 60.0]}
    grid = tune.candidates(axes)
    assert len(grid) == 6 and grid[0] == {"merge_gap_seconds": 4.0, "min_span_seconds": 30.0}
    assert tune.candidates({}) == []

    some = tune.candidates(axes, 4, seed=1)
    assert len(some) == 4 and all(c in grid for c in some)
    assert len({tuple(c.items()) for c in some}) == 4                     # no repeats
    assert some == tune.candidates(axes, 4, seed=1) != tune.candidates(axes, 4, seed=2)
    assert tune.candidates(axes, 6, seed=1) == grid                       # all of it: no need to draw


@pytest.fixture
def three_sessions(fake_audio: SimpleNamespace) -> SimpleNamespace:  # noqa: F811
    """A has a 50 s song and a 30 s burst; B and C a longer song and 48 s / 50 s
    of playing nobody tagged. Dropping everything under 55 s is perfect on B
    and C and loses A's song."""
    fake_audio.add(A, [(10, 60), (120, 150)])
    fake_audio.add(B, [(10, 80), (100, 148)])
    fake_audio.add(C, [(10, 90), (110, 160)])
    fake_audio.sessions = [
        truth_session(1, A, regions=(TruthRegion(1, 10, 60, source="auto"),)),
        truth_session(2, B, regions=(TruthRegion(2, 10, 80, source="auto"),)),
        truth_session(3, C, regions=(TruthRegion(3, 10, 90),)),
    ]
    return fake_audio


def test_search_objective_and_leave_one_out(three_sessions: SimpleNamespace) -> None:
    changes = tune.candidates(dict([tune.parse_axis("min_span_seconds=25,45,55,65")]))
    trials = tune.search(three_sessions.sessions, changes, session_root=three_sessions.root)
    # the baseline first, and the candidate equal to it (45) not run twice
    assert [t.changes for t in trials] == [{}, {"min_span_seconds": 25.0}, {"min_span_seconds": 55.0},
                                           {"min_span_seconds": 65.0}]
    assert len(three_sessions.calls) == 9  # 3 sessions x 3 tracks, decoded once for all candidates
    baseline, low, high, higher = trials

    r = baseline.metrics()["regions"]
    assert (r["golden"], r["predicted"], r["matched"], r["missed"], r["invented"]) == (3, 5, 3, 0, 2)
    assert baseline.metrics([A])["regions"]["f"] == 1.0
    r = high.metrics()["regions"]
    assert (r["predicted"], r["matched"], r["missed"], r["invented"]) == (2, 2, 1, 0)

    # a missed song rules a candidate out, whatever its F
    assert high.metrics()["regions"]["f"] > baseline.metrics()["regions"]["f"]
    assert high.key() is None and higher.key() is None
    assert high.key([B, C]) == (1.0, 1.0, -1)          # ... but not where it misses none
    assert low.key() < baseline.key()                  # more invented regions: lower F
    assert tune.best(trials) is baseline
    assert tune.best(trials, [B, C]) is high           # 55 and 65 tie: the first one

    folds = tune.leave_one_out(trials)
    assert [(f.held_out, f.chosen.changes) for f in folds] == [
        (A, {"min_span_seconds": 55.0}), (B, {}), (C, {})]
    # what looked best on B and C loses the song of A: the search does not hold out of sample
    after = tune.held_out(folds)
    r = after.metrics()["regions"]
    assert (r["matched"], r["missed"], r["predicted"]) == (2, 1, 4)
    assert (sum(baseline.well.values()), sum(after.well.values())) == (3, 2)

    text = tune.report(trials)
    assert "4 candidates (2 miss no golden region), 3 session(s)" in text
    lines = [line.split() for line in text.splitlines()]
    assert ["(baseline)", "0.750", "3", "3", "5", "0", "0", "0", "2"] in [line[:9] for line in lines]
    assert not any(line[:1] == ["min_span_seconds=55"] for line in lines[:8])   # infeasible: not in the ranking
    assert [A, "others,", "baseline"] in [line[:3] for line in lines]
    assert ["others,", "chosen", "min_span_seconds=55", "1.000"] in [line[:4] for line in lines]
    total = next(i for i, line in enumerate(lines) if line[:1] == ["TOTAL"])
    assert lines[total][:4] == ["TOTAL", "held", "out,", "baseline"] and lines[total][4] == "0.750"
    assert lines[total + 1][:6] == ["held", "out,", "chosen", "0.571", "2", "2"] and lines[total + 1][9] == "1"  # missed

    data = tune.to_json(trials, seg.Params(), {"min_span_seconds": [25.0, 45.0, 55.0, 65.0]})
    assert data["best"] == {} and data["sessions"] == [A, B, C]
    assert [f["chosen"] for f in data["folds"]] == [{"min_span_seconds": 55.0}, {}, {}]
    assert data["folds"][0]["metrics"]["regions"]["missed"] == 1 and data["heldOut"]["regions"]["missed"] == 1
    assert [t["feasible"] for t in data["trials"]] == [True, True, False, False]
    assert data["trials"][0]["counts"][A]["regions"]["golden_kinds"]["matched"] == 1
    assert data["trials"][0]["well"] == {A: 1, B: 1, C: 1} and data["trials"][2]["well"][A] == 0


def test_a_tie_keeps_the_baseline(three_sessions: SimpleNamespace) -> None:
    # nothing here is re-split on the drums, so these change no proposal
    changes = tune.candidates(dict([tune.parse_axis("drum_gap_seconds=3,8"), tune.parse_axis("drum_join_seconds=10,30")]))
    trials = tune.search(three_sessions.sessions, changes, session_root=three_sessions.root)
    assert len(trials) == 5 and len({t.key() for t in trials[1:]}) == 1
    assert tune.best(trials) is trials[0]
    assert all(f.chosen is trials[0] for f in tune.leave_one_out(trials))


def test_search_starts_from_the_given_parameters(three_sessions: SimpleNamespace) -> None:
    base = ev.parse_params(["min_span_seconds=25"])
    trials = tune.search(three_sessions.sessions, [{"min_span_seconds": 45.0}, {"min_span_seconds": 25.0}], base,
                         session_root=three_sessions.root)
    assert [t.changes for t in trials] == [{}, {"min_span_seconds": 45.0}]
    assert trials[0].metrics()["regions"]["predicted"] == 6 and tune.best(trials) is trials[1]


def test_found_well_wants_more_than_half_a_song(fake_audio: SimpleNamespace) -> None:  # noqa: F811
    # the song is 100 s; the proposal covers 60 s of it: matched for region F, not found well
    fake_audio.add(A, [(10, 70)])
    session = truth_session(1, A, regions=(TruthRegion(1, 10, 110),))
    [trial] = tune.search([session], [], session_root=fake_audio.root)
    assert trial.metrics()["regions"]["matched"] == 1 and trial.well == {A: 0}


def test_one_session_has_no_folds(three_sessions: SimpleNamespace) -> None:
    trials = tune.search(three_sessions.sessions[:1], [], session_root=three_sessions.root)
    assert tune.leave_one_out(trials) == []
    assert "needs at least two sessions" in tune.report(trials)


def test_cli(three_sessions: SimpleNamespace, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    truth = tmp_path / "truth.json"
    ev.write_truth(ev.Truth((*three_sessions.sessions, truth_session(9, "270124_100000", golden=False))), truth)
    common = ["--truth", str(truth), "--session-root", str(three_sessions.root), "--cache-dir", str(tmp_path / "cache")]
    out = tmp_path / "out" / "search.json"

    assert tune.main([*common, "--grid", "min_span_seconds=25:65:10", "--out", str(out)]) == 0
    printed = capsys.readouterr().out
    assert "5 candidates (3 miss no golden region)" in printed and f"every trial: {out}" in printed
    assert "270124_100000" not in printed  # only the golden sessions
    data = json.loads(out.read_text())
    assert data["version"] == tune.SEARCH_VERSION and len(data["trials"]) == 5
    assert data["axes"] == {"min_span_seconds": [25.0, 35.0, 45.0, 55.0, 65.0]}
    assert data["base"]["min_span_seconds"] == 45.0 and set(data["git"]) == {"commit", "dirty"}

    assert tune.main([*common, "--grid", "min_span_seconds=25:65:10", "--grid", "merge_gap_seconds=4,8",
                      "--random", "3", "--sessions", B, C, "--param", "min_span_seconds=35"]) == 0
    printed = capsys.readouterr().out
    assert "4 candidates" in printed and "2 session(s)" in printed and A not in printed

    with pytest.raises(SystemExit, match="at least one --grid"):
        tune.main(common)
    with pytest.raises(SystemExit, match="not golden sessions in the truth: 270124_100000"):
        tune.main([*common, "--grid", "min_span_seconds=45,55", "--sessions", "270124_100000"])
