"""Window features, fingerprints, song identifiers and grouping, on synthetic
audio: "songs" are chord loops written to wav files. Nothing here needs the
CLAP model or the network; the one test that runs the model is skipped when
the file is absent."""

from __future__ import annotations

import dataclasses
import json
import wave
from pathlib import Path

import numpy as np
import pytest

from livetrak_worker import evaluate as ev
from livetrak_worker import fingerprints as fp
from livetrak_worker import grouping
from livetrak_worker import identify as idf
from livetrak_worker import windows as win
from livetrak_worker.db import Track
from livetrak_worker.evaluate import TruthRegion, TruthSession

SR = 22050
PARAMS = win.WindowParams(window_seconds=4.0, hop_seconds=2.0)

# chords as MIDI notes; each loop is four chords, half a second each
C, G, AM, F = (48, 52, 55), (43, 47, 50), (45, 48, 52), (41, 45, 48)
SONG_A = (C, G, AM, F)                                  # I V vi IV
SONG_B = ((50, 53, 57), (46, 50, 53), (52, 55, 58), (45, 49, 52, 55))   # Dm Bb Edim A7
SONG_C = ((47, 50, 54), (42, 46, 49), (40, 44, 47), (47, 51, 54))       # Bm F# E B


def loop(chords: tuple, seconds: float, *, transpose: int = 0, noise: float = 0.0, seed: int = 0,
         sr: int = SR) -> np.ndarray:
    """A chord loop: every note a few decaying harmonics, plus white noise."""
    rng = np.random.default_rng(seed)
    t = np.arange(int(seconds * sr)) / sr
    out = np.zeros(len(t))
    which = (t // 0.5).astype(int) % len(chords)
    for i, notes in enumerate(chords):
        tone = np.zeros(len(t))
        for note in notes:
            f = 440.0 * 2 ** ((note + transpose - 69) / 12)
            tone += sum(np.sin(2 * np.pi * f * h * t) / h for h in (1, 2, 3))
        out += tone * (which == i)
    out = 0.08 * out + noise * rng.standard_normal(len(t))
    return out.astype(np.float32)


def write_wav(path: Path, samples: np.ndarray, sr: int = SR) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(sr)
        f.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())


TRACKS = (Track(1, "TRACK04.wav", "Git A"), Track(2, "TRACK03.wav", "Kick"), Track(3, "TRACK09_10.wav", "PC Aux"))


def write_session(root: Path, folder: str, seconds: float, parts: list[tuple[float, np.ndarray]]) -> None:
    """A guitar track with `parts` (start, signal) on silence, a kick track of
    clicks, and an aux track of loud noise that must never be heard."""
    guitar = np.zeros(int(seconds * SR), dtype=np.float32)
    for start, signal in parts:
        a = int(start * SR)
        guitar[a:a + len(signal)] += signal
    kick = np.zeros_like(guitar)
    kick[::SR // 2] = 0.9
    aux = 0.5 * np.random.default_rng(9).standard_normal(len(guitar)).astype(np.float32)
    for track, samples in zip(TRACKS, (guitar, kick, aux)):
        write_wav(root / folder / track.file, samples)


def region(rid: int, start: float, end: float, song: int | None, **kw) -> TruthRegion:
    return TruthRegion(rid, start, end, song, f"song {song}" if song else None, confirmed=True, **kw)


@pytest.fixture(scope="module")
def sessions(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, TruthSession, TruthSession, TruthSession]:
    """Three sessions. `one` and `two` have songs 1 (A) and 2 (B); `three` has
    a noisy take of 1, a take of 2, song 3 (C, nowhere else) and a take of 1
    played three semitones up."""
    root = tmp_path_factory.mktemp("sessions")
    write_session(root, "one", 52, [(2, loop(SONG_A, 20)), (26, loop(SONG_B, 20))])
    write_session(root, "two", 52, [(4, loop(SONG_B, 20, noise=0.01, seed=1)), (28, loop(SONG_A, 20, noise=0.01, seed=2))])
    write_session(root, "three", 100, [(4, loop(SONG_A, 20, noise=0.03, seed=3)), (30, loop(SONG_B, 20, seed=4)),
                                       (54, loop(SONG_C, 20)), (78, loop(SONG_A, 20, transpose=3))])
    one = TruthSession(1, "one", True, TRACKS, (), (
        region(1, 2, 22, 1), region(2, 26, 46, 2),
        # neither may be learnt from: not confirmed, and rejected
        TruthRegion(3, 26, 46, 9, "nine", confirmed=False), TruthRegion(4, 2, 22, 9, "nine", confirmed=True, rejected=True)))
    two = TruthSession(2, "two", True, TRACKS, (), (region(5, 4, 24, 2), region(6, 28, 48, 1)))
    three = TruthSession(3, "three", True, TRACKS, (), (
        region(7, 4, 24, 1), region(8, 30, 50, 2), region(9, 54, 74, 3), region(10, 78, 98, 1)))
    return root, one, two, three


def blind(root: Path, s: TruthSession) -> ev.BlindSession:
    return ev.BlindSession(s.id, s.folder, root / s.folder, s.tracks, s.markers)


# --- windows --------------------------------------------------------------------------------

class Bands:
    """A fingerprint cheap enough to count: the energy in eight bands."""

    name = "bands"
    sample_rate = 8000
    version = 1

    def __init__(self) -> None:
        self.calls = 0

    def embed(self, windows: np.ndarray) -> np.ndarray:
        self.calls += 1
        spectrum = np.abs(np.fft.rfft(windows, axis=1)) ** 2
        return np.stack([band.sum(axis=1) for band in np.array_split(spectrum, 8, axis=1)], axis=1)


def test_mix_leaves_out_the_aux_and_optionally_the_drums() -> None:
    tracks = [Track(i, f"T{i}", n) for i, n in enumerate(["OH", "Snare", "Kick", "Git A", "Bas K", "VB", "V", "PC Aux", "7"])]
    assert [t.name for t in win.mix_tracks(tracks, "pitched")] == ["Git A", "Bas K", "VB", "V", "7"]
    assert [t.name for t in win.mix_tracks(tracks, "all")] == ["OH", "Snare", "Kick", "Git A", "Bas K", "VB", "V", "7"]
    assert win.is_aux_track("PC Aux") and win.is_aux_track("aux in") and not win.is_aux_track("Auxiliary snare")
    with pytest.raises(ValueError, match="mix"):
        win.WindowParams(mix="drums")
    with pytest.raises(ValueError, match="whole multiple"):
        win.WindowParams(window_seconds=10, hop_seconds=4)


def test_windows_overlap_by_hops_and_drop_the_tail() -> None:
    chunks = iter([np.arange(0, 7, dtype=np.int16), np.arange(7, 9, dtype=np.int16), np.arange(9, 23, dtype=np.int16)])
    blocks = list(win._blocks(chunks, 4))
    assert [len(b) for b in blocks] == [4, 4, 4, 4, 4, 3]
    assert np.allclose(np.concatenate(blocks) * 32768, np.arange(23))
    windows = list(win.stream_windows(iter(blocks), 4, 3))
    # 23 samples, hop 4, window 12: windows start at 0, 4, 8; the 3-sample tail is dropped
    assert [list((w * 32768).round().astype(int)[[0, -1]]) for w in windows] == [[0, 11], [4, 15], [8, 19]]


def test_session_windows_skip_silence_and_are_cached(sessions, tmp_path: Path) -> None:
    root, one, _, _ = sessions
    bands = Bands()
    w = win.embed_session(root / "one", one.tracks, bands, PARAMS, tmp_path)
    # 52 s, 4 s windows every 2 s
    assert len(w.valid) == 25 and list(w.starts[:3]) == [0.0, 2.0, 4.0] and w.vectors.shape == (25, 8)
    # the guitar plays 2-22 and 26-46: the window at 22 (22-26) and the last two (46-50, 48-52) are silent
    silent = [i for i in range(25) if not w.valid[i]]
    assert silent == [11, 23, 24]
    assert not w.vectors[silent].any() and w.vectors[w.valid].any(axis=1).all()
    assert (w.level_db[silent] < -60).all()
    # a region's windows: those wholly inside; the aux track's noise is nowhere (it would fill the silence)
    assert list(w.inside(2, 22)) == [1, 2, 3, 4, 5, 6, 7, 8, 9]
    assert list(w.inside(26, 46)) == [13, 14, 15, 16, 17, 18, 19, 20, 21]
    assert list(w.inside(22.5, 25.5)) == []        # only the silent window
    assert list(w.inside(9, 11)) == [4]            # shorter than a window: the one centred on it

    calls = bands.calls
    again = win.embed_session(root / "one", one.tracks, bands, PARAMS, tmp_path)
    assert bands.calls == calls and np.array_equal(again.vectors, w.vectors) and np.array_equal(again.valid, w.valid)
    # other parameters, another entry; with the drums in the mix nothing is silent
    drums = win.embed_session(root / "one", one.tracks, bands, dataclasses.replace(PARAMS, mix="all"), tmp_path)
    assert bands.calls > calls and drums.valid.all()
    # a changed track file is a miss
    calls = bands.calls
    path = root / "one" / "TRACK04.wav"
    stat = path.stat()
    import os
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
    win.embed_session(root / "one", one.tracks, bands, PARAMS, tmp_path)
    assert bands.calls > calls

    with pytest.raises(FileNotFoundError, match="no track files"):
        win.embed_session(root / "nowhere", one.tracks, bands, PARAMS, tmp_path)


# --- fingerprints -------------------------------------------------------------------------------

def test_chroma_tells_loops_apart_and_key_invariance_survives_transposing() -> None:
    plain, invariant = fp.ChromaFingerprint(), fp.ChromaFingerprint(key_invariant=True)
    takes = np.stack([loop(SONG_A, 4), loop(SONG_A, 4, noise=0.02, seed=1), loop(SONG_B, 4), loop(SONG_A, 4, transpose=3)])

    def cosines(f) -> np.ndarray:
        v = fp.unit(f.embed(takes))
        return v @ v[0]

    same, other, moved = cosines(plain)[1:]
    assert plain.embed(takes).shape == (4, 156) and same > 0.95 and same - other > 0.2 and same - moved > 0.2
    same, other, moved = cosines(invariant)[1:]
    # (it keeps less of the loop, so another loop is not as far off as in the plain form)
    assert invariant.embed(takes).shape == (4, 78) and same > 0.99 and moved > 0.99 and moved - other > 0.05


def test_chroma_vector_is_unchanged_by_a_roll_only_when_key_invariant() -> None:
    chroma = np.random.default_rng(0).random((12, 40))
    rolled = np.roll(chroma, 5, axis=0)
    assert np.allclose(fp.chroma_vector(chroma, 5, True), fp.chroma_vector(rolled, 5, True), atol=1e-6)
    assert not np.allclose(fp.chroma_vector(chroma, 5), fp.chroma_vector(rolled, 5), atol=1e-3)


def test_clap_features_follow_the_reference_recipe() -> None:
    librosa = pytest.importorskip("librosa")
    wave_ = loop(SONG_A, 10, noise=0.01, sr=fp.CLAP_SAMPLE_RATE)
    features = fp.clap_features(wave_[None, :])
    assert features.shape == (1, 1, 1001, 64) and features.dtype == np.float32
    # the same recipe by an independent implementation
    mel = librosa.feature.melspectrogram(y=wave_.astype(np.float64), sr=48000, n_fft=1024, hop_length=480, window="hann",
                                         center=True, pad_mode="reflect", power=2.0, n_mels=64, fmin=50, fmax=14000,
                                         htk=False, norm="slaney")
    assert np.abs(features[0, 0] - 10 * np.log10(np.maximum(mel.T, 1e-10))).max() < 1e-2
    filters = fp.clap_mel_filters()
    assert filters.shape == (513, 64) and (filters >= 0).all()
    assert np.allclose(filters, librosa.filters.mel(sr=48000, n_fft=1024, n_mels=64, fmin=50, fmax=14000).T, atol=1e-7)

    # "repeatpad": 4 s is repeated twice and padded with 2 s of zeros; 10 s is the most
    short = wave_[:4 * 48000]
    by_hand = np.concatenate([short, short, np.zeros(2 * 48000, dtype=np.float32)])
    assert np.array_equal(fp.clap_features(short[None, :]), fp.clap_features(by_hand[None, :]))
    assert fp.clap_features(np.zeros((2, 480000), dtype=np.float32)).min() == -100.0
    with pytest.raises(ValueError, match="at most 480000"):
        fp.clap_features(np.zeros((1, 480001), dtype=np.float32))


def test_model_file_is_refused_unless_it_is_the_pinned_one(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import hashlib

    model = tmp_path / "audio_model.onnx"
    with pytest.raises(fp.ModelError, match="not found"):
        fp.verify_model(model)
    model.write_bytes(b"not the model")
    with pytest.raises(fp.ModelError, match="13 bytes, expected 281749092"):
        fp.verify_model(model)
    # the right size is not enough
    with pytest.raises(fp.ModelError, match="sha256 .* refusing"):
        fp.verify_model(model, size=13)
    assert fp.verify_model(model, size=13, sha256=hashlib.sha256(b"not the model").hexdigest()) == model

    # the fingerprint checks before onnxruntime sees the file
    clap = fp.ClapFingerprint(model)
    with pytest.raises(fp.ModelError):
        clap.embed(np.zeros((1, 48000), dtype=np.float32))
    assert clap._session is None

    monkeypatch.setenv("LIVETRAK_MODEL_DIR", str(tmp_path))
    assert fp.clap_model_path() == tmp_path / "larger_clap_music_and_speech-e9fd5ac1dbf3" / "audio_model.onnx"
    assert fp.main(["--verify-clap"]) == 1
    assert fp.CLAP_URL == ("https://huggingface.co/Xenova/larger_clap_music_and_speech/resolve/"
                           "e9fd5ac1dbf3280936a7fc3ec8a020453ff184db/onnx/audio_model.onnx")


@pytest.mark.skipif(not fp.clap_model_path().is_file(), reason="the CLAP model is not downloaded")
def test_clap_embeds_windows() -> None:
    clap = fp.ClapFingerprint()
    takes = np.stack([loop(SONG_A, 10, sr=48000), loop(SONG_A, 10, noise=0.01, seed=1, sr=48000), loop(SONG_B, 10, sr=48000)])
    v = clap.embed(takes)
    assert v.shape == (3, 512) and np.isfinite(v).all()
    assert np.allclose(v, clap.embed(takes), atol=1e-5)
    u = fp.unit(v)
    noise = fp.unit(clap.embed(0.1 * np.random.default_rng(0).standard_normal((1, 480000)).astype(np.float32)))[0]
    assert u[0] @ u[1] > u[0] @ noise


# --- voting, on vectors --------------------------------------------------------------------------

def vectors(*rows: tuple[float, float, float]) -> np.ndarray:
    return np.array(rows, dtype=np.float32)


def test_knn_votes_and_centroids() -> None:
    # song 7 along x (two takes), song 8 along y; one stray window of 8 lies near x
    index = idf.build_index([(vectors((1, 0, 0), (0.9, 0.1, 0)), 7), (vectors((1, 0.1, 0)), 7),
                             (vectors((0, 1, 0), (0.1, 1, 0), (0.95, 0.3, 0)), 8)])
    assert list(index.song_ids) == [7, 8] and list(index.songs) == [7, 7, 7, 8, 8, 8] and list(index.takes) == [0, 0, 1, 2, 2, 2]
    assert np.allclose(np.linalg.norm(index.vectors, axis=1), 1) and np.allclose(np.linalg.norm(index.centroids, axis=1), 1)

    q = idf.prepare(index, vectors((2, 0.1, 0), (0, 3, 0.1)))
    votes, best = idf.window_scores(index, q, "knn", k=3)
    assert np.allclose(votes.sum(axis=1), 1)
    # near x the three nearest are all of song 7; with k=4 the stray window of 8 gets a say
    assert votes[0, 0] == pytest.approx(1.0) and votes[1, 1] == pytest.approx(1.0)
    assert 0.2 < idf.window_scores(index, q, "knn", k=4)[0][0, 1] < 0.3
    # the similarity is the best cosine to a window of each song, whatever was voted
    assert best[0, 0] > 0.99 and best[0, 1] == pytest.approx(float(q[0] @ index.vectors[5]))
    scores, sims = idf.window_scores(index, q, "centroid")
    assert scores is sims and list(scores.argmax(axis=1)) == [0, 1]

    # centring takes off what every training window shares
    centred = idf.build_index([(vectors((1, 0, 5), (0.9, 0.1, 5)), 7), (vectors((0, 1, 5), (0.1, 1, 5)), 8)], center=True)
    plain = idf.build_index([(vectors((1, 0, 5), (0.9, 0.1, 5)), 7), (vectors((0, 1, 5), (0.1, 1, 5)), 8)])
    assert (plain.vectors @ plain.vectors.T).min() > 0.9 and (centred.vectors @ centred.vectors.T).min() < -0.9

    empty = idf.build_index([])
    assert idf.window_scores(empty, np.zeros((2, 3)))[0].shape == (2, 0)
    with pytest.raises(ValueError, match="rule"):
        idf.Method(rule="vote")


# --- identifiers, on audio -------------------------------------------------------------------------

@pytest.mark.parametrize("name", ["chroma-knn", "chroma-centroid"])
def test_identifier_names_known_songs_and_not_the_unknown_one(sessions, tmp_path: Path, name: str) -> None:
    root, one, two, three = sessions
    method = dataclasses.replace(idf.METHODS[name], windows=PARAMS)
    identifier = idf.WindowIdentifier(method, tmp_path)
    identifier.fit([one, two], root)
    # learnt from the confirmed takes only: song 9's regions are unconfirmed or rejected
    assert list(identifier.index.song_ids) == [1, 2] and len(set(identifier.index.takes)) == 4

    bounds = [r.bounds for r in three.regions]
    noisy, other, unknown, transposed = identifier.explain(blind(root, three), bounds)
    assert (noisy.song_id, other.song_id) == (1, 2)
    assert noisy.ranking == [1, 2] and len(noisy.windows) == 9 and (noisy.labels == 1).all() and (other.labels == 2).all()
    # song 3 was never heard: some song still wins the vote, but nothing is close to it
    assert unknown.confidence < min(noisy.confidence, other.confidence) - 0.1
    assert noisy.confidence > 0.9 and 0.0 <= unknown.confidence <= 1.0
    # nothing to go on: no windows in the span
    assert identifier.explain(blind(root, three), [(24.5, 29.5)])[0].song_id is None

    # every guess is a song when no threshold is set; "unknown" below it when one is
    guesses = identifier.identify(blind(root, three), bounds)
    assert [g.song_id for g in guesses[:2]] == [1, 2] and guesses[2].song_id in (1, 2)
    threshold = (unknown.confidence + min(noisy.confidence, other.confidence)) / 2
    strict = idf.WindowIdentifier(dataclasses.replace(method, min_confidence=threshold), tmp_path)
    strict.fit([one, two], root)
    guesses = strict.identify(blind(root, three), bounds)
    assert [g.song_id for g in guesses[:3]] == [1, 2, None] and guesses[2].confidence == pytest.approx(unknown.confidence)


def test_transposed_take_is_matched_by_the_key_invariant_chroma(sessions, tmp_path: Path) -> None:
    root, one, two, three = sessions
    found = {}
    for name in ("chroma-knn", "chroma-ki-knn"):
        identifier = idf.WindowIdentifier(dataclasses.replace(idf.METHODS[name], windows=PARAMS), tmp_path)
        identifier.fit([one, two], root)
        found[name] = identifier.explain(blind(root, three), [r.bounds for r in three.regions])
    noisy, _, unknown, transposed = found["chroma-ki-knn"]
    assert transposed.song_id == 1 and transposed.confidence > 0.99 and transposed.confidence > unknown.confidence
    # in the plain chroma the same take is far from everything it knows
    assert found["chroma-knn"][3].confidence < found["chroma-knn"][0].confidence - 0.2


def test_window_labels_change_where_the_song_does(sessions, tmp_path: Path) -> None:
    root, one, two, three = sessions
    identifier = idf.WindowIdentifier(dataclasses.replace(idf.METHODS["chroma-knn"], windows=PARAMS), tmp_path)
    identifier.fit([one, two], root)
    w = identifier.windows(root / "three", three.tracks)
    labels, closeness = idf.label_windows(identifier.index, w, identifier.method)
    assert len(labels) == len(w.valid) and (labels[~w.valid] == -1).all() and (closeness[~w.valid] == 0).all()
    # song 1 from 4 to 24, song 2 from 30 to 50: windows wholly inside each say so
    assert (labels[w.inside(4, 24)] == 1).all() and (labels[w.inside(30, 50)] == 2).all()


def test_harness_scores_a_registered_identifier(sessions, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root, one, two, three = sessions
    monkeypatch.setattr(idf, "METHODS", {k: dataclasses.replace(m, windows=PARAMS) for k, m in idf.METHODS.items()
                                         if k.startswith("chroma")})
    monkeypatch.setattr(ev, "IDENTIFIERS", {})
    idf.register(tmp_path / "cache")
    assert sorted(ev.IDENTIFIERS) == ["chroma-centroid", "chroma-ki-knn", "chroma-knn"]

    results = ev.run([one, two, three], session_root=root, identifier="chroma-knn")
    by_folder = {s.folder: s.metrics["song_id"]["golden_bounds"] for s in results.sessions}
    # each session is asked about with the other two as training
    # (`one` has a third golden region, the unconfirmed one of song 9: asked about, and nothing could name it)
    assert (by_folder["one"]["n"], by_folder["one"]["correct"], by_folder["one"]["seen"]) == (3, 2, 2)
    assert (by_folder["two"]["n"], by_folder["two"]["correct"]) == (2, 2)
    # in `three`: the noisy take and song 2 are right; song 3 is in no other session and the transposed take is missed
    assert (by_folder["three"]["n"], by_folder["three"]["seen"]) == (4, 3)
    assert by_folder["three"]["correct"] >= 2
    assert results.identifier == "chroma-knn" and (tmp_path / "cache" / "one").is_dir()

    # and from the command line, which registers the identifiers itself
    monkeypatch.setattr(ev, "IDENTIFIERS", {})
    truth = tmp_path / "truth.json"
    ev.write_truth(ev.Truth((one, two, three)), truth)
    out = tmp_path / "out.json"
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "xdg"))
    assert ev.main(["--truth", str(truth), "--session-root", str(root), "--identifier", "chroma-knn", "--no-cache",
                    "--out", str(out)]) == 0
    total = json.loads(out.read_text())["total"]["song_id"]["golden_bounds"]
    assert total["n"] == 9 and total["seen"] == 7 and total["correct"] >= 6

    # as `python -m`: the identifiers must land in the registry that the run reads
    import subprocess
    import sys
    run = subprocess.run([sys.executable, "-m", "livetrak_worker.evaluate", "--truth", str(truth), "--session-root", str(root),
                          "--identifier", "nonesuch", "--no-cache"], capture_output=True, text=True,
                         cwd=Path(__file__).resolve().parent.parent)
    assert run.returncode != 0 and "registered: chroma-knn, chroma-centroid" in run.stderr


# --- grouping -----------------------------------------------------------------------------------------

def test_cluster_joins_while_the_mean_similarity_holds() -> None:
    sim = np.array([[1.0, 0.9, 0.8, 0.1],
                    [0.9, 1.0, 0.4, 0.1],
                    [0.8, 0.4, 1.0, 0.1],
                    [0.1, 0.1, 0.1, 1.0]])
    assert list(grouping.cluster(sim, 0.95)) == [0, 1, 2, 3]
    assert list(grouping.cluster(sim, 0.85)) == [0, 0, 1, 2]
    # 2 joins {0, 1} at their mean similarity to it: (0.8 + 0.4) / 2
    assert list(grouping.cluster(sim, 0.61)) == [0, 0, 1, 2]
    assert list(grouping.cluster(sim, 0.59)) == [0, 0, 0, 1]
    assert list(grouping.cluster(sim, 0.0)) == [0, 0, 0, 0]
    assert list(grouping.cluster(np.ones((1, 1)), 0.5)) == [0]


def test_grouping_scores() -> None:
    truth = [1, 1, 1, 2, 2, None, None]
    perfect = [0, 0, 0, 1, 1, 2, 3]
    s = grouping.pair_scores(perfect, truth)
    assert (s["pairs"], s["predicted"], s["true"], s["precision"], s["recall"], s["f"]) == (4, 4, 4, 1.0, 1.0, 1.0)
    assert grouping.adjusted_rand(perfect, truth) == pytest.approx(1.0)
    # one take of song 1 on its own, and the two jams lumped together
    worse = [0, 0, 5, 1, 1, 2, 2]
    s = grouping.pair_scores(worse, truth)
    assert (s["pairs"], s["predicted"], s["true"]) == (2, 3, 4) and s["precision"] == pytest.approx(2 / 3) and s["recall"] == 0.5
    assert 0 < grouping.adjusted_rand(worse, truth) < 1
    assert grouping.pair_scores([0, 1], [None, None])["precision"] is None
    assert grouping.song_group(worse, [0, 1, 2]) == {"takes": 3, "in_group": 2, "group_size": 2,
                                                     "recall": pytest.approx(2 / 3), "purity": 1.0}
    # a jam pulled into the song's group costs purity, not recall
    assert grouping.song_group([0, 0, 0, 1, 1, 0, 2], [0, 1, 2])["purity"] == 0.75


@pytest.mark.parametrize("similarity", [grouping.set_similarity, grouping.mean_similarity])
def test_takes_of_unknown_songs_group_and_noise_stays_alone(similarity) -> None:
    chroma = fp.ChromaFingerprint()
    rng = np.random.default_rng(5)

    def take(chords: tuple | None, seed: int, seconds: int = 12) -> np.ndarray:
        if chords is None:   # not a song: chords nobody plays twice
            jam = tuple(tuple(int(n) for n in rng.choice(np.arange(40, 60), 3, replace=False)) for _ in range(4))
            audio = loop(jam, seconds, noise=0.02, seed=seed)
        else:
            audio = loop(chords, seconds, noise=0.01, seed=seed)
        frames = [audio[a:a + 4 * SR] for a in range(0, len(audio) - 4 * SR + 1, 2 * SR)]
        return chroma.embed(np.stack(frames))

    # three takes of A (one of them short), two of B, three stretches that are no song
    regions = [take(SONG_A, 1), take(SONG_B, 2), take(None, 0), take(SONG_A, 3, seconds=6), take(SONG_B, 4), take(None, 0),
               take(SONG_A, 5), take(None, 0)]
    groups = list(grouping.cluster(similarity(regions), 0.8))
    assert groups == [0, 1, 2, 0, 1, 3, 0, 4]
    truth = [1, 2, None, 1, 2, None, 1, None]
    assert grouping.pair_scores(groups, truth)["f"] == 1.0 and grouping.adjusted_rand(groups, truth) == pytest.approx(1.0)
    # the windows' common part taken off: still the same groups, at a lower bar
    assert list(grouping.cluster(similarity(grouping.centered(regions)), 0.5)) == groups


# --- the comparison report ---------------------------------------------------------------------------

def test_report_pieces() -> None:
    from livetrak_worker import identify_report as rep

    # two constant stretches: the cut is where they fit best, strays and all
    assert rep.label_cut(np.array([4, 4, 7, 4, 4, 9, 9, 4, 9, 9])) == (5, 4, 9)
    assert rep.label_cut(np.array([4, 4, 4, 4])) is None
    # the matched position climbs through a take and falls back where the song starts again
    positions = np.array([0.5, 0.6, 0.8, 0.9, 1.0, 0.0, 0.1, 0.3, 0.4])
    cut, fall = rep.restart_cut(positions)
    assert cut == 5 and fall == pytest.approx(0.9 - 0.4 / 3)
    a, b = TruthRegion(1, 0, 100), TruthRegion(2, 110, 200)
    assert rep.gap_error(105, a, b) == 0 and rep.gap_error(96, a, b) == 4 and rep.gap_error(117.5, a, b) == 7.5

    assert rep.auc([3, 4], [1, 2]) == 1.0 and rep.auc([1, 2], [1, 2]) == 0.5 and rep.auc([], [1]) is None
    # the threshold that keeps 95% of 40 known regions lets the two lowest go
    assert rep.keep_threshold(np.arange(40) / 40) == pytest.approx(2 / 40)
    assert rep.keep_threshold([0.3, 0.9, 0.5]) == 0.3

    def row(fold: str, kind: str, confidence: float, right: bool = True) -> dict:
        return {"fold": fold, "kind": kind, "song": 1 if kind in ("known", "unseen") else None, "guess": 1 if right else 2,
                "confidence": confidence, "share": confidence}

    regions = [row("a", "known", 0.9), row("a", "known", 0.8), row("b", "known", 0.7, right=False), row("b", "known", 0.95),
               row("a", "unseen", 0.75), row("b", "invented", 0.6), row("b", "invented", 0.85), row("a", "rejected", 0.1)]
    o = rep.open_set(regions)
    assert o["threshold"] == 0.7 and o["known_kept"] == 1.0 and o["known_right"] == 3
    assert o["unseen"] == {"n": 1, "auc": 1.0, "flagged": 0.0, "held_out_flagged": 0.0}
    assert o["invented"]["flagged"] == 0.5 and o["invented"]["auc"] == pytest.approx(5 / 6)
    assert o["rejected"]["flagged"] == 1.0 and o["all"]["n"] == 4
    # fold a is judged by fold b's threshold (0.7) and b by a's (0.8): one of b's known regions falls under it
    assert o["held_out_thresholds"] == {"a": 0.7, "b": 0.8} and o["held_out_known_kept"] == 0.75
    assert o["invented"]["held_out_flagged"] == 0.5


def test_report_on_synthetic_sessions(sessions, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from livetrak_worker import identify_report as rep

    root, one, two, three = sessions
    monkeypatch.setattr(rep, "CONFIGS", {"chroma knn5": idf.Method("chroma", PARAMS),
                                         "chroma centroid": idf.Method("chroma", PARAMS, rule="centroid")})
    monkeypatch.setattr(rep, "PAIR_GAP_SECONDS", 8.0)
    truth = tmp_path / "truth.json"
    ev.write_truth(ev.Truth((one, two, three)), truth)
    out = tmp_path / "out"
    assert rep.main(["--truth", str(truth), "--session-root", str(root), "--cache-dir", str(tmp_path / "cache"),
                     "--out-dir", str(out)]) == 0
    report = json.loads((out / "identify-report.json").read_text())
    assert report["truth"]["takes"] == 8 and report["truth"]["songs"] == 3 and report["truth"]["songs_in_every_session"] == 2
    c = report["configs"]["chroma knn5"]
    # 2 + 2 + 3 regions of songs heard elsewhere (the transposed take is one, and is missed); song 3 only in `three`
    # (and song 9's unconfirmed region in `one`, which nothing was learnt from)
    assert c["total"]["known"] == 7 and c["total"]["unseen"] == 2 and c["total"]["top1"] >= 6 / 7
    assert c["folds"]["three"]["known"] == 3 and c["open_set"]["unseen"]["n"] == 2
    # song 1 then song 2 within 8 s of each other, in each session: the labels change in the gap
    d = c["boundaries"]["different_songs"]
    assert d["pairs"] == 3 and d["cut_within_5"] == 3 and d["songs_right"] == 3
    # grouping with every label hidden: the takes of songs 1 and 2 find each other
    best = max(report["grouping"]["chroma knn5"]["variants"]["set"]["thresholds"], key=lambda t: t["all_hidden"]["f"])
    # (song 9's region is the same audio as a take of song 2, so one pair can only count as wrong)
    assert best["all_hidden"]["recall"] >= 0.5 and best["all_hidden"]["precision"] >= 0.5 and best["hidden_song"]["songs"] == 2
    text = (out / "identify-report.md").read_text()
    assert "**Identification**" in text and "| chroma centroid |" in text and "song 1" not in text

    with pytest.raises(SystemExit, match="not a configuration"):
        rep.main(["--truth", str(truth), "--session-root", str(root), "--only", "nonesuch"])
    assert rep.cost("chroma", one, root, PARAMS, 2)["windows"] == 25
