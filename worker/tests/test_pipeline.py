"""End to end: a synthetic rehearsal, encoded to m4a with ffmpeg, through analyze_session.

Layout of the 190 s session (two "songs" between chatter):
    0-20 s    chatter on the vocal mic only
    20-85 s   song A, 120 BPM (kick on every beat, bass)
    85-105 s  chatter, a little bass noodling
    105-175 s song B, 100 BPM
    175-190 s chatter
"""

from __future__ import annotations

import shutil
import subprocess
import wave
from pathlib import Path

import numpy as np
import pytest

from livetrak_worker import jobs, tempo
from livetrak_worker.audio import DecodeError, Interrupted
from livetrak_worker.db import Session, Track
from livetrak_worker.features import analyse_track
from livetrak_worker.peaks import RESOLUTIONS, decode_dat

from .fakes import FakeStore

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")

SR = 44100
DURATION = 190.0
SONGS = [(20.0, 85.0, 120.0), (105.0, 175.0, 100.0)]  # start, end, bpm
FOLDER = "261206_104345"
SID = 7


def silence() -> np.ndarray:
    return np.zeros(int(DURATION * SR))


def kick(bpm_spans: list[tuple[float, float, float]]) -> np.ndarray:
    y = silence()
    t = np.arange(int(0.12 * SR)) / SR
    hit = np.sin(2 * np.pi * 55 * t) * np.exp(-t * 30) * 0.9
    for start, end, bpm in bpm_spans:
        for b in np.arange(start, end, 60.0 / bpm):
            i = int(b * SR)
            y[i:i + len(hit)] += hit[: len(y) - i]
    return y


def bass(rng: np.random.Generator) -> np.ndarray:
    y = silence()
    for start, end, _ in SONGS:
        a, b = int(start * SR), int(end * SR)
        t = np.arange(b - a) / SR
        y[a:b] = 0.4 * np.sin(2 * np.pi * 82.4 * t)
    a, b = int(90 * SR), int(93 * SR)  # a short noodle between songs
    y[a:b] = 0.05 * np.sin(2 * np.pi * 110 * np.arange(b - a) / SR)
    return y + rng.normal(0, 0.0005, len(y))


def chatter(rng: np.random.Generator) -> np.ndarray:
    y = rng.normal(0, 0.0005, int(DURATION * SR))
    for a, b in [(2, 15), (88, 102), (178, 188)]:
        i, j = int(a * SR), int(b * SR)
        env = (np.sin(np.arange(j - i) / SR * 2 * np.pi * 3) > 0).astype(float)  # "syllables"
        y[i:j] += 0.02 * rng.normal(0, 1, j - i) * env
    return y


def write_m4a(path: Path, channels: list[np.ndarray]) -> None:
    pcm = (np.clip(np.stack(channels, axis=1), -1, 1) * 32767).astype("<i2")
    wav = path.with_suffix(".wav")
    with wave.open(str(wav), "wb") as w:
        w.setnchannels(len(channels))
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(wav),
                    "-c:a", "aac", "-b:a", "96k", str(path)], check=True)
    wav.unlink()


@pytest.fixture(scope="module")
def session_root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("BAIT")
    folder = root / FOLDER
    folder.mkdir()
    rng = np.random.default_rng(1)
    write_m4a(folder / "TRACK01.m4a", [kick(SONGS) + rng.normal(0, 0.0005, int(DURATION * SR))])
    b = bass(rng)
    write_m4a(folder / "TRACK09_10.m4a", [b, b * 0.8])  # a stereo pair, like the recorder's
    write_m4a(folder / "TRACK03.m4a", [chatter(rng)])
    return root


def make_store() -> FakeStore:
    store = FakeStore()
    store.sessions[SID] = Session(SID, FOLDER)
    store.tracks[SID] = [Track(1, "TRACK01.m4a", "Kick"), Track(2, "TRACK09_10.m4a", "Bass"),
                         Track(3, "TRACK03.m4a", "Vox")]
    store.markers[SID] = [104.0, 140.0]  # someone pressed the marker button just before song B
    return store


def bpm_of(beats: np.ndarray) -> float:
    """As the backend reads it off the map (backend/src/analysis/beats.ts): 60 /
    the mean of the beat intervals within 15% of the median one."""
    intervals = np.diff(beats)
    middle = float(np.median(intervals))
    return 60.0 / float(np.mean(intervals[np.abs(intervals - middle) <= 0.15 * middle]))


def run(store: FakeStore, root: Path) -> dict:
    # short chunks, so each song is tracked in several and the joins are exercised
    return jobs.analyze_session(
        jobs.Context(store=store, session_root=root, beat_chunk_seconds=25, beat_overlap_seconds=5), SID)


def test_full_pipeline(session_root: Path) -> None:
    store = make_store()
    summary = run(store, session_root)

    # 1. peaks for every track, both resolutions
    for track_id in (1, 2, 3):
        for kind, spp in RESOLUTIONS.items():
            row = store.analysis[(kind, SID, track_id, None)]
            peaks = decode_dat(row["blob"])
            assert peaks.samples_per_pixel == spp and peaks.sample_rate == 44100
            assert row["data"] == {"sampleRate": 44100, "samplesPerPixel": spp, "length": peaks.length}
            # AAC may add a few priming/padding samples; never a whole extra 1024-pixel's worth more than 2
            assert abs(peaks.length - DURATION * SR / spp) <= 2
    # loud kick hits show up as large peaks; the chatter track stays small
    kick_peaks = decode_dat(store.analysis[("peaks", SID, 1, None)]["blob"]).data
    assert kick_peaks.max() > 80
    assert decode_dat(store.analysis[("peaks", SID, 3, None)]["blob"]).data.max() < 30

    # 2. two songs found, song B's start snapped to the marker
    regions = store.regions[SID]
    assert [(r.start, r.end) for r in regions] == [
        pytest.approx((20, 85), abs=2.5), pytest.approx((104.0, 175), abs=2.5)]
    assert regions[1].start == 104.0
    assert all(r.source == "auto" and 0 < (r.confidence or 0) <= 1 for r in regions)

    # 3. the session beat map: one row, beats in session time, only where the drums play
    assert not any(k[0] == "tempo" for k in store.analysis)
    data = store.analysis[("beats", SID, None, None)]["data"]
    assert data["algorithm"] == tempo.ALGORITHM
    assert data["tracks"] == ["TRACK01.m4a"]  # tracked on the drums
    assert [tuple(s) for s in data["stretches"]] == [
        pytest.approx((18, 87), abs=1.5), pytest.approx((103, 177), abs=1.5)]
    beats = np.array(data["beats"])
    assert np.all(np.diff(beats) > 0)
    assert not np.any((beats > 88) & (beats < 102))  # nothing in the chatter between the songs
    for start, end, bpm in SONGS:
        inside = beats[(beats >= start) & (beats < end)]
        assert bpm_of(inside) == pytest.approx(bpm, rel=0.02)
        # the whole song is covered, not just its first minutes
        assert inside[0] < start + 3 and inside[-1] > end - 3
        # joins between chunks leave no hole and no doubled beat
        assert np.all(np.abs(np.diff(inside) - 60 / bpm) < 0.5 * 60 / bpm)

    # a region's tempo is a read off the map, wherever its bounds are put:
    # song B split in two, and a region a person drew across the tail of A
    for a, b, bpm in [(105.0, 140.0, 100.0), (140.0, 175.0, 100.0), (60.0, 84.0, 120.0)]:
        assert bpm_of(beats[(beats >= a) & (beats < b)]) == pytest.approx(bpm, rel=0.02)

    # 4. completion marker
    run_row = store.analysis[("analysis-run", SID, None, None)]["data"]
    assert run_row == summary
    assert (summary["version"], summary["regions"], summary["tracks"]) == (jobs.RUN_VERSION, 2, 3)
    assert summary["beats"] == len(beats)
    assert store.heartbeats > 0


def test_rerun_replaces_only_unreviewed_auto_regions(session_root: Path) -> None:
    store = make_store()
    run(store, session_root)
    first = list(store.regions[SID])
    first[0].confirmed = True  # a person confirmed song A
    store.add_region(SID, 100.0, 120.0, "manual")  # and drew a region over the start of song B

    summary = run(store, session_root)

    regions = store.regions[SID]
    assert first[0] in regions                    # confirmed one untouched
    assert first[1] not in regions                # unreviewed one replaced...
    assert [r.source for r in regions] == ["auto", "manual"]  # ...and the new song B overlaps the manual one
    assert summary["regions"] == 0
    # one beat map for the session, upserted: nothing hangs off the regions
    assert [k for k in store.analysis if k[0] in ("beats", "tempo")] == [("beats", SID, None, None)]
    # peaks rows were upserted, not duplicated
    assert sum(1 for k in store.analysis if k[0].startswith("peaks")) == 6


def test_rerun_keeps_regions_with_a_mix_or_note(session_root: Path) -> None:
    store = make_store()
    run(store, session_root)
    first = list(store.regions[SID])
    first[1].attached = True  # someone saved a song mix (or a note) on song B, unreviewed

    run(store, session_root)

    regions = store.regions[SID]
    assert first[1] in regions
    assert first[0] not in regions  # untouched, so replaced
    assert len(regions) == 2


def test_rerun_does_not_propose_a_rejected_region_again(session_root: Path) -> None:
    store = make_store()
    run(store, session_root)
    first = list(store.regions[SID])
    first[1].rejected = True  # a person said song B is "not a song"
    run(store, session_root)

    regions = store.regions[SID]
    assert first[1] in regions       # the rejected row is never deleted
    assert first[0] not in regions   # song A was untouched, so replaced...
    live = [r for r in regions if not r.rejected]
    assert len(live) == 1            # ...and song B was not proposed again
    assert live[0].start == pytest.approx(first[0].start, abs=1.0)


def test_rerun_proposes_a_different_span_over_a_rejected_one(session_root: Path) -> None:
    # Rejected regions are hidden, so they don't block a new proposal with
    # other bounds: here a jam someone rejected that covered both songs.
    store = make_store()
    store.add_region(SID, 20.0, 175.0, "auto", rejected=True)
    run(store, session_root)
    assert len([r for r in store.regions[SID] if not r.rejected]) == 2


def test_missing_track_is_skipped_and_reported(session_root: Path) -> None:
    store = make_store()
    store.tracks[SID].append(Track(4, "TRACK99.m4a", "Gone"))
    summary = run(store, session_root)
    assert summary["missing"] == ["TRACK99.m4a"]
    assert summary["tracks"] == 3


def test_unknown_session_fails() -> None:
    with pytest.raises(ValueError, match="not found"):
        jobs.analyze_session(jobs.Context(store=FakeStore(), session_root=Path("/nonexistent")), 1)


def test_stop_request_interrupts(session_root: Path) -> None:
    calls = 0

    def stop_soon() -> bool:
        nonlocal calls
        calls += 1
        return calls > 3

    ctx = jobs.Context(store=make_store(), session_root=session_root, should_stop=stop_soon)
    with pytest.raises(Interrupted):
        jobs.analyze_session(ctx, SID)


def test_streaming_matches_whole_file_decode(session_root: Path) -> None:
    """The chunked pass gives the same peaks as decoding everything at once (the TS worker's way)."""
    path = session_root / FOLDER / "TRACK09_10.m4a"
    out = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", str(path), "-vn", "-ac", "1",
                          "-ar", "44100", "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1"],
                         check=True, capture_output=True).stdout
    whole = np.frombuffer(out, dtype="<i2")
    f = analyse_track(path)
    for spp in RESOLUTIONS.values():
        n = -(-len(whole) // spp)
        padded = np.concatenate([whole, np.full(n * spp - len(whole), whole[-1])]).reshape(n, spp)
        expected = np.stack([padded.min(1), padded.max(1)], 1).reshape(-1) >> 8
        kind = next(k for k, v in RESOLUTIONS.items() if v == spp)
        assert f.peaks[kind].data.tolist() == expected.astype(np.int8).tolist()
    assert f.duration == pytest.approx(len(whole) / 44100)


def test_decode_error_is_raised(tmp_path: Path) -> None:
    bad = tmp_path / "bad.m4a"
    bad.write_bytes(b"not audio")
    with pytest.raises(DecodeError, match="bad.m4a"):
        analyse_track(bad)


def test_without_drum_tracks_the_beat_map_uses_every_track(session_root: Path) -> None:
    store = make_store()
    store.tracks[SID] = [Track(1, "TRACK01.m4a", "Ch 1"), Track(2, "TRACK09_10.m4a", "Bass"),
                         Track(3, "TRACK03.m4a", "Vox")]
    run(store, session_root)
    data = store.analysis[("beats", SID, None, None)]["data"]
    assert data["tracks"] == ["TRACK01.m4a", "TRACK09_10.m4a", "TRACK03.m4a"]
    beats = np.array(data["beats"])
    for start, end, bpm in SONGS:
        assert bpm_of(beats[(beats >= start + 5) & (beats < end - 5)]) == pytest.approx(bpm, rel=0.03)


def test_no_handler_for_region_tempo() -> None:
    assert "tempo" not in " ".join(jobs.HANDLERS)


def test_analysis_done_queues_the_sessions_identification(monkeypatch: pytest.MonkeyPatch) -> None:
    from livetrak_worker.db import Job

    store = FakeStore()
    monkeypatch.setattr(jobs, "analyze_session", lambda ctx, session_id: {"regions": 2})
    ctx = jobs.Context(store=store, session_root=Path("."))
    assert jobs.handle_analyze_session(ctx, Job(1, "analyze-session", {"sessionId": SID}, 1, 3)) == {"regions": 2}
    assert store.jobs == [{"type": "identify-session", "payload": {"sessionId": SID},
                           "dedupe_key": f"identify-session:{SID}", "priority": 5, "delay_seconds": 0.0}]
    # a failed analysis queues nothing
    def boom(ctx: jobs.Context, session_id: int) -> dict:
        raise RuntimeError("no")
    monkeypatch.setattr(jobs, "analyze_session", boom)
    with pytest.raises(RuntimeError):
        jobs.handle_analyze_session(ctx, Job(1, "analyze-session", {"sessionId": SID}, 1, 3))
    assert len(store.jobs) == 1
