"""Song identifiers over window fingerprints, for the evaluation harness.

A song is recognised from the takes of it that people tagged in *other*
sessions. Every window of those takes (`windows.SessionWindows`) is kept with
its song; a region of the session in question is then answered from its own
windows:

 - `knn`: each window looks up its `k` most similar training windows
   (cosine) and gives each one's song a vote weighted by the similarity; a
   window's votes add up to 1. The region's score for a song is the mean of
   its windows' votes, and its guess the song with the highest score.
 - `centroid`: each song is one vector, the mean of its training windows;
   a window's score for a song is its cosine to that; the region's score is
   the mean over its windows.

The guess comes with a **confidence**: the median, over the region's
windows, of the window's best cosine to a training window of the guessed
song (to the song's centroid, for `centroid`), between 0 and 1. It says how
close the region is to something known, not how far ahead the winner is: a
jam's windows all vote for *some* song, and the winner's share of the votes
tells a jam from a song worse than the closeness does (README). The median
rather than the mean, so that a count-in or a botched ending doesn't pull a
take down. Below `Method.min_confidence` the answer is "unknown"
(`Guess(None, confidence)`).

The index is brute force: one matrix product per region against every
training window. With `n` training windows of `d` numbers that is `n * d`
multiplications per window asked about (2,000 windows of 512: a millisecond).
An approximate index (pgvector's HNSW, FAISS) would only be needed past a
few hundred thousand windows, and wants unit-length vectors and the cosine
(or inner product) metric, which is what is stored here.

`register()` adds the identifiers to `evaluate.IDENTIFIERS`; the harness's
command line calls it.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import evaluate as ev
from .fingerprints import FINGERPRINTS, unit
from .windows import Fingerprint, SessionWindows, WindowParams, embed_session

RULES = ("knn", "centroid")
Bounds = tuple[float, float]


@dataclass(frozen=True)
class Method:
    fingerprint: str = "clap"
    windows: WindowParams = WindowParams()
    rule: str = "knn"
    k: int = 5
    # Subtract the mean training window before comparing: what all of the
    # band's playing has in common (the room, the instruments) then counts for
    # nothing.
    center: bool = False
    # a region whose confidence is below this is answered "unknown"
    min_confidence: float = 0.0

    def __post_init__(self) -> None:
        if self.rule not in RULES:
            raise ValueError(f"rule {self.rule!r}: expected one of {', '.join(RULES)}")
        if self.k < 1:
            raise ValueError("k must be at least 1")


@dataclass(frozen=True)
class Index:
    """The training windows: unit vectors, each with the song of its take."""

    vectors: np.ndarray     # (n, d), unit length (after centring, if any)
    songs: np.ndarray       # (n,) song id of each window
    takes: np.ndarray       # (n,) which take (a running number) each window is from
    positions: np.ndarray   # (n,) where in its take each window is: 0 at its start .. 1 at its end
    song_ids: np.ndarray    # the distinct songs, ascending
    centroids: np.ndarray   # (songs, d) unit length, in the order of song_ids
    mean: np.ndarray        # (d,) what is subtracted from a window first (zeros unless centred)


def build_index(takes: Sequence[tuple[np.ndarray, int]], center: bool = False) -> Index:
    """`takes`: (the windows of one take (m, d), its song id)."""
    takes = [(v, song) for v, song in takes if len(v)]
    if not takes:
        empty = np.zeros((0, 0), dtype=np.float32)
        none = np.zeros(0, dtype=np.int64)
        return Index(empty, none, none, np.zeros(0), none, empty, np.zeros(0, dtype=np.float32))
    raw = np.concatenate([v for v, _ in takes]).astype(np.float32)
    songs = np.concatenate([np.full(len(v), song, dtype=np.int64) for v, song in takes])
    numbers = np.concatenate([np.full(len(v), i, dtype=np.int64) for i, (v, _) in enumerate(takes)])
    positions = np.concatenate([np.linspace(0.0, 1.0, len(v)) for v, _ in takes])
    mean = unit(raw).mean(axis=0) if center else np.zeros(raw.shape[1], dtype=np.float32)
    vectors = unit(unit(raw) - mean) if center else unit(raw)
    song_ids = np.unique(songs)
    centroids = unit(np.stack([vectors[songs == s].mean(axis=0) for s in song_ids]))
    # with centring, a query is scaled to length 1 before the mean comes off, like the training windows
    return Index(vectors, songs, numbers, positions, song_ids, centroids, mean.astype(np.float32))


def prepare(index: Index, vectors: np.ndarray) -> np.ndarray:
    """Windows to ask about, made comparable with the index's."""
    return unit(unit(np.asarray(vectors, dtype=np.float32)) - index.mean)


def window_scores(index: Index, queries: np.ndarray, rule: str = "knn", k: int = 5) -> tuple[np.ndarray, np.ndarray]:
    """Per window (rows, already `prepare`d) and song (columns, in the order
    of `index.song_ids`): the score that is voted with, and the similarity
    the confidence is made of."""
    n_songs = len(index.song_ids)
    if n_songs == 0 or len(queries) == 0:
        return np.zeros((len(queries), n_songs)), np.zeros((len(queries), n_songs))
    if rule == "centroid":
        sims = queries @ index.centroids.T
        return sims, sims
    sims = queries @ index.vectors.T                       # (m, n)
    column = np.searchsorted(index.song_ids, index.songs)  # song column of each training window
    best = np.full((len(queries), n_songs), -1.0)
    for c in range(n_songs):
        best[:, c] = sims[:, column == c].max(axis=1)
    k = min(k, sims.shape[1])
    nearest = np.argpartition(-sims, k - 1, axis=1)[:, :k]
    weight = np.maximum(np.take_along_axis(sims, nearest, axis=1), 0.0)
    votes = np.zeros((len(queries), n_songs))
    rows = np.repeat(np.arange(len(queries)), k)
    np.add.at(votes, (rows, column[nearest].ravel()), weight.ravel())
    total = votes.sum(axis=1, keepdims=True)
    return votes / np.maximum(total, 1e-12), best


@dataclass(frozen=True)
class RegionGuess:
    ranking: list[int]            # song ids, best first (every song of the index)
    scores: list[float]           # the region's score for each, in that order
    confidence: float             # 0..1: closeness to the best song's training windows
    windows: np.ndarray           # indices (into the session's windows) the answer is made from
    labels: np.ndarray            # each of those windows' own best song
    similarity: np.ndarray = field(default_factory=lambda: np.zeros(0))  # each window's closeness to its own best song

    @property
    def song_id(self) -> int | None:
        return self.ranking[0] if self.ranking else None


def identify_region(index: Index, session: SessionWindows, bounds: Bounds, method: Method) -> RegionGuess:
    at = session.inside(*bounds)
    if len(at) == 0 or len(index.song_ids) == 0:
        return RegionGuess([], [], 0.0, at, np.zeros(0, dtype=np.int64))
    scores, sims = window_scores(index, prepare(index, session.vectors[at]), method.rule, method.k)
    region = scores.mean(axis=0)
    order = np.argsort(-region, kind="stable")
    own = scores.argmax(axis=1)
    confidence = float(np.clip(np.median(sims[:, order[0]]), 0.0, 1.0))
    return RegionGuess([int(index.song_ids[i]) for i in order], [float(region[i]) for i in order], confidence, at,
                       index.song_ids[own], sims[np.arange(len(at)), own])


def label_windows(index: Index, session: SessionWindows, method: Method) -> tuple[np.ndarray, np.ndarray]:
    """Every window of the session on its own: its best song (-1 for a
    skipped window) and its similarity to it. What boundary fixing would read."""
    labels = np.full(len(session.valid), -1, dtype=np.int64)
    closeness = np.zeros(len(session.valid))
    at = np.flatnonzero(session.valid)
    if len(at) and len(index.song_ids):
        scores, sims = window_scores(index, prepare(index, session.vectors[at]), method.rule, method.k)
        own = scores.argmax(axis=1)
        labels[at] = index.song_ids[own]
        closeness[at] = sims[np.arange(len(at)), own]
    return labels, closeness


def matched_positions(index: Index, session: SessionWindows) -> np.ndarray:
    """Per window of the session: where in its take the most similar training
    window is (0 start .. 1 end; nan for a skipped window). Through a take it
    climbs; where the band starts the song again it falls back, which is the
    one thing that tells two takes of the same song played back to back apart."""
    out = np.full(len(session.valid), np.nan)
    at = np.flatnonzero(session.valid)
    if len(at) and len(index.vectors):
        nearest = (prepare(index, session.vectors[at]) @ index.vectors.T).argmax(axis=1)
        out[at] = index.positions[nearest]
    return out


def training_takes(session: ev.TruthSession) -> list[ev.TruthRegion]:
    """The regions an identifier may learn from: confirmed by a person, not
    rejected, tagged with a song."""
    return [r for r in session.regions if r.confirmed and not r.rejected and r.song_id is not None]


class WindowIdentifier:
    """`evaluate.SongIdentifier` over a `Method`."""

    def __init__(self, method: Method = Method(), cache_dir: Path | None = None,
                 fingerprint: Fingerprint | None = None) -> None:
        self.method = method
        self.cache_dir = cache_dir
        self.fingerprint = fingerprint if fingerprint is not None else FINGERPRINTS[method.fingerprint]()
        self.index = build_index([])

    def windows(self, folder: Path, tracks: Sequence[ev.Track]) -> SessionWindows:
        return embed_session(folder, tracks, self.fingerprint, self.method.windows, self.cache_dir)

    def fit(self, training: Sequence[ev.TruthSession], session_root: Path) -> None:
        takes = []
        for session in training:
            regions = training_takes(session)
            if not regions:
                continue
            w = self.windows(session_root / session.folder, session.tracks)
            takes += [(w.vectors[w.inside(r.start, r.end)], r.song_id) for r in regions]
        self.index = build_index(takes, self.method.center)

    def explain(self, session: ev.BlindSession, regions: Sequence[Bounds]) -> list[RegionGuess]:
        w = self.windows(session.path, session.tracks)
        return [identify_region(self.index, w, bounds, self.method) for bounds in regions]

    def identify(self, session: ev.BlindSession, regions: Sequence[Bounds]) -> list[ev.Guess]:
        out = []
        for g in self.explain(session, regions):
            known = g.song_id is not None and g.confidence >= self.method.min_confidence
            out.append(ev.Guess(g.song_id if known else None, g.confidence))
        return out


# name -> method, as registered with the harness. All of them always name a
# song (`min_confidence` 0), so the harness's table covers every region; the
# threshold below which a region should be "unknown" is measured by
# `identify_report` (README, "Open set").
METHODS: dict[str, Method] = {
    "chroma-knn": Method("chroma"),
    "chroma-centroid": Method("chroma", rule="centroid"),
    "chroma-ki-knn": Method("chroma-ki"),
    "mfcc-knn": Method("mfcc", center=True),
    "clap-knn": Method("clap"),
    "clap-centroid": Method("clap", rule="centroid"),
}


def register(cache_dir: Path | None = None) -> None:
    """Adds every method to the harness's identifiers, by name. Their windows
    are cached under `cache_dir` (the harness passes the directory of its
    loudness envelopes); with None, computed on every run."""
    for name, method in METHODS.items():
        ev.register_identifier(name, lambda method=method: WindowIdentifier(method, cache_dir))

