"""The identify-session and group-unnamed jobs, on the synthetic sessions of
test_identify.py (chord loops in wav files), against the in-memory store."""

from __future__ import annotations

import copy
import re
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from livetrak_worker import db, jobs
from livetrak_worker import evaluate as ev
from livetrak_worker import identify as idf
from livetrak_worker import identify_job as ij
from livetrak_worker import windows as win
from livetrak_worker.fingerprints import ChromaFingerprint
from livetrak_worker.identify_job import MemoryRegion, MemoryStore
from livetrak_worker.thresholds import Thresholds

from .test_identify import SONG_A, SONG_B, SONG_C, TRACKS, loop, write_session

# 4 s windows every 2 s: the synthetic takes are 20 s long
PARAMS = win.WindowParams(window_seconds=4.0, hop_seconds=2.0)


@pytest.fixture(autouse=True)
def short_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ij, "WINDOWS", PARAMS)
    monkeypatch.setattr(ij, "METHOD", idf.Method("chroma", windows=PARAMS))


@pytest.fixture(scope="module")
def root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """`one` and `two` have songs 1 (A) and 2 (B). `three` has a noisy take of
    1, a take of 2 and one of C, which nobody has named; `four` has C again
    and silence."""
    root = tmp_path_factory.mktemp("sessions")
    write_session(root, "one", 52, [(2, loop(SONG_A, 20)), (26, loop(SONG_B, 20))])
    write_session(root, "two", 52, [(4, loop(SONG_B, 20, noise=0.01, seed=1)), (28, loop(SONG_A, 20, noise=0.01, seed=2))])
    write_session(root, "three", 80, [(4, loop(SONG_A, 20, noise=0.03, seed=3)), (30, loop(SONG_B, 20, seed=4)),
                                      (54, loop(SONG_C, 20))])
    write_session(root, "four", 60, [(6, loop(SONG_C, 20, noise=0.01, seed=5))])
    return root


def take(rid: int, start: float, end: float, song: int) -> MemoryRegion:
    return MemoryRegion(rid, start, end, song, confirmed=True)


def make_store() -> MemoryStore:
    store = MemoryStore()
    for sid, folder in enumerate(["one", "two", "three", "four"], start=1):
        store.add_session(sid, folder, TRACKS)
    store.regions[1] = [take(1, 2, 22, 1), take(2, 26, 46, 2)]
    store.regions[2] = [take(5, 4, 24, 2), take(6, 28, 48, 1)]
    # proposals: the three takes, and a stretch where nobody plays
    store.regions[3] = [MemoryRegion(7, 4, 24), MemoryRegion(8, 30, 50), MemoryRegion(9, 54, 74), MemoryRegion(10, 76, 80)]
    store.regions[4] = [MemoryRegion(11, 6, 26), MemoryRegion(12, 30, 56)]
    return store


def context(store: MemoryStore, root: Path, **kw: Any) -> jobs.Context:
    return jobs.Context(store=store, session_root=root, **kw)  # type: ignore[arg-type]


def run_all(store: MemoryStore, root: Path, **kw: Any) -> None:
    for sid in store.sessions:
        ij.identify_session(context(store, root, **kw), sid)


@pytest.fixture(scope="module")
def identified(root: Path) -> MemoryStore:
    """Every session through identify-session once. Not to be changed by a test."""
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(ij, "WINDOWS", PARAMS)
        mp.setattr(ij, "METHOD", idf.Method("chroma", windows=PARAMS))
        store = make_store()
        store.stretches[3] = [(0.0, 26.0), (52.0, 64.0)]
        run_all(store, root)
    return store


def suggestion(store: MemoryStore, region_id: int) -> db.Suggestion:
    return store.suggestions[region_id]["suggestion"]


# --- fingerprints ------------------------------------------------------------------------------

def test_pack_and_unpack_give_the_same_windows_bit_for_bit() -> None:
    rng = np.random.default_rng(0)
    valid = np.array([True, False, True, True])
    vectors = rng.standard_normal((4, 156)).astype(np.float32)
    vectors[~valid] = 0
    w = win.SessionWindows("chroma", PARAMS, vectors, rng.standard_normal(4).astype(np.float32), valid, 1.26,
                           rng.standard_normal((2, 4)).astype(np.float32))
    source = [{"file": "TRACK04.wav", "size": 10}, {"file": "TRACK05.wav", "size": 20}]
    fp = ij.pack(3, w, ChromaFingerprint(), source)
    assert (fp.kind, fp.version, fp.dimensions, fp.window_count) == ("chroma", 1, 156, 4)
    assert fp.params == {"windowSeconds": 4.0, "hopSeconds": 2.0, "mix": "pitched", "silenceDb": -50.0,
                         "sampleRate": 22050, "windowsVersion": win.WINDOWS_VERSION}
    assert (len(fp.vectors), len(fp.level_db), len(fp.valid), len(fp.track_level_db)) == (4 * 4 * 156, 16, 4, 32)
    back = ij.unpack(fp)
    assert back.params == PARAMS and back.fingerprint == "chroma"
    for a, b in [(back.vectors, w.vectors), (back.level_db, w.level_db), (back.valid, w.valid),
                 (back.track_level_db, w.track_level_db)]:
        assert a.dtype == b.dtype and np.array_equal(a, b)
    with pytest.raises(ValueError, match="track levels"):
        ij.pack(3, w, ChromaFingerprint(), source[:1])


def test_window_levels_are_the_mean_power_of_the_windows_hops() -> None:
    power = [np.array([1.0, 0.0]), np.array([0.01, 0.0]), np.array([0.01, 1.0]), np.array([9.0, 9.0])]
    levels = win.window_levels(power, windows=2, hops_per_window=2, files=2)
    assert levels.shape == (2, 2)
    assert levels[0] == pytest.approx([10 * np.log10(0.505), -20.0])
    assert levels[1] == pytest.approx([-120.0, 10 * np.log10(0.5)])
    assert win.window_levels([], 0, 2, 3).shape == (3, 0)


def test_fingerprints_are_stored_per_session_and_reused(identified: MemoryStore, root: Path,
                                                         monkeypatch: pytest.MonkeyPatch) -> None:
    fp = identified.fingerprints[(3, "chroma")]
    # 80 s in 4 s windows every 2 s; only the guitar is mixed (not the kick, never the aux)
    assert (fp.window_count, fp.dimensions, fp.version) == (39, 156, 1)
    assert [f["file"] for f in fp.source] == ["TRACK04.wav"] and fp.source[0]["size"] > 0
    w = ij.unpack(fp)
    assert not w.valid[w.spanning(76, 80)].any() and w.valid[w.inside(4, 24)].all()

    # a second run needs no audio
    def no_audio(*a: Any, **kw: Any) -> Any:
        raise AssertionError("fingerprints computed again")
    store = copy.deepcopy(identified)
    monkeypatch.setattr(ij, "embed_paths", no_audio)
    out = ij.identify_session(context(store, root), 3)
    assert out["fingerprinted"] is False and out["suggestions"] == 4
    assert store.fingerprints[(3, "chroma")] == fp
    # nor does one whose folder is gone
    assert ij.identify_session(context(store, root / "nowhere"), 3)["suggestions"] == 4

    # another version of the fingerprint, or other files, and they are computed again
    stale = copy.deepcopy(identified)
    stale.fingerprints[(3, "chroma")] = db.Fingerprints(**{**fp.__dict__, "version": 0})
    with pytest.raises(AssertionError, match="computed again"):
        ij.identify_session(context(stale, root), 3)
    stale.fingerprints[(3, "chroma")] = db.Fingerprints(**{**fp.__dict__, "source": [{"file": "TRACK04.wav", "size": 1}]})
    with pytest.raises(AssertionError, match="computed again"):
        ij.identify_session(context(stale, root), 3)


def test_a_session_without_track_files_stores_nothing_and_does_not_fail(root: Path) -> None:
    store = make_store()
    out = ij.identify_session(context(store, root / "nowhere"), 3)
    assert out["windows"] == 0 and out["suggestions"] == 0
    assert store.fingerprints == {} and store.suggestions == {}
    with pytest.raises(ValueError, match="not found"):
        ij.identify_session(context(store, root), 99)


# --- suggestions ---------------------------------------------------------------------------------

def test_open_regions_get_a_suggestion_with_the_confidence_as_measured(identified: MemoryStore) -> None:
    # only regions without a confirmed song have one
    assert sorted(identified.suggestions) == [7, 8, 9, 10, 11, 12]
    a, b, c, quiet = (suggestion(identified, i) for i in (7, 8, 9, 10))
    assert (a.song_id, b.song_id) == (1, 2)
    assert a.confidence > 0.99 and b.confidence > 0.99
    # C is no song anyone tagged: it still gets the nearest one, with what it scored
    assert c.song_id in (1, 2) and c.confidence < a.confidence
    assert [x["songId"] for x in a.candidates] == [1, 2] and a.candidates[0]["score"] > 0.9
    assert a.candidates[0]["score"] + a.candidates[1]["score"] == pytest.approx(1.0, abs=1e-3)
    assert (a.start, a.end, a.window_count) == (4, 24, 9)
    # nobody plays: no windows, no guess
    assert (quiet.song_id, quiet.confidence, quiet.window_count, quiet.candidates) == (None, None, 0, [])
    row = identified.suggestions[7]
    assert row["meta"] == db.SuggestionMeta("chroma-knn", ij.IDENTIFIER_VERSION, 0.984, 1)


def test_evidence_says_what_else_is_known_about_the_region(identified: MemoryStore) -> None:
    a, c, quiet = (suggestion(identified, i).evidence for i in (7, 9, 10))
    assert a["voteShare"] == suggestion(identified, 7).candidates[0]["score"]
    assert a["windowShare"] == 1.0
    # the drums play 0-26 and 52-64: all of the first take, half of the third
    assert a["drumsShare"] == 1.0 and c["drumsShare"] == 0.5 and quiet["drumsShare"] == 0.0
    assert (a["pitchedActive"], a["pitchedTotal"]) == (1, 1)
    track = a["tracks"][0]
    assert (track["file"], track["name"], track["active"]) == ("TRACK04.wav", "Git A", True)
    assert track["levelDb"] == pytest.approx(track["loudDb"], abs=3)
    # where nobody plays the guitar track is far below its loud level
    assert quiet["pitchedActive"] == 0 and quiet["tracks"][0]["levelDb"] < track["loudDb"] - 30
    assert quiet["voteShare"] is None and quiet["windowShare"] is None
    # a session without a beat map has no drum share to give
    assert suggestion(identified, 11).evidence["drumsShare"] is None


def test_covered() -> None:
    assert ij.covered((10, 20), [(0, 12), (15, 16), (19, 30)]) == pytest.approx(0.4)
    assert ij.covered((10, 20), []) == 0.0


def test_the_job_never_changes_a_region(identified: MemoryStore, root: Path) -> None:
    store = copy.deepcopy(identified)
    # a person tags one proposal, confirms another as it is, rejects a third
    tagged, confirmed, rejected = store.regions[3][0], store.regions[3][1], store.regions[3][2]
    tagged.song_id, tagged.confirmed = 2, True       # not what the job would have said (1)
    confirmed.confirmed = True
    rejected.rejected = True
    before = copy.deepcopy(store.regions)
    run_all(store, root)
    ij.group_unnamed(context(store, root))
    assert store.regions == before
    # the tagged and the rejected one have no suggestion any more; the one confirmed without a song still does
    assert sorted(i for i in store.suggestions if i in (7, 8, 9, 10)) == [8, 10]
    assert suggestion(store, 8).song_id == 2


def test_the_stores_writes_go_to_the_suggestion_tables_only() -> None:
    """Every statement PgStore issues for identification, against a
    connection that writes them down: none inserts into, updates or deletes
    from `regions` (or anything but the three tables it owns)."""
    statements: list[str] = []

    class Cursor:
        rowcount = 1

        def fetchone(self) -> Any:
            return None

        def fetchall(self) -> list:
            return []

    class Connection:
        def execute(self, sql: str, params: Any = None) -> Cursor:
            statements.append(" ".join(sql.split()))
            return Cursor()

        def transaction(self) -> Any:
            import contextlib
            return contextlib.nullcontext()

    store = db.PgStore(Connection(), job_id=4, worker_id="w")  # type: ignore[arg-type]
    fp = db.Fingerprints(1, "chroma", 1, {}, [], 0, 0, b"", b"", b"", b"")
    s = db.Suggestion(7, 1, 0.99, [], 3, {}, 0.0, 10.0)
    store.start_job()
    store.get_fingerprints(1, "chroma", 1, {})
    store.put_fingerprints(fp)
    store.get_drum_stretches(1)
    store.get_takes()
    store.get_open_regions(1)
    store.replace_suggestions(1, [s], db.SuggestionMeta("chroma-knn", 1, 0.984, 1), None)  # type: ignore[arg-type]
    store.get_unnamed("chroma-knn", 1)
    store.set_groups({7: 1, 8: None})
    store.enqueue("group-unnamed", {}, dedupe_key="group-unnamed")
    writes = [s for s in statements if not s.lower().startswith("select")]
    assert len(writes) == 7
    targets = [re.match(r"(?:insert into|update|delete from) (\w+)", s.lower()) for s in writes]
    assert all(targets), writes
    assert {t.group(1) for t in targets if t} == {"jobs", "session_fingerprints", "region_suggestions"}
    # and the only statements that name `regions` read it, or pick the row to write a suggestion for
    for s in writes:
        assert not re.search(r"(update|insert into|delete from) regions\b", s.lower()), s


def test_a_take_over_the_same_stretch_does_not_vote_for_the_region(root: Path) -> None:
    store = make_store()
    # song 9 is known only from a take that covers the proposal 7 itself
    store.regions[3].append(take(20, 2, 26, 9))
    run_all(store, root)
    assert suggestion(store, 7).song_id == 1
    # the same take does vote for the session's other regions: nothing else sounds like C
    store.regions[3][-1] = take(20, 54, 74, 9)
    store.regions[3] = [r for r in store.regions[3] if r.id != 9] + [MemoryRegion(21, 56, 72)]
    ij.identify_session(context(store, root), 3)
    assert suggestion(store, 21).song_id != 9
    ij.identify_session(context(store, root), 4)
    assert suggestion(store, 11).song_id == 9 and suggestion(store, 11).confidence > 0.98


def test_takes_of_sessions_without_current_fingerprints_do_not_vote(identified: MemoryStore, root: Path) -> None:
    store = copy.deepcopy(identified)
    for sid in (1, 2):
        fp = store.fingerprints[(sid, "chroma")]
        store.fingerprints[(sid, "chroma")] = db.Fingerprints(**{**fp.__dict__, "version": 0})
    out = ij.identify_session(context(store, root), 3)
    assert out["takes"] == 0 and suggestion(store, 7).song_id is None


def test_an_older_run_does_not_overwrite_a_newer_one(identified: MemoryStore) -> None:
    store = copy.deepcopy(identified)
    row = store.suggestions[7]
    meta = row["meta"]
    older = db.Suggestion(7, 2, 0.5, [], 1, {}, 4, 24)
    assert store.replace_suggestions(3, [older], meta, row["as_of"].replace(year=2020)) == 0
    assert suggestion(store, 7).song_id == 1


def test_identify_queues_the_grouping_and_gives_up_its_key(identified: MemoryStore) -> None:
    assert identified.started == 4
    assert identified.jobs == [{"type": "group-unnamed", "payload": {}, "dedupe_key": "group-unnamed",
                                "priority": -1, "delay_seconds": 30.0}]


def test_handlers() -> None:
    assert sorted(jobs.HANDLERS) == ["analyze-session", "group-unnamed", "identify-session"]
    with pytest.raises(ValueError, match="bad payload"):
        jobs.handle_identify_session(context(MemoryStore(), Path(".")), db.Job(1, "identify-session", {}, 1, 3))


def test_thresholds_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("IDENTIFY_MIN_CONFIDENCE", raising=False)
    monkeypatch.delenv("GROUP_MIN_SIMILARITY", raising=False)
    assert Thresholds.from_env() == Thresholds(1, 0.984, 0.973)
    monkeypatch.setenv("IDENTIFY_MIN_CONFIDENCE", "0.99")
    assert Thresholds.from_env().known_min_confidence == 0.99
    monkeypatch.setenv("GROUP_MIN_SIMILARITY", "97")
    with pytest.raises(SystemExit, match="between 0 and 1"):
        Thresholds.from_env()


# --- grouping --------------------------------------------------------------------------------------

def test_assign_group_ids_keeps_the_number_most_members_had() -> None:
    fresh = iter(range(100, 200))
    new_id = lambda: next(fresh)  # noqa: E731
    # nothing before: new numbers
    assert ij.assign_group_ids([[1, 2], [3, 4]], {}, new_id) == [100, 101]
    # a group that grew keeps its number
    assert ij.assign_group_ids([[1, 2, 5]], {1: 7, 2: 7, 5: None}, new_id) == [7]
    # a split: the larger part keeps it
    assert ij.assign_group_ids([[1, 2], [3, 4, 5]], dict.fromkeys([1, 2, 3, 4, 5], 7), new_id) == [102, 7]
    # a merge: the number more of the members had
    assert ij.assign_group_ids([[1, 2, 3, 4, 5]], {1: 7, 2: 7, 3: 8, 4: 8, 5: 8}, new_id) == [8]
    # a tie: the lower number
    assert ij.assign_group_ids([[1, 2]], {1: 9, 2: 8}, new_id) == [8]


def test_unnamed_regions_that_sound_alike_get_one_group(identified: MemoryStore, root: Path) -> None:
    store = copy.deepcopy(identified)
    # C scores below this against A and B; the real threshold is for real audio
    ctx = context(store, root, thresholds=Thresholds(known_min_confidence=0.99))
    run_all(store, root, thresholds=ctx.thresholds)
    assert suggestion(store, 9).confidence < 0.99 < suggestion(store, 7).confidence
    out = ij.group_unnamed(ctx)
    # asked about: the two takes of C, the silence in each session (not compared: no windows)
    assert (out["regions"], out["compared"], out["groups"], out["grouped"]) == (4, 2, 1, 2)
    group = store.suggestions[9]["group_id"]
    assert group is not None and store.suggestions[11]["group_id"] == group
    # the known songs and the silence are in no group
    assert [store.suggestions[i]["group_id"] for i in (7, 8, 10, 12)] == [None] * 4

    # again: the same number; and a third take joins it
    ij.group_unnamed(ctx)
    assert store.suggestions[9]["group_id"] == group
    store.regions[4].append(MemoryRegion(13, 8, 24))
    ij.identify_session(ctx, 4)
    assert ij.group_unnamed(ctx)["grouped"] == 3
    assert {store.suggestions[i]["group_id"] for i in (9, 11, 13)} == {group}

    # one of them is named by a person: it leaves; with one left there is no group
    for region_id in (11, 13):
        r = next(r for r in store.regions[4] if r.id == region_id)
        r.song_id, r.confirmed = 3, True
    ij.identify_session(ctx, 4)
    ij.identify_session(ctx, 3)
    # ... and C is now a known song for the take in the other session
    assert suggestion(store, 9).song_id == 3 and suggestion(store, 9).confidence > 0.99
    ij.group_unnamed(ctx)
    assert store.suggestions[9]["group_id"] is None and 11 not in store.suggestions


def test_grouping_with_nothing_to_group(root: Path) -> None:
    store = MemoryStore()
    out = ij.group_unnamed(context(store, root))
    assert (out["regions"], out["groups"]) == (0, 0)


# --- the harness -------------------------------------------------------------------------------------

def test_the_stored_path_answers_exactly_as_the_identifier_in_memory(root: Path) -> None:
    tracks = TRACKS
    one = ev.TruthSession(1, "one", True, tracks, (), (
        ev.TruthRegion(1, 2, 22, 1, "a", confirmed=True), ev.TruthRegion(2, 26, 46, 2, "b", confirmed=True)))
    two = ev.TruthSession(2, "two", True, tracks, (), (
        ev.TruthRegion(5, 4, 24, 2, "b", confirmed=True), ev.TruthRegion(6, 28, 48, 1, "a", confirmed=True)))
    blind = ev.BlindSession(3, "three", root / "three", tracks, ())
    asked = [(4.0, 24.0), (30.0, 50.0), (54.0, 74.0), (74.0, 80.0), (10.0, 40.0)]

    memory = idf.WindowIdentifier(idf.Method("chroma", windows=PARAMS))
    memory.fit([one, two], root)
    stored = ij.StoredIdentifier()
    stored.fit([one, two], root)
    expected = memory.identify(blind, asked)
    assert stored.identify(blind, asked) == expected
    assert [g.song_id for g in expected[:2]] == [1, 2]
    # asked again with other bounds (the harness asks twice): answered for those
    assert stored.identify(blind, asked[:1]) == expected[:1]

    ev.IDENTIFIERS.pop("chroma-knn-stored", None)
    ij.register()
    assert isinstance(ev.IDENTIFIERS.pop("chroma-knn-stored")(), ij.StoredIdentifier)
