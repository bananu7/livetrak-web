"""The evaluation harness: metric definitions on hand-built cases, the truth
file, the no-write store, the feature cache, and whole runs (on synthetic
envelopes, and on the encoded session of test_pipeline)."""

from __future__ import annotations

import dataclasses
import json
import os
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest

from livetrak_worker import evaluate as ev
from livetrak_worker import jobs
from livetrak_worker import segment as seg
from livetrak_worker.db import Session, Store, Track
from livetrak_worker.evaluate import Guess, TruthRegion, TruthSession

from .test_pipeline import FOLDER, SID, session_root  # noqa: F401  (the fixture)

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")


# --- boundaries ---------------------------------------------------------------

def test_boundary_hits_within_tolerance_inclusive() -> None:
    assert ev.boundary_hits([10, 100], [14, 106], 5) == 1
    assert ev.boundary_hits([10, 100], [14, 106], 10) == 2
    assert ev.boundary_hits([10], [15], 5) == 1      # exactly the tolerance counts
    assert ev.boundary_hits([10], [15.01], 5) == 0
    assert ev.boundary_hits([], [15], 5) == 0
    assert ev.boundary_hits([15], [], 5) == 0


def test_boundary_hits_are_one_to_one() -> None:
    # two predictions near one golden start: one hit, not two
    assert ev.boundary_hits([98, 102], [100], 5) == 1
    # and the other way round
    assert ev.boundary_hits([100], [98, 102], 5) == 1
    # a greedy nearest-first pairing would take (6, 5) and strand 0; the sweep pairs both
    assert ev.boundary_hits([0, 6], [5, 11], 5) == 2
    # order of the input doesn't matter
    assert ev.boundary_hits([300, 10], [12, 500, 297], 5) == 2


def test_prf_and_empty_sides() -> None:
    assert ev.prf(2, 4, 2) == {"hits": 2, "predicted": 4, "golden": 2, "precision": 0.5, "recall": 1.0,
                               "f": pytest.approx(2 / 3)}
    assert ev.prf(0, 3, 2)["f"] == 0.0
    nothing_predicted = ev.prf(0, 0, 2)
    assert nothing_predicted["precision"] is None and nothing_predicted["recall"] == 0.0
    assert nothing_predicted["f"] is None
    assert ev.prf(0, 0, 0)["f"] is None


# --- region matching ------------------------------------------------------------

def test_iou_overlap_inside() -> None:
    assert ev.iou((0, 100), (50, 150)) == pytest.approx(50 / 150)
    assert ev.iou((0, 100), (100, 200)) == 0.0   # touching is not overlapping
    assert ev.iou((0, 100), (0, 100)) == 1.0
    assert ev.iou((5, 5), (0, 10)) == 0.0        # no length: overlaps nothing
    assert ev.inside((0, 40), (0, 100)) == 1.0
    assert ev.inside((0, 100), (0, 40)) == pytest.approx(0.4)
    assert ev.inside((5, 5), (0, 10)) == 0.0


def test_match_is_one_to_one_best_first() -> None:
    golden = [(0, 100)]
    # both predictions reach IoU 0.5 with the one golden region; the better one gets it
    pairs = ev.match_regions([(0, 60), (5, 100)], golden)
    assert [(pi, gi) for pi, gi, _ in pairs] == [(1, 0)]
    assert pairs[0][2] == pytest.approx(0.95)
    # exactly 0.5 matches, just under doesn't
    assert len(ev.match_regions([(0, 50)], golden)) == 1
    assert ev.match_regions([(0, 49.9)], golden) == []


def kinds(predicted: list, golden: list, rejected: list = ()) -> tuple[list[str], list[str]]:
    found = ev.classify(predicted, golden, rejected)
    return found.golden, found.predicted


def test_matched() -> None:
    assert kinds([(2, 98)], [(0, 100)]) == (["matched"], ["matched"])


def test_split_song() -> None:
    # one song proposed as two pieces, neither good enough to match it
    assert kinds([(0, 40), (60, 100)], [(0, 100)]) == (["split"], ["fragment", "fragment"])
    # one piece matches: the song is matched, the other piece is still a fragment
    assert kinds([(0, 70), (75, 100)], [(0, 100)]) == (["matched"], ["matched", "fragment"])


def test_glued_songs() -> None:
    # three songs back to back came out as one region
    golden = [(0, 100), (110, 210), (220, 320)]
    assert kinds([(0, 320)], golden) == (["glued"] * 3, ["glued"])


def test_glued_matched_comes_first() -> None:
    # a long and a short song in one prediction, which still matches the long one
    assert kinds([(0, 120)], [(0, 100), (100, 120)]) == (["matched", "glued"], ["matched"])


def test_missed_and_misbounded() -> None:
    assert kinds([], [(0, 100)]) == (["missed"], [])
    # found, but so far off that it is neither a match, a piece, nor a glue
    assert kinds([(80, 300)], [(0, 100)]) == (["missed"], ["misbounded"])


def test_single_fragment_is_not_a_split() -> None:
    # one short proposal inside a long song: the song is missed, not split
    assert kinds([(100, 160)], [(0, 300)]) == (["missed"], ["fragment"])


def test_invented_and_rejected() -> None:
    golden = [(0, 100)]
    rejected = [(500, 600)]
    predicted = [(1, 99), (505, 598), (700, 800)]
    assert kinds(predicted, golden, rejected) == (["matched"], ["matched", "invented_rejected", "invented"])
    # a rejected region only explains a proposal of (about) the same span
    assert kinds([(500, 900)], golden, rejected) == (["matched"][:0] + ["missed"], ["invented"])
    # touching a golden region while matching a rejected one: the rejected region explains it
    assert kinds([(95, 200)], golden, [(100, 200)]) == (["missed"], ["invented_rejected"])


def test_every_region_gets_exactly_one_kind() -> None:
    rng = np.random.default_rng(3)
    for _ in range(200):
        def regions(n: int) -> list[tuple[float, float]]:
            starts = np.sort(rng.uniform(0, 3000, n))
            return [(float(s), float(s + rng.uniform(1, 400))) for s in starts]
        golden, predicted, rejected = regions(rng.integers(0, 8)), regions(rng.integers(0, 8)), regions(2)
        counts = ev.count_regions(predicted, golden, rejected)["regions"]
        assert sum(counts["golden_kinds"].values()) == len(golden)
        assert sum(counts["predicted_kinds"].values()) == len(predicted)
        assert counts["golden_kinds"]["matched"] == counts["predicted_kinds"]["matched"]
        assert set(counts["golden_kinds"]) == set(ev.GOLDEN_KINDS)
        assert set(counts["predicted_kinds"]) == set(ev.PREDICTED_KINDS)


def test_counts_and_derived_metrics() -> None:
    golden = [(0, 100), (200, 300), (400, 500), (510, 600), (800, 900)]
    predicted = [(3, 100), (200, 240), (260, 300), (400, 600), (1000, 1100), (1200, 1300)]
    rejected = [(1001, 1099)]
    m = ev.derive(ev.count_regions(predicted, golden, rejected))
    r = m["regions"]
    assert (r["golden"], r["predicted"], r["rejected"]) == (5, 6, 1)
    # (400, 600) holds both (400, 500) and (510, 600) and reaches IoU 0.5 with the first
    assert (r["matched"], r["split"], r["glued"], r["missed"]) == (2, 1, 1, 1)
    assert (r["predicted_glued"], r["predicted_fragment"], r["predicted_misbounded"]) == (0, 2, 0)
    assert (r["invented"], r["invented_rejected"]) == (1, 1)
    assert r["precision"] == pytest.approx(2 / 6) and r["recall"] == pytest.approx(2 / 5)
    assert r["f"] == pytest.approx(2 * (2 / 6) * (2 / 5) / (2 / 6 + 2 / 5))
    assert r["mean_iou"] == pytest.approx((0.97 + 0.5) / 2)
    assert r["mean_start_error"] == pytest.approx(1.5) and r["mean_end_error"] == pytest.approx(50)
    # starts: 3~0, 200~200, 400~400 within 5 s; 260 is no start, 510 and 800 have none
    assert m["boundaries"]["5"]["start"]["hits"] == 3
    assert m["boundaries"]["5"]["end"]["hits"] == 3   # 100, 300, 600
    both = m["boundaries"]["5"]["both"]
    assert (both["hits"], both["predicted"], both["golden"]) == (6, 12, 10)
    assert both["precision"] == pytest.approx(0.5) and both["recall"] == pytest.approx(0.6)
    assert m["boundaries"]["10"]["start"]["hits"] == 3
    assert m["song_id"] is None


def test_totals_are_micro_averaged() -> None:
    a = ev.count_regions([(0, 100)], [(0, 100)])                         # 1 of 1
    b = ev.count_regions([], [(0, 100), (200, 300), (400, 500)])           # 0 of 3
    total = ev.derive(ev.add_counts(a, b))
    assert total["regions"]["recall"] == pytest.approx(1 / 4)             # not the mean of 1 and 0
    assert total["regions"]["precision"] == 1.0
    assert total["boundaries"]["5"]["start"]["golden"] == 4
    assert ev.add_counts(None, a) == a


# --- song identification scoring -----------------------------------------------------

def test_score_guesses() -> None:
    truth = [1, 2, 3, 4]
    guesses = [Guess(1, 0.95), Guess(9, 0.85), Guess(3, 0.35), Guess(None, 0.0)]
    c = ev.score_guesses(truth, guesses, known={1, 2, 3})
    assert (c["n"], c["correct"], c["seen"], c["correct_seen"]) == (4, 2, 3, 2)
    assert c["thresholds"]["0.0"] == {"answered": 3, "correct": 2}   # no answer is never "answered"
    assert c["thresholds"]["0.3"] == {"answered": 3, "correct": 2}
    assert c["thresholds"]["0.4"] == {"answered": 2, "correct": 1}
    assert c["thresholds"]["0.9"] == {"answered": 1, "correct": 1}
    s = ev.derive({**ev.count_regions([], []), "song_id": {"matched": c}})["song_id"]["matched"]
    assert s["top1"] == 0.5 and s["top1_seen"] == pytest.approx(2 / 3)
    assert s["thresholds"]["0.4"] == {"answered": 2, "correct": 1, "coverage": 0.5, "accuracy": 0.5}
    assert s["thresholds"]["0.9"]["accuracy"] == 1.0 and s["thresholds"]["0.9"]["coverage"] == 0.25
    with pytest.raises(ValueError, match="answered 1 regions, asked about 2"):
        ev.score_guesses([1, 2], [Guess(1, 1.0)], set())


def test_score_guesses_nothing_asked() -> None:
    s = ev.derive({**ev.count_regions([], []), "song_id": {"matched": ev.score_guesses([], [], set())}})
    assert s["song_id"]["matched"]["top1"] is None
    assert s["song_id"]["matched"]["thresholds"]["0.0"]["accuracy"] is None


# --- truth -----------------------------------------------------------------------------

TRACKS = (Track(1, "TRACK01.m4a", "Kick"), Track(2, "TRACK09_10.m4a", "Bass"), Track(3, "TRACK03.m4a", "Vox"))


def truth_session(sid: int = SID, folder: str = FOLDER, golden: bool = True,
                  regions: tuple[TruthRegion, ...] | None = None) -> TruthSession:
    if regions is None:
        regions = (
            TruthRegion(11, 20.0, 85.0, song_id=1, song="Żółta łódź", source="auto", confirmed=True),
            TruthRegion(12, 105.0, 175.0, song_id=2, song="Second", source="manual"),
            TruthRegion(13, 0.0, 15.0, source="auto", rejected=True),
        )
    return TruthSession(sid, folder, golden, TRACKS, (104.0, 140.0), regions)


def test_truth_file_round_trip(tmp_path: Path) -> None:
    truth = ev.Truth((truth_session(), truth_session(8, "261213_101010", golden=False)),
                     exported_at="2026-12-10T10:00:00+00:00")
    path = tmp_path / "truth.json"
    ev.write_truth(truth, path)
    back = ev.read_truth(path)
    assert back.sessions == truth.sessions
    assert back.exported_at == truth.exported_at and back.source == str(path)
    assert [s.folder for s in back.golden] == [FOLDER]
    s = back.sessions[0]
    assert [r.id for r in s.songs] == [11, 12] and [r.id for r in s.rejected] == [13]
    assert "Żółta łódź" in path.read_text(encoding="utf-8")  # titles stay readable


def test_truth_file_of_another_version_is_refused(tmp_path: Path) -> None:
    path = tmp_path / "truth.json"
    path.write_text(json.dumps({"version": 99, "sessions": []}))
    with pytest.raises(ValueError, match="version 99"):
        ev.read_truth(path)


class FakeConnection:
    """Answers the harness's queries from tables in memory, and refuses
    anything that isn't a SELECT."""

    def __init__(self) -> None:
        self.statements: list[str] = []
        self.sessions = [(7, FOLDER, True), (8, "261213_101010", False), (9, "261220_101010", True)]

    def execute(self, sql: str, args: Any = ()) -> SimpleNamespace:
        self.statements.append(sql)
        assert sql.lstrip().lower().startswith("select"), sql
        if "from sessions" in sql:
            rows: list[tuple] = [s for s in self.sessions if s[2] or " or exists" in sql]
            if "folder = any" in sql:
                rows = [s for s in rows if s[1] in args[0] or (not s[2] and " or exists" in sql)]
        elif "from tracks" in sql:
            rows = [(t.id, t.file, t.name) for t in TRACKS] if args[0] == 7 else []
        elif "from markers" in sql:
            rows = [(104.0,), (140.0,)] if args[0] == 7 else []
        else:
            rows = [(11, 20, 85, 1, "First", "auto", True, False), (13, 0, 15, None, None, "auto", False, True)] \
                if args[0] == 7 else []
        return SimpleNamespace(fetchall=lambda: rows)


def test_truth_from_database_only_selects() -> None:
    conn = FakeConnection()
    truth = ev.load_truth_db(conn)
    assert [s.folder for s in truth.sessions] == [FOLDER, "261220_101010"] and truth.source == "database"
    s = truth.sessions[0]
    assert s.golden and s.tracks == TRACKS and s.markers == (104.0, 140.0)
    assert s.regions == (TruthRegion(11, 20.0, 85.0, 1, "First", "auto", True, False),
                         TruthRegion(13, 0.0, 15.0, None, None, "auto", False, True))
    assert len(conn.statements) == 1 + 3 * 2

    assert [s.folder for s in ev.load_truth_db(conn, [FOLDER]).sessions] == [FOLDER]
    labelled = ev.load_truth_db(conn, [FOLDER], include_labelled=True)
    assert [(s.folder, s.golden) for s in labelled.sessions] == [(FOLDER, True), ("261213_101010", False)]


def test_harness_source_has_no_write_statements() -> None:
    """The module's own SQL is SELECTs, and it never builds the store that writes."""
    source = Path(ev.__file__).read_text(encoding="utf-8")
    code = source.split('"""', 2)[2]  # past the module docstring
    for word in ("insert into", "update ", "delete from", "PgStore", "db.connect", "autocommit"):
        assert word not in code, word


# --- the no-write store ------------------------------------------------------------------

def test_recording_store_only_records() -> None:
    session = truth_session()
    store: Store = ev.RecordingStore([session])
    assert store.get_session(SID) == Session(SID, FOLDER) and store.get_session(99) is None
    assert store.get_tracks(SID) == list(TRACKS)
    assert store.get_markers(SID) == [104.0, 140.0]

    spans = [seg.Span(0.0, 14.0, 0.4), seg.Span(21.0, 84.0, 0.9)]
    regions = store.replace_auto_regions(SID, spans)
    # nothing is in the way of a proposal: not the human's regions, not the rejected one it repeats
    assert [(r.start, r.end) for r in regions] == [(0.0, 14.0), (21.0, 84.0)]
    assert all(r.id < 0 for r in regions)
    assert store.proposed == {SID: spans}  # type: ignore[attr-defined]

    store.upsert_analysis(session_id=SID, track_id=1, region_id=None, kind="peaks", version=1,
                          data={"length": 3}, blob=b"abc")
    store.heartbeat()
    assert store.analysis == [{"session_id": SID, "track_id": 1, "region_id": None, "kind": "peaks",  # type: ignore[attr-defined]
                               "version": 1, "data": {"length": 3}, "blob_bytes": 3}]
    assert store.heartbeats == 1  # type: ignore[attr-defined]
    # the truth is untouched, and there is nothing to reach a database with
    assert session == truth_session()
    assert not any("conn" in name for name in vars(store))


# --- synthetic envelopes: runs without audio ------------------------------------------------

def envelope(songs: list[tuple[float, float]], duration: float = 190.0, loud: float = 0.3) -> np.ndarray:
    rms = np.full(int(duration / ev.FRAME_SECONDS), 0.001)
    for a, b in songs:
        rms[int(a / ev.FRAME_SECONDS):int(b / ev.FRAME_SECONDS)] = loud
    return rms


@pytest.fixture
def fake_audio(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """Session folders of empty track files, and an `analyse_track` that
    answers with an envelope per folder and counts its calls."""
    root = tmp_path / "BAIT"
    state = SimpleNamespace(root=root, calls=[], songs={})

    def add(folder: str, songs: list[tuple[float, float]]) -> None:
        (root / folder).mkdir(parents=True)
        for t in TRACKS:
            (root / folder / t.file).write_bytes(b"not audio")
        state.songs[folder] = songs

    def analyse(path: Path, should_stop: Any = None) -> SimpleNamespace:
        state.calls.append(path)
        songs = state.songs[path.parent.name]
        return SimpleNamespace(rms=envelope(songs) if path.name != "TRACK03.m4a" else envelope([], loud=0.001))

    state.add = add
    monkeypatch.setattr(ev, "analyse_track", analyse)
    return state


def test_cache_hit_and_invalidation(fake_audio: SimpleNamespace, tmp_path: Path,
                                    monkeypatch: pytest.MonkeyPatch) -> None:
    fake_audio.add(FOLDER, [(20, 85)])
    path = fake_audio.root / FOLDER / "TRACK01.m4a"
    directory = tmp_path / "cache"

    cache = ev.FeatureCache(directory)
    first = cache.rms(FOLDER, path)
    assert (cache.hits, cache.misses, len(fake_audio.calls)) == (0, 1, 1)
    assert (directory / FOLDER / "TRACK01.m4a.npz").is_file()
    assert not list(directory.rglob("*.tmp"))
    # again in the same process: from memory
    assert cache.rms(FOLDER, path) is first
    assert (cache.hits, cache.misses, len(fake_audio.calls)) == (1, 1, 1)

    # a new process: from disk, the same numbers
    cache = ev.FeatureCache(directory)
    np.testing.assert_array_equal(cache.rms(FOLDER, path), first)
    assert (cache.hits, cache.misses, len(fake_audio.calls)) == (1, 0, 1)

    # the file changed size: computed again, and the entry replaced
    path.write_bytes(b"other audio, longer")
    cache = ev.FeatureCache(directory)
    cache.rms(FOLDER, path)
    assert (cache.hits, cache.misses, len(fake_audio.calls)) == (0, 1, 2)
    assert ev.FeatureCache(directory).rms(FOLDER, path) is not None and len(fake_audio.calls) == 2

    # same size, another modification time
    st = path.stat()
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    ev.FeatureCache(directory).rms(FOLDER, path)
    assert len(fake_audio.calls) == 3

    # the feature version moved on
    monkeypatch.setattr(ev, "FEATURE_VERSION", ev.FEATURE_VERSION + 1)
    ev.FeatureCache(directory).rms(FOLDER, path)
    assert len(fake_audio.calls) == 4
    ev.FeatureCache(directory).rms(FOLDER, path)
    assert len(fake_audio.calls) == 4

    # a damaged entry is a miss, not an error
    (directory / FOLDER / "TRACK01.m4a.npz").write_bytes(b"garbage")
    ev.FeatureCache(directory).rms(FOLDER, path)
    assert len(fake_audio.calls) == 5


def test_cache_without_a_directory_is_memory_only(fake_audio: SimpleNamespace, tmp_path: Path) -> None:
    fake_audio.add(FOLDER, [(20, 85)])
    path = fake_audio.root / FOLDER / "TRACK01.m4a"
    cache = ev.FeatureCache()
    cache.rms(FOLDER, path)
    cache.rms(FOLDER, path)
    assert (cache.hits, cache.misses) == (1, 1)
    assert [p.name for p in tmp_path.iterdir()] == ["BAIT"]  # nothing written beside the sessions


def test_run_on_envelopes(fake_audio: SimpleNamespace) -> None:
    fake_audio.add(FOLDER, [(20, 85), (105, 175)])
    cache = ev.FeatureCache()
    results = ev.run([truth_session()], session_root=fake_audio.root, cache=cache)
    assert results.mode == "segmentation" and results.identifier is None
    assert results.cache == {"hits": 0, "misses": 3}
    r = results.total["regions"]
    assert (r["golden"], r["predicted"], r["rejected"], r["matched"]) == (2, 2, 1, 2)
    assert r["f"] == 1.0 and results.total["boundaries"]["5"]["both"]["f"] == 1.0
    assert results.total["song_id"] is None
    s = results.sessions[0]
    assert [g["kind"] for g in s.golden] == ["matched", "matched"] and s.missing == []
    assert [p["matched"] for p in s.predicted] == [11, 12]
    assert s.predicted[0]["start"] == pytest.approx(20, abs=2.5)

    # other parameters: no decode, another answer (no song may be shorter than 68 s now)
    again = ev.run([truth_session()], dataclasses.replace(seg.Params(), min_span_seconds=68),
                   session_root=fake_audio.root, cache=cache)
    assert again.cache == {"hits": 3, "misses": 0} and len(fake_audio.calls) == 3
    r = again.total["regions"]
    assert (r["predicted"], r["matched"], r["missed"]) == (1, 1, 1)
    assert again.params.min_span_seconds == 68 and again.to_json()["params"]["min_span_seconds"] == 68


def test_run_counts_glue_and_rejected(fake_audio: SimpleNamespace) -> None:
    # the band played three songs with 4 s between them (under merge_gap_seconds), then noodled
    fake_audio.add(FOLDER, [(10, 60), (64, 110), (114, 150)])
    regions = (TruthRegion(1, 10, 60, 1, "A"), TruthRegion(2, 64, 110, 2, "B"), TruthRegion(3, 114, 150, 3, "C"),
               TruthRegion(4, 9, 151, rejected=True))
    results = ev.run([truth_session(regions=regions)], session_root=fake_audio.root)
    r = results.total["regions"]
    assert (r["predicted"], r["matched"], r["glued"], r["predicted_glued"]) == (1, 0, 3, 1)
    assert r["precision"] == 0.0 and r["recall"] == 0.0 and r["f"] == 0.0

    # only the rejected region is left as truth: the same proposal is now "what a person rejected"
    results = ev.run([truth_session(regions=regions[3:])], session_root=fake_audio.root)
    r = results.total["regions"]
    assert (r["golden"], r["predicted"], r["invented_rejected"], r["invented"]) == (0, 1, 1, 0)
    assert r["recall"] is None and r["precision"] == 0.0


def test_run_with_missing_tracks(fake_audio: SimpleNamespace) -> None:
    fake_audio.add(FOLDER, [(20, 85), (105, 175)])
    (fake_audio.root / FOLDER / "TRACK03.m4a").unlink()
    results = ev.run([truth_session()], session_root=fake_audio.root)
    assert results.sessions[0].missing == ["TRACK03.m4a"] and results.total["regions"]["matched"] == 2
    assert "TRACK03.m4a" in ev.report(results)

    shutil.rmtree(fake_audio.root / FOLDER)
    with pytest.raises(FileNotFoundError, match=FOLDER):
        ev.run([truth_session()], session_root=fake_audio.root)


class Spy:
    """An identifier that knows the songs' places by heart: right when the
    region starts where a training session had that song, and says how sure."""

    made: list[Spy] = []

    def __init__(self) -> None:
        self.trained_on: list[str] = []
        self.asked: list[tuple[ev.BlindSession, list]] = []
        self.by_start: dict[int, int] = {}
        Spy.made.append(self)

    def fit(self, training: list[TruthSession], session_root: Path) -> None:
        self.trained_on = [s.folder for s in training]
        for s in training:
            for r in s.songs:
                if r.song_id is not None:
                    self.by_start[round(r.start / 50)] = r.song_id

    def identify(self, session: ev.BlindSession, regions: list) -> list[Guess]:
        self.asked.append((session, list(regions)))
        return [Guess(self.by_start.get(round(a / 50)), 0.9 if a < 50 else 0.3) for a, _ in regions]


def test_identifier_is_fitted_leaving_the_tested_session_out(fake_audio: SimpleNamespace) -> None:
    folders = [FOLDER, "261213_101010", "261220_101010"]
    for folder in folders:
        fake_audio.add(folder, [(20, 85), (105, 175)])
    a, b = truth_session(7, folders[0]), truth_session(8, folders[1])
    # the labelled-only session calls the second song something else
    other = (TruthRegion(31, 20.0, 85.0, 1, "First"), TruthRegion(32, 105.0, 175.0, 5, "Fifth"))
    c = truth_session(9, folders[2], golden=False, regions=other)

    Spy.made.clear()
    results = ev.run([a, b], session_root=fake_audio.root, training=[a, b, c], identifier=Spy)
    assert results.identifier == "Spy"
    assert [spy.trained_on for spy in Spy.made] == [[folders[1], folders[2]], [folders[0], folders[2]]]
    for spy, tested in zip(Spy.made, (a, b)):
        blind = spy.asked[0][0]
        assert blind.folder == tested.folder and blind.path == fake_audio.root / tested.folder
        assert not hasattr(blind, "regions") and not hasattr(blind, "songs")
        # asked about the predicted bounds of the matched pairs, then about the golden bounds
        assert [len(regions) for _, regions in spy.asked] == [2, 2]
        assert spy.asked[1][1] == [(20.0, 85.0), (105.0, 175.0)]

    # song 1 is right every time (confidence 0.9); song 2 is answered as 5, the last one fitted (0.3)
    for name in ("matched", "golden_bounds"):
        s = results.total["song_id"][name]
        assert (s["n"], s["correct"], s["seen"], s["top1"], s["top1_seen"]) == (4, 2, 4, 0.5, 0.5)
        assert s["thresholds"]["0.0"] == {"answered": 4, "correct": 2, "coverage": 1.0, "accuracy": 0.5}
        assert s["thresholds"]["0.5"] == {"answered": 2, "correct": 2, "coverage": 0.5, "accuracy": 1.0}
    assert "top-1 0.50 of 4" in ev.report(results)

    # by name, through the registry
    ev.register_identifier("spy", Spy)
    try:
        assert ev.run([a], session_root=fake_audio.root, training=[a, c], identifier="spy").identifier == "spy"
    finally:
        del ev.IDENTIFIERS["spy"]
    # on its own a session has nothing to learn from: asked all the same, nothing seen
    alone = ev.run([a], session_root=fake_audio.root, identifier=Spy)
    assert Spy.made[-1].trained_on == []
    assert alone.total["song_id"]["matched"]["seen"] == 0 and alone.total["song_id"]["matched"]["top1"] == 0.0


def test_no_identifier_registered_by_default() -> None:
    assert ev.IDENTIFIERS == {}


# --- command line ---------------------------------------------------------------------------

def test_parse_params() -> None:
    p = ev.parse_params(["min_span_seconds=30", "threshold_fraction=0.4", "floor_percentile=5"])
    assert (p.min_span_seconds, p.threshold_fraction, p.floor_percentile) == (30, 0.4, 5)
    assert type(p.floor_percentile) is type(seg.Params().floor_percentile)
    assert ev.parse_params([]) == seg.Params()
    with pytest.raises(SystemExit, match="one of: frame_seconds"):
        ev.parse_params(["nope=1"])
    with pytest.raises(SystemExit, match="not float"):
        ev.parse_params(["threshold_fraction=high"])


def test_cli_run_and_compare(fake_audio: SimpleNamespace, tmp_path: Path, capsys: pytest.CaptureFixture[str],
                             monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("SESSION_ROOT", raising=False)
    fake_audio.add(FOLDER, [(20, 85), (105, 175)])
    fake_audio.add("261213_101010", [(20, 85), (105, 175)])
    truth = tmp_path / "truth.json"
    ev.write_truth(ev.Truth((truth_session(), truth_session(8, "261213_101010", golden=False))), truth)
    common = ["--truth", str(truth), "--session-root", str(fake_audio.root), "--cache-dir", str(tmp_path / "cache")]

    monkeypatch.chdir(tmp_path)
    assert ev.main(common) == 0
    out = capsys.readouterr().out
    assert FOLDER in out and "TOTAL" in out and "261213_101010" not in out  # only the golden one is evaluated
    assert "song identification: n/a (no identifier registered)" in out
    assert "feature cache: 0 hit, 3 computed" in out
    [default_out] = (tmp_path / "eval-results").glob("*.json")  # timestamped, under the results dir
    before = json.loads(default_out.read_text())
    assert before["version"] == ev.RESULTS_VERSION and before["mode"] == "segmentation"
    assert before["params"] == dataclasses.asdict(seg.Params())
    assert before["pipeline"] == {"run": jobs.RUN_VERSION, "peaks": jobs.PEAKS_VERSION, "beats": jobs.BEATS_VERSION,
                                  "features": ev.FEATURE_VERSION, "frameSeconds": 0.5}
    assert set(before["git"]) == {"commit", "dirty"}
    assert before["truth"]["source"] == str(truth) and before["identifier"] is None
    assert before["total"]["regions"]["f"] == 1.0 and before["total"]["song_id"] is None
    assert [s["folder"] for s in before["sessions"]] == [FOLDER]
    assert before["sessions"][0]["golden"][0]["song"] == "Żółta łódź"

    after_path = tmp_path / "after.json"
    assert ev.main([*common, "--sessions", FOLDER, "--param", "min_span_seconds=68", "--out", str(after_path)]) == 0
    assert "feature cache: 3 hit, 0 computed" in capsys.readouterr().out
    assert json.loads(after_path.read_text())["total"]["regions"]["matched"] == 1

    assert ev.main(["--compare", str(default_out), str(after_path)]) == 0
    out = capsys.readouterr().out
    assert "params: min_span_seconds: 45.0 -> 68.0" in out and "pipeline: the same" in out
    lines = {line.split()[0]: line.split()[1:] for line in out.splitlines() if line.strip()}
    assert lines["regions.matched"] == ["2", "1", "-1"]
    assert lines["regions.recall"] == ["1.000", "0.500", "-0.500"]
    assert lines["regions.missed"] == ["0", "1", "+1"]
    assert lines["regions.golden"] == ["2", "2"]                      # unchanged: no delta
    assert lines[FOLDER][:3] == ["1.000", "0.667", "-0.333"]          # the per-session line
    # by source: the song that went missing is the kept proposal, not the hand-drawn region
    assert lines["auto.matched"] == ["1", "0", "-1"] and lines["auto.missed"] == ["0", "1", "+1"]
    assert lines["manual.matched"] == ["1", "1"] and lines["manual.golden"] == ["1", "1"]

    # sessions that aren't golden, an unknown identifier, no session folder
    with pytest.raises(SystemExit, match="not golden sessions in the truth: 261213_101010"):
        ev.main([*common, "--sessions", "261213_101010"])
    with pytest.raises(SystemExit, match="none registered by that name"):
        ev.main([*common, "--identifier", "clap"])
    with pytest.raises(SystemExit, match="session folders not under"):
        ev.main(["--truth", str(truth), "--session-root", str(tmp_path / "elsewhere")])
    with pytest.raises(SystemExit, match="give --session-root or set SESSION_ROOT"):
        ev.main(["--truth", str(truth)])
    with pytest.raises(SystemExit, match="DATABASE_URL is not set"):
        ev.main(["--session-root", str(fake_audio.root)])
    with pytest.raises(SystemExit, match="DATABASE_URL is not set"):
        ev.main(["--export", str(tmp_path / "t.json")])


def test_cli_without_golden_sessions(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    truth = tmp_path / "truth.json"
    ev.write_truth(ev.Truth((truth_session(golden=False),)), truth)
    assert ev.main(["--truth", str(truth), "--session-root", str(tmp_path)]) == 2
    assert "no golden sessions" in capsys.readouterr().err
    assert not (tmp_path / "eval-results").exists()


def test_by_source(fake_audio: SimpleNamespace) -> None:
    fake_audio.add(FOLDER, [(20, 85), (107, 175)])
    results = ev.run([truth_session()], session_root=fake_audio.root).to_json()
    assert [g["source"] for g in results["sessions"][0]["golden"]] == ["auto", "manual"]
    found = ev.by_source(results)
    assert list(found) == ["auto", "manual"]
    assert found["manual"] == {"golden": 1, "matched": 1, "split": 0, "glued": 0, "missed": 0,
                               "mean_start_error": pytest.approx(2, abs=1), "mean_end_error": pytest.approx(0, abs=1)}
    assert found["auto"]["mean_start_error"] == pytest.approx(0, abs=1)

    # a file from before the source was recorded: nothing to say, and compare leaves the table out
    old = json.loads(json.dumps(results))
    for g in old["sessions"][0]["golden"]:
        del g["source"]
    assert ev.by_source(old) == {}
    assert "golden by source" not in ev.compare(old, results)
    assert "golden by source" in ev.compare(results, results)


def test_compare_says_when_sessions_differ() -> None:
    a = ev.run([], session_root=Path("/nowhere")).to_json()
    assert a["total"] is None and a["sessions"] == []
    b = {**a, "sessions": [{"folder": "x", "metrics": {}}]}
    out = ev.compare(a, b)
    assert "not like for like" in out and "only in b: ['x']" in out


# --- the real thing: encoded audio ------------------------------------------------------------

@needs_ffmpeg
def test_end_to_end_on_the_synthetic_session(session_root: Path, tmp_path: Path,  # noqa: F811
                                             monkeypatch: pytest.MonkeyPatch) -> None:
    session = truth_session()
    cache = ev.FeatureCache(tmp_path / "cache")
    store = ev.RecordingStore([session])
    results = ev.run([session], session_root=session_root, cache=cache, store=store)

    r = results.total["regions"]
    assert (r["golden"], r["predicted"], r["matched"], r["split"], r["glued"], r["missed"]) == (2, 2, 2, 0, 0, 0)
    assert (r["invented"], r["invented_rejected"]) == (0, 0)
    assert r["f"] == 1.0 and r["mean_iou"] > 0.95
    for tol in ("5", "10"):
        for side in ("start", "end", "both"):
            assert results.total["boundaries"][tol][side]["f"] == 1.0
    assert results.cache == {"hits": 0, "misses": 3}
    assert [(s.start, s.end) for s in store.proposed[SID]] == [
        pytest.approx((20, 85), abs=2.5), pytest.approx((104.0, 175), abs=2.5)]
    assert store.analysis == []  # the segmentation step stores nothing else

    # the whole job, in memory: the same regions, and its analysis rows only recorded
    full_store = ev.RecordingStore([session])
    full = ev.run([session], session_root=session_root, full=True, store=full_store)
    assert full.mode == "full"
    assert full_store.proposed[SID] == store.proposed[SID]
    assert full.total == results.total
    kinds_written = [a["kind"] for a in full_store.analysis]
    assert kinds_written.count("peaks") == 3 and kinds_written[-2:] == ["beats", "analysis-run"]
    assert full_store.heartbeats > 0

    # from the disk cache, in seconds: no decode at all
    def no_decode(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("decoded audio despite the cache")
    monkeypatch.setattr(ev, "analyse_track", no_decode)
    started = ev.time.monotonic()
    cached = ev.run([session], dataclasses.replace(seg.Params(), marker_snap_seconds=0),
                    session_root=session_root, cache=ev.FeatureCache(tmp_path / "cache"))
    assert ev.time.monotonic() - started < 5
    assert cached.cache == {"hits": 3, "misses": 0}
    # without the marker snap, song B starts where the playing does
    assert cached.sessions[0].predicted[1]["start"] == pytest.approx(105, abs=2.5)
    assert cached.sessions[0].predicted[1]["start"] != results.sessions[0].predicted[1]["start"]
