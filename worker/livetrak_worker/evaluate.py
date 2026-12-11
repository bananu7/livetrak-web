"""Evaluation harness: the pipeline's song regions against human tags.

    python -m livetrak_worker.evaluate [--sessions FOLDER ...]   # run and score
    python -m livetrak_worker.evaluate --export truth.json       # DB -> truth file
    python -m livetrak_worker.evaluate --compare a.json b.json   # before / after

It runs the pipeline's segmentation on the **golden** sessions (the ones a
person vouched for: `sessions.golden_at`) and compares what it proposes with
what the person tagged. Nothing is written to the database, ever:

 - the pipeline runs against `RecordingStore`, an in-memory `Store` built from
   the truth, which holds no connection and only records what the job would
   have written;
 - the database is only read to load the truth, by this module's own SELECTs
   on a connection whose transactions are all `READ ONLY` (`read_only_connection`),
   so Postgres itself refuses a write. `PgStore` is never constructed here.

Truth comes from the live database (`DATABASE_URL`) or from a truth file
written by `--export`, which holds everything a run needs (sessions, tracks,
markers, regions including rejected ones, song titles): with it and the
session folders copied under `SESSION_ROOT`, no database is needed.

A golden session starts from nothing here: the pipeline proposes as it would
for a freshly uploaded session, with none of the human's regions in its way.

Definitions
===========

`G`: the session's golden regions: every region that is not rejected (whatever
its source; a golden session's regions are all vouched for). `R`: its rejected
("not a song") regions. `P`: the spans the pipeline proposes. All in seconds
from the session start. Lengths are `end - start`; a region of no length
overlaps nothing.

Boundaries
----------
For a tolerance of 5 s and of 10 s, starts and ends separately: predicted
starts are paired one to one with golden starts no further than the tolerance
apart (inclusive), as many pairs as possible (sorted two-pointer sweep, which
is optimal on a line). `hits` is the number of pairs.

    precision = hits / |P|     recall = hits / |G|     F = 2PR / (P + R)

`both` pools the two: hits, predicted and golden counts of starts and ends
added up (a start is never paired with an end). A ratio with a zero
denominator is null ("n/a"), and so is F when either side is.

Region matching
---------------
`IoU(p, g) = overlap / union`. Pairs with IoU >= 0.5 are taken greedily, best
IoU first (ties: earlier golden, then earlier prediction), each region in at
most one pair. Those are the **matched** regions; precision, recall and F are
computed from them as above.

Every golden region is exactly one of, in this order:
 - `matched`;
 - `split`: at least two predictions each lie at least half inside it
   (overlap / prediction length >= 0.5): the song was cut into pieces;
 - `glued`: at least half of it lies inside one prediction (overlap / golden
   length >= 0.5) that also holds at least half of another golden region:
   songs played back to back came out as one region;
 - `missed`: anything else, which includes a song found with bounds so far
   off that none of the above holds.

Every prediction is exactly one of, in this order:
 - `matched`;
 - `glued`: it holds at least half of two or more golden regions;
 - `fragment`: at least half of it lies inside one golden region (a piece of
   a split song, or a short proposal inside a long song);
 - `invented_rejected`: its IoU with a rejected region is >= 0.5: the
   pipeline proposed what a person had judged not a song;
 - `misbounded`: it overlaps a golden region, but not well enough for any of
   the above;
 - `invented`: it overlaps no golden region at all.

So the counts on each side add up to |G| and |P|. Matched comes first on both
sides: with a long and a short song glued into one prediction, the prediction
can still match the long one; then only the short one counts as glued and no
prediction does. "Invented regions" in a report are `invented` and
`invented_rejected`, shown apart.

`--compare` also counts the golden regions' kinds per `regions.source`
(`by_source`): an `auto` region is a proposal a person kept, usually with the
bounds the pipeline gave it, so it agrees with the pipeline by construction;
only a `manual` one was drawn or cut by hand.

Also reported over the matched pairs: mean IoU, and the mean absolute start
and end error in seconds.

Song identification
-------------------
Scored when an identifier is registered (`register_identifier`; `identify.py`
has the ones over window fingerprints) and chosen with `--identifier`;
otherwise "n/a". For each tested session a new identifier
is built, fitted on every *other* session of the truth (golden or merely
labelled), and shown the tested session without its regions or songs
(`BlindSession`): leave one session out, enforced here rather than left to the
identifier.

 - `matched`: asked about the predicted bounds of each matched pair whose
   golden region has a song;
 - `golden_bounds`: asked about the golden bounds of every golden region with
   a song, which scores the identifier apart from the segmentation.

For each: `top1` = right answers / regions asked about (no answer is a wrong
one); `seen` and `top1_seen` are the same over regions whose song occurs in
the training sessions (the others cannot be named). Per confidence threshold
t in 0.0, 0.1 ... 0.9: `coverage` = answers with confidence >= t / regions
asked about, `accuracy` = right ones among those / those.

Totals
------
Counts are added up over the sessions and the ratios computed from the sums
(micro average): a session with many songs weighs more than one with few.
"""

from __future__ import annotations

import argparse
import dataclasses
import functools
import json
import logging
import os
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from . import jobs
from . import segment as seg
from .db import Region, Session, Track
from .features import FRAME_SECONDS, analyse_track
from .audio import PEAKS_SAMPLE_RATE

log = logging.getLogger(__name__)

TRUTH_VERSION = 1
RESULTS_VERSION = 1
# Bump when the cached loudness envelope would come out differently
# (features.RmsAccumulator, the decode).
FEATURE_VERSION = 1

TOLERANCES = (5.0, 10.0)
MIN_IOU = 0.5
THRESHOLDS = tuple(round(0.1 * i, 1) for i in range(10))

Bounds = tuple[float, float]


# --- truth ---------------------------------------------------------------------

@dataclass(frozen=True)
class TruthRegion:
    id: int
    start: float
    end: float
    song_id: int | None = None
    song: str | None = None
    source: str = "manual"
    confirmed: bool = False
    rejected: bool = False

    @property
    def bounds(self) -> Bounds:
        return (self.start, self.end)


@dataclass(frozen=True)
class TruthSession:
    id: int
    folder: str
    golden: bool
    tracks: tuple[Track, ...]
    markers: tuple[float, ...]
    regions: tuple[TruthRegion, ...]

    @property
    def songs(self) -> list[TruthRegion]:
        """The golden regions: every one that isn't rejected."""
        return [r for r in self.regions if not r.rejected]

    @property
    def rejected(self) -> list[TruthRegion]:
        return [r for r in self.regions if r.rejected]


@dataclass(frozen=True)
class Truth:
    sessions: tuple[TruthSession, ...]
    exported_at: str | None = None
    source: str = "memory"

    @property
    def golden(self) -> list[TruthSession]:
        return [s for s in self.sessions if s.golden]


def truth_to_json(truth: Truth) -> dict[str, Any]:
    return {
        "version": TRUTH_VERSION,
        "exportedAt": truth.exported_at,
        "sessions": [{
            "id": s.id, "folder": s.folder, "golden": s.golden,
            "tracks": [{"id": t.id, "file": t.file, "name": t.name} for t in s.tracks],
            "markers": list(s.markers),
            "regions": [{
                "id": r.id, "start": r.start, "end": r.end, "songId": r.song_id, "song": r.song,
                "source": r.source, "confirmed": r.confirmed, "rejected": r.rejected,
            } for r in s.regions],
        } for s in truth.sessions],
    }


def truth_from_json(data: dict[str, Any], source: str = "file") -> Truth:
    if data.get("version") != TRUTH_VERSION:
        raise ValueError(f"truth file version {data.get('version')!r}, this harness reads {TRUTH_VERSION}")
    return Truth(
        sessions=tuple(TruthSession(
            id=s["id"], folder=s["folder"], golden=bool(s["golden"]),
            tracks=tuple(Track(t["id"], t["file"], t["name"]) for t in s["tracks"]),
            markers=tuple(float(m) for m in s["markers"]),
            regions=tuple(TruthRegion(
                id=r["id"], start=float(r["start"]), end=float(r["end"]), song_id=r["songId"], song=r["song"],
                source=r["source"], confirmed=bool(r["confirmed"]), rejected=bool(r["rejected"]),
            ) for r in s["regions"]),
        ) for s in data["sessions"]),
        exported_at=data.get("exportedAt"),
        source=source,
    )


def write_truth(truth: Truth, path: Path) -> None:
    path.write_text(json.dumps(truth_to_json(truth), indent=1, ensure_ascii=False) + "\n", encoding="utf-8")


def read_truth(path: Path) -> Truth:
    return truth_from_json(json.loads(path.read_text(encoding="utf-8")), source=str(path))


# --- truth from the database (read only) -----------------------------------------

def read_only_connection(url: str) -> Any:
    """A connection that cannot write: every transaction on it is opened
    `READ ONLY` (and REPEATABLE READ, so one export is one snapshot), which
    makes Postgres refuse any insert, update, delete or DDL."""
    import psycopg

    conn = psycopg.connect(url, application_name="livetrak-evaluate")
    conn.read_only = True
    conn.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
    return conn


def load_truth_db(conn: Any, folders: Sequence[str] | None = None, include_labelled: bool = False) -> Truth:
    """Golden sessions (those in `folders`, if given), and with
    `include_labelled` every other session that has a region tagged with a
    song: not evaluated, only there for an identifier to learn from.

    Only SELECTs. Tracks and markers are read as the job reads them, so the pipeline
    sees them in the same order.
    """
    where = "golden_at is not null"
    args: list[Any] = []
    if folders:
        where += " and folder = any(%s)"
        args.append(list(folders))
    if include_labelled:
        where = (f"({where}) or exists (select 1 from regions r where r.session_id = sessions.id"
                 " and r.song_id is not null and r.rejected_at is null)")
    rows = conn.execute(
        f"select id, folder, golden_at is not null from sessions where {where} order by folder, id", args,
    ).fetchall()
    sessions = []
    for sid, folder, golden in rows:
        tracks = conn.execute(
            "select id, file, name from tracks where session_id = %s order by position nulls last, id", (sid,),
        ).fetchall()
        markers = conn.execute(
            "select position_seconds from markers where session_id = %s order by position_seconds", (sid,),
        ).fetchall()
        regions = conn.execute(
            "select r.id, r.start_seconds, r.end_seconds, r.song_id, s.title, r.source,"
            " r.confirmed_at is not null, r.rejected_at is not null"
            " from regions r left join songs s on s.id = r.song_id"
            " where r.session_id = %s order by r.start_seconds, r.id", (sid,),
        ).fetchall()
        sessions.append(TruthSession(
            id=sid, folder=folder, golden=bool(golden),
            tracks=tuple(Track(*t) for t in tracks),
            markers=tuple(float(m[0]) for m in markers),
            regions=tuple(TruthRegion(r[0], float(r[1]), float(r[2]), r[3], r[4], r[5], bool(r[6]), bool(r[7]))
                          for r in regions),
        ))
    return Truth(tuple(sessions), exported_at=datetime.now(UTC).isoformat(timespec="seconds"), source="database")


# --- the store the pipeline runs against -------------------------------------------

class RecordingStore:
    """`Store` over the truth, in memory. Reads answer from the truth's
    sessions, tracks and markers; writes are only written down here. It has no
    connection, so a run against it cannot reach a database.

    The session looks untouched to the pipeline: no existing regions, so
    every proposal is kept (the human's regions don't block the ones that
    overlap them, and a rejected region doesn't hide its proposal).
    """

    def __init__(self, sessions: Iterable[TruthSession]) -> None:
        self.sessions = {s.id: s for s in sessions}
        # session id -> the spans the job asked to store as auto regions
        self.proposed: dict[int, list[seg.Span]] = {}
        # every analysis row the job asked to upsert, without its blob
        self.analysis: list[dict[str, Any]] = []
        self.heartbeats = 0

    def get_session(self, session_id: int) -> Session | None:
        s = self.sessions.get(session_id)
        return Session(s.id, s.folder) if s else None

    def get_tracks(self, session_id: int) -> list[Track]:
        return list(self.sessions[session_id].tracks)

    def get_markers(self, session_id: int) -> list[float]:
        return sorted(self.sessions[session_id].markers)

    def upsert_analysis(self, *, session_id: int, track_id: int | None, region_id: int | None,
                        kind: str, version: int, data: dict[str, Any] | None,
                        blob: bytes | None = None) -> None:
        self.analysis.append({"session_id": session_id, "track_id": track_id, "region_id": region_id,
                              "kind": kind, "version": version, "data": data,
                              "blob_bytes": len(blob) if blob is not None else None})

    def replace_auto_regions(self, session_id: int, spans: Sequence[seg.Span]) -> list[Region]:
        self.proposed[session_id] = list(spans)
        # ids no real row has
        return [Region(-(i + 1), s.start, s.end) for i, s in enumerate(spans)]

    def heartbeat(self) -> None:
        self.heartbeats += 1

    def enqueue(self, type_: str, payload: dict[str, Any], *, dedupe_key: str, priority: int = 0,
                delay_seconds: float = 0.0) -> bool:
        return False  # nothing is queued from a harness run


# --- feature cache -------------------------------------------------------------------

def default_cache_dir() -> Path:
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "livetrak-worker" / "features"


@dataclass
class FeatureCache:
    """Per-track loudness envelopes, kept so a run with other `seg.Params`
    needs no decode: in memory for the life of the object (a parameter search
    calls `run` many times), and on disk under `directory` if given.

    An entry is good for the file it was computed from: same name, size and
    modification time, and the same feature version and frame length.
    Anything else is a miss, and the entry is computed again and replaced.
    """

    directory: Path | None = None
    hits: int = 0
    misses: int = 0
    _memory: dict[tuple[str, str], np.ndarray] = field(default_factory=dict)

    @staticmethod
    def key(path: Path) -> str:
        st = path.stat()
        return json.dumps({"file": path.name, "size": st.st_size, "mtime_ns": st.st_mtime_ns,
                           "version": FEATURE_VERSION, "frame_seconds": FRAME_SECONDS,
                           "sample_rate": PEAKS_SAMPLE_RATE}, sort_keys=True)

    def _entry(self, folder: str, path: Path) -> Path | None:
        return self.directory / folder / (path.name + ".npz") if self.directory else None

    def rms(self, folder: str, path: Path) -> np.ndarray:
        """The envelope of the track at `path` (a file of session `folder`)."""
        key = self.key(path)
        cached = self._memory.get((str(path), key))
        if cached is not None:
            self.hits += 1
            return cached
        entry = self._entry(folder, path)
        rms = self._load(entry, key) if entry else None
        if rms is None:
            self.misses += 1
            t0 = time.monotonic()
            rms = analyse_track(path).rms
            log.info("%s/%s: envelope computed in %.1f s", folder, path.name, time.monotonic() - t0)
            if entry:
                self._save(entry, key, rms)
        else:
            self.hits += 1
        self._memory[(str(path), key)] = rms
        return rms

    @staticmethod
    def _load(entry: Path, key: str) -> np.ndarray | None:
        try:
            with np.load(entry, allow_pickle=False) as z:
                if str(z["key"]) != key:
                    return None
                return np.asarray(z["rms"])
        except (OSError, ValueError, KeyError, EOFError):
            return None  # absent or damaged: compute it again

    @staticmethod
    def _save(entry: Path, key: str, rms: np.ndarray) -> None:
        entry.parent.mkdir(parents=True, exist_ok=True)
        tmp = entry.with_name(entry.name + f".{os.getpid()}.tmp")
        with open(tmp, "wb") as f:
            np.savez(f, key=np.array(key), rms=rms)
        os.replace(tmp, entry)


# --- song identifiers ------------------------------------------------------------------

@dataclass(frozen=True)
class Guess:
    song_id: int | None  # None: no answer
    confidence: float    # 0..1


@dataclass(frozen=True)
class BlindSession:
    """A session as an identifier may see it when tested on it: where its
    audio is, its tracks and markers. No regions, no songs."""

    id: int
    folder: str
    path: Path
    tracks: tuple[Track, ...]
    markers: tuple[float, ...]


class SongIdentifier(Protocol):
    def fit(self, training: Sequence[TruthSession], session_root: Path) -> None:
        """Learn from these sessions' tagged regions. Never includes the
        session the identifier will be asked about."""
        ...

    def identify(self, session: BlindSession, regions: Sequence[Bounds]) -> list[Guess]:
        """One guess per region, in order."""
        ...


IdentifierFactory = Callable[[], SongIdentifier]

# name -> factory. Empty until `identify.register()` is called (the command line
# does, when asked for an identifier); song metrics are "n/a" without one.
IDENTIFIERS: dict[str, IdentifierFactory] = {}


def register_identifier(name: str, factory: IdentifierFactory) -> None:
    IDENTIFIERS[name] = factory


# --- metrics: pure functions over bounds --------------------------------------------------

def overlap(a: Bounds, b: Bounds) -> float:
    return max(0.0, min(a[1], b[1]) - max(a[0], b[0]))


def iou(a: Bounds, b: Bounds) -> float:
    inter = overlap(a, b)
    union = (a[1] - a[0]) + (b[1] - b[0]) - inter
    return inter / union if inter > 0 and union > 0 else 0.0


def inside(a: Bounds, b: Bounds) -> float:
    """The share of `a` that lies inside `b`."""
    length = a[1] - a[0]
    return overlap(a, b) / length if length > 0 else 0.0


def boundary_hits(predicted: Sequence[float], golden: Sequence[float], tolerance: float) -> int:
    """The most one-to-one pairs of a predicted and a golden time no further
    apart than `tolerance`."""
    p, g = sorted(predicted), sorted(golden)
    i = j = hits = 0
    while i < len(p) and j < len(g):
        if abs(p[i] - g[j]) <= tolerance + 1e-9:
            hits += 1
            i += 1
            j += 1
        elif p[i] < g[j]:
            i += 1
        else:
            j += 1
    return hits


def match_regions(predicted: Sequence[Bounds], golden: Sequence[Bounds],
                  min_iou: float = MIN_IOU) -> list[tuple[int, int, float]]:
    """One-to-one (prediction index, golden index, IoU) pairs with IoU >=
    `min_iou`, best first."""
    candidates = sorted(
        ((iou(p, g), gi, pi) for pi, p in enumerate(predicted) for gi, g in enumerate(golden)),
        key=lambda c: (-c[0], c[1], c[2]))
    used_p: set[int] = set()
    used_g: set[int] = set()
    pairs = []
    for score, gi, pi in candidates:
        if score < min_iou - 1e-9:
            break
        if pi in used_p or gi in used_g:
            continue
        used_p.add(pi)
        used_g.add(gi)
        pairs.append((pi, gi, score))
    return pairs


@dataclass(frozen=True)
class Classification:
    pairs: list[tuple[int, int, float]]  # (prediction, golden, IoU)
    golden: list[str]                    # per golden region: matched | split | glued | missed
    predicted: list[str]                 # per prediction: matched | glued | fragment | invented_rejected | misbounded | invented


GOLDEN_KINDS = ("matched", "split", "glued", "missed")
PREDICTED_KINDS = ("matched", "glued", "fragment", "invented_rejected", "misbounded", "invented")


def classify(predicted: Sequence[Bounds], golden: Sequence[Bounds], rejected: Sequence[Bounds] = ()) -> Classification:
    """Every region's kind; the module docstring has the definitions."""
    half = 0.5 - 1e-9
    pairs = match_regions(predicted, golden)
    matched_p = {pi for pi, _, _ in pairs}
    matched_g = {gi for _, gi, _ in pairs}
    # per prediction, the golden regions it holds at least half of
    holds = [[gi for gi, g in enumerate(golden) if inside(g, p) >= half] for p in predicted]

    golden_kinds = []
    for gi, g in enumerate(golden):
        if gi in matched_g:
            kind = "matched"
        elif sum(1 for p in predicted if inside(p, g) >= half) >= 2:
            kind = "split"
        elif any(gi in h and len(h) >= 2 for h in holds):
            kind = "glued"
        else:
            kind = "missed"
        golden_kinds.append(kind)

    predicted_kinds = []
    for pi, p in enumerate(predicted):
        if pi in matched_p:
            kind = "matched"
        elif len(holds[pi]) >= 2:
            kind = "glued"
        elif any(inside(p, g) >= half for g in golden):
            kind = "fragment"
        elif any(iou(p, r) >= MIN_IOU - 1e-9 for r in rejected):
            kind = "invented_rejected"
        elif any(overlap(p, g) > 0 for g in golden):
            kind = "misbounded"
        else:
            kind = "invented"
        predicted_kinds.append(kind)
    return Classification(pairs, golden_kinds, predicted_kinds)


def score_guesses(truth: Sequence[int], guesses: Sequence[Guess], known: set[int]) -> dict[str, Any]:
    """Counts for one list of regions: `truth` their songs, `guesses` the
    identifier's answers, `known` the songs it could have learnt."""
    if len(truth) != len(guesses):
        raise ValueError(f"identifier answered {len(guesses)} regions, asked about {len(truth)}")
    right = [g.song_id is not None and g.song_id == t for t, g in zip(truth, guesses)]
    return {
        "n": len(truth),
        "correct": sum(right),
        "seen": sum(1 for t in truth if t in known),
        "correct_seen": sum(1 for t, ok in zip(truth, right) if ok and t in known),
        "thresholds": {
            f"{t:.1f}": {
                "answered": sum(1 for g in guesses if g.song_id is not None and g.confidence >= t - 1e-9),
                "correct": sum(1 for g, ok in zip(guesses, right) if ok and g.confidence >= t - 1e-9),
            } for t in THRESHOLDS
        },
    }


def count_regions(predicted: Sequence[Bounds], golden: Sequence[Bounds], rejected: Sequence[Bounds] = (),
                  found: Classification | None = None) -> dict[str, Any]:
    """One session's counts (sums only, so sessions can be added up)."""
    found = found or classify(predicted, golden, rejected)
    boundaries = {}
    for tol in TOLERANCES:
        boundaries[f"{tol:g}"] = {
            side: {"hits": boundary_hits([p[k] for p in predicted], [g[k] for g in golden], tol),
                   "predicted": len(predicted), "golden": len(golden)}
            for k, side in enumerate(("start", "end"))
        }
    return {
        "boundaries": boundaries,
        "regions": {
            "golden": len(golden), "predicted": len(predicted), "rejected": len(rejected),
            "golden_kinds": {k: found.golden.count(k) for k in GOLDEN_KINDS},
            "predicted_kinds": {k: found.predicted.count(k) for k in PREDICTED_KINDS},
            "iou_sum": sum(score for _, _, score in found.pairs),
            "start_error_sum": sum(abs(predicted[pi][0] - golden[gi][0]) for pi, gi, _ in found.pairs),
            "end_error_sum": sum(abs(predicted[pi][1] - golden[gi][1]) for pi, gi, _ in found.pairs),
        },
    }


def add_counts(a: Any, b: Any) -> Any:
    """Counts of two sessions added up, key by key."""
    if a is None or b is None:
        return a if b is None else b
    if isinstance(a, dict):
        return {k: add_counts(a.get(k), b.get(k)) for k in dict.fromkeys([*a, *b])}
    return a + b


def ratio(n: float, d: float) -> float | None:
    return n / d if d else None


def prf(hits: int, predicted: int, golden: int) -> dict[str, Any]:
    p, r = ratio(hits, predicted), ratio(hits, golden)
    f = None if p is None or r is None else (2 * p * r / (p + r) if p + r else 0.0)
    return {"hits": hits, "predicted": predicted, "golden": golden, "precision": p, "recall": r, "f": f}


def derive(counts: dict[str, Any]) -> dict[str, Any]:
    """Counts -> the reported metrics (the counts stay in, so nothing is lost)."""
    boundaries = {}
    for tol, sides in counts["boundaries"].items():
        both = add_counts(sides["start"], sides["end"])
        boundaries[tol] = {side: prf(c["hits"], c["predicted"], c["golden"])
                           for side, c in (("start", sides["start"]), ("end", sides["end"]), ("both", both))}
    r = counts["regions"]
    gk, pk = r["golden_kinds"], r["predicted_kinds"]
    matched = gk["matched"]
    regions = {
        "golden": r["golden"], "predicted": r["predicted"], "rejected": r["rejected"],
        "matched": matched,
        "precision": ratio(matched, r["predicted"]), "recall": ratio(matched, r["golden"]),
        "f": prf(matched, r["predicted"], r["golden"])["f"],
        "split": gk["split"], "glued": gk["glued"], "missed": gk["missed"],
        "predicted_glued": pk["glued"], "predicted_fragment": pk["fragment"],
        "predicted_misbounded": pk["misbounded"],
        "invented": pk["invented"], "invented_rejected": pk["invented_rejected"],
        "mean_iou": ratio(r["iou_sum"], matched),
        "mean_start_error": ratio(r["start_error_sum"], matched),
        "mean_end_error": ratio(r["end_error_sum"], matched),
    }
    song_id = None
    if counts.get("song_id") is not None:
        song_id = {}
        for name, c in counts["song_id"].items():
            song_id[name] = {
                "n": c["n"], "correct": c["correct"], "top1": ratio(c["correct"], c["n"]),
                "seen": c["seen"], "top1_seen": ratio(c["correct_seen"], c["seen"]),
                "thresholds": {t: {"answered": v["answered"], "correct": v["correct"],
                                   "coverage": ratio(v["answered"], c["n"]),
                                   "accuracy": ratio(v["correct"], v["answered"])}
                               for t, v in c["thresholds"].items()},
            }
    return {"boundaries": boundaries, "regions": regions, "song_id": song_id}


# --- running ---------------------------------------------------------------------------------

@dataclass
class SessionResult:
    id: int
    folder: str
    golden: list[dict[str, Any]]     # id, start, end, songId, song, source, kind, matched (prediction index)
    predicted: list[dict[str, Any]]  # start, end, confidence, kind, matched (golden region id), iou
    rejected: list[dict[str, Any]]   # id, start, end
    missing: list[str]               # track files not found
    counts: dict[str, Any]
    metrics: dict[str, Any]


@dataclass
class Results:
    params: seg.Params
    sessions: list[SessionResult]
    counts: dict[str, Any] | None
    total: dict[str, Any] | None  # None with no sessions
    mode: str = "segmentation"
    identifier: str | None = None
    truth: dict[str, Any] = field(default_factory=dict)
    cache: dict[str, int] = field(default_factory=dict)
    seconds: float = 0.0
    created_at: str = ""
    git: dict[str, Any] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        return {
            "version": RESULTS_VERSION,
            "createdAt": self.created_at,
            "git": self.git,
            "pipeline": pipeline_versions(),
            "mode": self.mode,
            "params": dataclasses.asdict(self.params),
            "truth": self.truth,
            "identifier": self.identifier,
            "cache": self.cache,
            "seconds": round(self.seconds, 3),
            "total": self.total,
            "sessions": [{
                "id": s.id, "folder": s.folder, "missing": s.missing, "metrics": s.metrics,
                "golden": s.golden, "predicted": s.predicted, "rejected": s.rejected,
            } for s in self.sessions],
        }

    def write(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_json(), indent=1, ensure_ascii=False) + "\n", encoding="utf-8")


def pipeline_versions() -> dict[str, Any]:
    return {"run": jobs.RUN_VERSION, "peaks": jobs.PEAKS_VERSION, "beats": jobs.BEATS_VERSION,
            "features": FEATURE_VERSION, "frameSeconds": FRAME_SECONDS}


@functools.cache
def git_state() -> dict[str, Any]:
    """The commit of the code that ran, and whether the tree had changes."""
    here = Path(__file__).resolve().parent

    def git(*args: str) -> str | None:
        try:
            out = subprocess.run(["git", *args], cwd=here, capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            return None
        return out.stdout.strip() if out.returncode == 0 else None

    commit = git("rev-parse", "HEAD")
    status = git("status", "--porcelain") if commit else None
    return {"commit": commit, "dirty": bool(status) if status is not None else None}


def propose(session: TruthSession, params: seg.Params, session_root: Path, store: RecordingStore,
            cache: FeatureCache, full: bool) -> tuple[list[seg.Span], list[str]]:
    """What the pipeline proposes for the session, and the track files it
    could not find. Everything it would have stored lands in `store`."""
    if full:
        # the job itself, start to end: decodes every track, beat map included
        jobs.analyze_session(jobs.Context(store=store, session_root=session_root, segment_params=params), session.id)
        run_row = next(a for a in reversed(store.analysis)
                       if a["kind"] == "analysis-run" and a["session_id"] == session.id)
        return store.proposed[session.id], list((run_row["data"] or {}).get("missing", []))
    # The job's step 2 over cached envelopes: same tracks, same order, same code.
    folder = session_root / session.folder
    tracks = store.get_tracks(session.id)
    present = [t for t in tracks if (folder / t.file).is_file()]
    missing = [t.file for t in tracks if t not in present]
    if not present:
        raise FileNotFoundError(f"no track files of session {session.folder} under {folder}")
    rms = {t.id: cache.rms(session.folder, folder / t.file) for t in present}
    found = jobs.segment_tracks(present, rms, store.get_markers(session.id), params)
    store.replace_auto_regions(session.id, found.spans)
    return store.proposed[session.id], missing


def run(sessions: Sequence[TruthSession], params: seg.Params = seg.Params(), *,
        session_root: Path | str | None = None, cache: FeatureCache | None = None,
        training: Sequence[TruthSession] | None = None, identifier: str | IdentifierFactory | None = None,
        full: bool = False, store: RecordingStore | None = None) -> Results:
    """Run the pipeline on `sessions` and score it against their regions.

    For a parameter search, call it again and again with the same `cache`
    (one `FeatureCache`): only the first call decodes audio.

    `session_root` defaults to $SESSION_ROOT. `training` is what an identifier
    may learn from (default: `sessions`); the tested session is always left
    out. `full` runs the whole job (peaks and beat map too, no cache) rather
    than the segmentation step over cached envelopes; the regions are the same.
    """
    started = time.monotonic()
    root = Path(session_root if session_root is not None else os.environ["SESSION_ROOT"]).expanduser()
    cache = cache if cache is not None else FeatureCache()
    hits, misses = cache.hits, cache.misses
    store = store if store is not None else RecordingStore(sessions)
    pool = list(training) if training is not None else list(sessions)
    factory = IDENTIFIERS[identifier] if isinstance(identifier, str) else identifier
    name = identifier if isinstance(identifier, str) else (getattr(factory, "__name__", "custom") if factory else None)

    out: list[SessionResult] = []
    total: dict[str, Any] | None = None
    for session in sessions:
        spans, missing = propose(session, params, root, store, cache, full)
        golden, rejected = session.songs, session.rejected
        predicted = [(s.start, s.end) for s in spans]
        found = classify(predicted, [g.bounds for g in golden], [r.bounds for r in rejected])
        counts = count_regions(predicted, [g.bounds for g in golden], [r.bounds for r in rejected], found)
        counts["song_id"] = None
        if factory is not None:
            counts["song_id"] = identify(factory, session, pool, root, predicted, golden, found)
        by_p = {pi: (gi, score) for pi, gi, score in found.pairs}
        by_g = {gi: pi for pi, gi, _ in found.pairs}
        out.append(SessionResult(
            id=session.id, folder=session.folder, missing=missing, counts=counts, metrics=derive(counts),
            golden=[{"id": g.id, "start": g.start, "end": g.end, "songId": g.song_id, "song": g.song,
                     "source": g.source, "kind": found.golden[gi], "matched": by_g.get(gi)}
                    for gi, g in enumerate(golden)],
            predicted=[{"start": s.start, "end": s.end, "confidence": s.confidence, "kind": found.predicted[pi],
                        "matched": golden[by_p[pi][0]].id if pi in by_p else None,
                        "iou": by_p[pi][1] if pi in by_p else None} for pi, s in enumerate(spans)],
            rejected=[{"id": r.id, "start": r.start, "end": r.end} for r in rejected],
        ))
        total = add_counts(total, counts)
    return Results(
        params=params, sessions=out, counts=total, total=derive(total) if total is not None else None,
        mode="full" if full else "segmentation", identifier=name,
        cache={"hits": cache.hits - hits, "misses": cache.misses - misses},
        seconds=time.monotonic() - started,
        created_at=datetime.now(UTC).isoformat(timespec="seconds"), git=git_state(),
    )


def identify(factory: IdentifierFactory, session: TruthSession, pool: Sequence[TruthSession], root: Path,
             predicted: Sequence[Bounds], golden: Sequence[TruthRegion], found: Classification) -> dict[str, Any]:
    """Leave one session out: a new identifier, fitted on the others, asked
    about this one without its tags."""
    training = [s for s in pool if s.id != session.id and s.folder != session.folder]
    known = {r.song_id for s in training for r in s.songs if r.song_id is not None}
    identifier = factory()
    identifier.fit(training, root)
    blind = BlindSession(session.id, session.folder, root / session.folder, session.tracks, session.markers)

    pairs = [(pi, gi) for pi, gi, _ in sorted(found.pairs) if golden[gi].song_id is not None]
    labelled = [g for g in golden if g.song_id is not None]
    asked = {
        "matched": ([predicted[pi] for pi, _ in pairs], [golden[gi].song_id for _, gi in pairs]),
        "golden_bounds": ([g.bounds for g in labelled], [g.song_id for g in labelled]),
    }
    out = {}
    for name, (regions, songs) in asked.items():
        guesses = identifier.identify(blind, regions) if regions else []
        out[name] = score_guesses([s for s in songs if s is not None], guesses, known)
    return out


# --- reports -----------------------------------------------------------------------------------

def fmt(x: Any, digits: int = 2) -> str:
    if x is None:
        return "n/a"
    if isinstance(x, float):
        return f"{x:.{digits}f}"
    return str(x)


def table(rows: Sequence[Sequence[str]]) -> str:
    widths = [max(len(r[i]) for r in rows) for i in range(len(rows[0]))]
    lines = ["  ".join(c.ljust(w) if i == 0 else c.rjust(w) for i, (c, w) in enumerate(zip(r, widths))).rstrip()
             for r in rows]
    return "\n".join([lines[0], "  ".join("-" * w for w in widths), *lines[1:]])


def report(results: Results) -> str:
    """The stdout table: a row per session and the total."""
    if not results.sessions or results.total is None:
        return "no sessions evaluated"
    head = ["session", "gold", "pred", "match", "split", "glued", "missed", "invent", "inv.rej", "frag", "misb",
            "F", "IoU", "st F@5", "end F@5", "st F@10", "end F@10"]

    def row(name: str, m: dict[str, Any]) -> list[str]:
        r, b = m["regions"], m["boundaries"]
        return [name, *(fmt(r[k]) for k in ("golden", "predicted", "matched", "split", "glued", "missed",
                                           "invented", "invented_rejected", "predicted_fragment",
                                           "predicted_misbounded", "f", "mean_iou")),
                fmt(b["5"]["start"]["f"]), fmt(b["5"]["end"]["f"]),
                fmt(b["10"]["start"]["f"]), fmt(b["10"]["end"]["f"])]

    lines = [table([head, *(row(s.folder, s.metrics) for s in results.sessions), row("TOTAL", results.total)]), ""]
    t = results.total
    for tol in ("5", "10"):
        both = t["boundaries"][tol]["both"]
        lines.append(f"boundaries within {tol} s (starts and ends): precision {fmt(both['precision'])}"
                     f"  recall {fmt(both['recall'])}  F {fmt(both['f'])}")
    r = t["regions"]
    lines.append(f"regions (IoU >= {MIN_IOU}): precision {fmt(r['precision'])}  recall {fmt(r['recall'])}"
                 f"  F {fmt(r['f'])}; matched pairs off by {fmt(r['mean_start_error'], 1)} s at the start,"
                 f" {fmt(r['mean_end_error'], 1)} s at the end")
    if t["song_id"] is None:
        lines.append("song identification: n/a (no identifier registered)")
    else:
        for name, s in t["song_id"].items():
            lines.append(f"song identification, {name} ({results.identifier}): top-1 {fmt(s['top1'])} of {s['n']}"
                         f" ({fmt(s['top1_seen'])} of the {s['seen']} whose song was in training)")
            lines.append(table([["confidence >=", *s["thresholds"]],
                                ["coverage", *(fmt(v["coverage"]) for v in s["thresholds"].values())],
                                ["accuracy", *(fmt(v["accuracy"]) for v in s["thresholds"].values())]]))
    missing = [f"{s.folder}: {', '.join(s.missing)}" for s in results.sessions if s.missing]
    if missing:
        lines.append("track files not found (left out, as the job would): " + "; ".join(missing))
    return "\n".join(lines)


def flatten(value: Any, prefix: str = "") -> dict[str, float | None]:
    """Nested metrics -> {"regions.f": 0.8, ...}; numbers and nulls only."""
    if isinstance(value, dict):
        out: dict[str, float | None] = {}
        for k, v in value.items():
            out.update(flatten(v, f"{prefix}.{k}" if prefix else str(k)))
        return out
    if value is None or (isinstance(value, (int, float)) and not isinstance(value, bool)):
        return {prefix: value}
    return {}


def by_source(results: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """A results file's golden regions per `regions.source`: how many, of each
    kind, and the matched ones' mean start and end error.

    An `auto` region is a proposal a person kept, usually with the bounds the
    pipeline gave it at the time, so it agrees with the pipeline by
    construction; a `manual` one was drawn or cut by hand. A change that only
    moves `auto` regions' numbers may be the truth's bias, not the pipeline's
    merit. Empty for results written before the source was recorded.
    """
    out: dict[str, dict[str, Any]] = {}
    for s in results.get("sessions", []):
        for g in s.get("golden", []):
            if g.get("source") is None:
                continue
            c = out.setdefault(g["source"], {"golden": 0, **{k: 0 for k in GOLDEN_KINDS}, "start": 0.0, "end": 0.0})
            c["golden"] += 1
            c[g["kind"]] += 1
            if g["matched"] is not None:
                p = s["predicted"][g["matched"]]
                c["start"] += abs(p["start"] - g["start"])
                c["end"] += abs(p["end"] - g["end"])
    return {source: {"golden": c["golden"], **{k: c[k] for k in GOLDEN_KINDS},
                     "mean_start_error": ratio(c["start"], c["matched"]),
                     "mean_end_error": ratio(c["end"], c["matched"])}
            for source, c in sorted(out.items())}


def compare(a: dict[str, Any], b: dict[str, Any], a_name: str = "a", b_name: str = "b") -> str:
    """Two results files side by side: what changed between the runs, then
    every total metric before, after and the difference, the golden regions
    by source, and a line per session."""
    lines = [f"a: {a_name}  ({a.get('createdAt')}, commit {str((a.get('git') or {}).get('commit'))[:10]})",
             f"b: {b_name}  ({b.get('createdAt')}, commit {str((b.get('git') or {}).get('commit'))[:10]})"]
    for label in ("params", "pipeline"):
        pa, pb = a.get(label) or {}, b.get(label) or {}
        changed = [f"{k}: {pa.get(k)} -> {pb.get(k)}" for k in dict.fromkeys([*pa, *pb]) if pa.get(k) != pb.get(k)]
        lines.append(f"{label}: " + ("; ".join(changed) if changed else "the same"))
    fa = {s["folder"] for s in a.get("sessions", [])}
    fb = {s["folder"] for s in b.get("sessions", [])}
    if fa != fb:
        lines.append(f"sessions differ, so the totals are not like for like: only in a: {sorted(fa - fb) or 'none'};"
                     f" only in b: {sorted(fb - fa) or 'none'}")
    lines.append("")

    def delta(x: float | None, y: float | None) -> str:
        if x is None or y is None:
            return "" if x == y else "n/a"
        d = y - x
        if d == 0:
            return ""
        return f"{d:+d}" if isinstance(d, int) else f"{d:+.3f}"

    def number(x: float | None) -> str:
        return fmt(x, 3)

    ta, tb = flatten(a.get("total") or {}), flatten(b.get("total") or {})
    rows = [["total", "a", "b", "delta"]]
    for key in dict.fromkeys([*ta, *tb]):
        rows.append([key, number(ta.get(key)), number(tb.get(key)), delta(ta.get(key), tb.get(key))])
    lines.append(table(rows))

    sa, sb = flatten(by_source(a)), flatten(by_source(b))
    if sa and sb:
        rows = [["golden by source", "a", "b", "delta"]]
        for key in dict.fromkeys([*sa, *sb]):
            rows.append([key, number(sa.get(key)), number(sb.get(key)), delta(sa.get(key), sb.get(key))])
        lines += ["", table(rows)]

    by_folder = {s["folder"]: s for s in b.get("sessions", [])}
    rows = [["session", "F a", "F b", "delta", "bound. F@5 a", "bound. F@5 b", "delta"]]
    for s in a.get("sessions", []):
        other = by_folder.get(s["folder"])
        if other is None:
            continue
        ma, mb = s["metrics"], other["metrics"]
        ra, rb = ma["regions"]["f"], mb["regions"]["f"]
        ba, bb = ma["boundaries"]["5"]["both"]["f"], mb["boundaries"]["5"]["both"]["f"]
        rows.append([s["folder"], number(ra), number(rb), delta(ra, rb), number(ba), number(bb), delta(ba, bb)])
    if len(rows) > 1:
        lines += ["", table(rows)]
    return "\n".join(lines)


# --- command line ---------------------------------------------------------------------------------

def parse_params(pairs: Sequence[str]) -> seg.Params:
    """`key=value` overrides of seg.Params, typed like the field's default."""
    defaults = seg.Params()
    changes: dict[str, Any] = {}
    for pair in pairs:
        key, sep, value = pair.partition("=")
        if not sep or not hasattr(defaults, key):
            names = ", ".join(f.name for f in dataclasses.fields(seg.Params))
            raise SystemExit(f"--param {pair!r}: expected key=value with key one of: {names}")
        kind = type(getattr(defaults, key))
        try:
            changes[key] = kind(float(value)) if kind is int else kind(value)
        except ValueError:
            raise SystemExit(f"--param {pair!r}: {value!r} is not {kind.__name__}") from None
    return dataclasses.replace(defaults, **changes)


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="python -m livetrak_worker.evaluate",
        description="Run the segmentation on golden sessions and score it against the human tags."
                    " Never writes to the database.")
    ap.add_argument("--sessions", nargs="+", metavar="FOLDER",
                    help="only these golden sessions (sessions.folder); default: all of them")
    ap.add_argument("--truth", type=Path, metavar="FILE",
                    help="truth file written by --export; without it the truth is read from DATABASE_URL")
    ap.add_argument("--export", type=Path, metavar="FILE",
                    help="write the truth from DATABASE_URL to FILE and stop")
    ap.add_argument("--include-labelled", action="store_true",
                    help="with --export or a database run: also load sessions that are not golden but have"
                         " song-tagged regions, for an identifier to learn from (never evaluated)")
    ap.add_argument("--session-root", type=Path, help="where the session folders are; default: $SESSION_ROOT")
    ap.add_argument("--cache-dir", type=Path, help=f"feature cache; default: {default_cache_dir()}")
    ap.add_argument("--no-cache", action="store_true", help="neither read nor write the feature cache")
    ap.add_argument("--param", action="append", default=[], metavar="KEY=VALUE",
                    help="override a segmentation parameter (segment.Params); repeatable")
    ap.add_argument("--full", action="store_true",
                    help="run the whole job (peaks, beat map) in memory instead of the segmentation step over"
                         " cached envelopes: slow, same regions")
    ap.add_argument("--identifier", metavar="NAME",
                    help="score this song identifier (identify.METHODS: chroma-knn, clap-knn, ...)")
    ap.add_argument("--out", type=Path, metavar="FILE", help="results JSON; default: a timestamped file in --results-dir")
    ap.add_argument("--results-dir", type=Path, default=Path("eval-results"))
    ap.add_argument("--compare", nargs=2, type=Path, metavar=("A", "B"),
                    help="print what changed between two results files and stop")
    ap.add_argument("-v", "--verbose", action="store_true")
    return ap


def truth_from_database(folders: Sequence[str] | None, include_labelled: bool) -> Truth:
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise SystemExit("no --truth file given and DATABASE_URL is not set")
    conn = read_only_connection(url)
    try:
        return load_truth_db(conn, folders, include_labelled)
    finally:
        conn.rollback()
        conn.close()


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(level=logging.INFO if args.verbose else logging.WARNING,
                        format="%(asctime)s %(levelname)s %(message)s")

    if args.compare:
        a, b = (json.loads(p.read_text(encoding="utf-8")) for p in args.compare)
        print(compare(a, b, str(args.compare[0]), str(args.compare[1])))
        return 0

    if args.export:
        truth = truth_from_database(args.sessions, args.include_labelled)
        write_truth(truth, args.export)
        golden = truth.golden
        print(f"{args.export}: {len(golden)} golden session(s), {sum(len(s.songs) for s in golden)} regions,"
              f" {sum(len(s.rejected) for s in golden)} rejected;"
              f" {len(truth.sessions) - len(golden)} other labelled session(s)")
        for s in golden:
            print(f"  {s.folder}")
        return 0

    if args.identifier:
        # the window identifiers of Phase 4; their windows are cached next to the envelopes
        from . import identify as window_identifiers

        window_identifiers.register(None if args.no_cache else (args.cache_dir or default_cache_dir()))
        # the same through the identify-session job and its stored fingerprints
        from . import identify_job

        identify_job.register()
    if args.identifier and args.identifier not in IDENTIFIERS:
        raise SystemExit(f"--identifier {args.identifier!r}: none registered by that name"
                         f" (registered: {', '.join(IDENTIFIERS) or 'none yet'})")
    if args.truth:
        truth = read_truth(args.truth)
    else:
        # all golden sessions are loaded even with --sessions: the others train an identifier
        truth = truth_from_database(None, args.include_labelled or bool(args.identifier))
    sessions = truth.golden
    if args.sessions:
        unknown = sorted(set(args.sessions) - {s.folder for s in sessions})
        if unknown:
            raise SystemExit(f"not golden sessions in the truth: {', '.join(unknown)}")
        sessions = [s for s in sessions if s.folder in args.sessions]
    if not sessions:
        print("no golden sessions in the truth: mark some in the player first (sessions.golden_at)", file=sys.stderr)
        return 2
    root = args.session_root or (Path(os.environ["SESSION_ROOT"]) if os.environ.get("SESSION_ROOT") else None)
    if root is None:
        raise SystemExit("give --session-root or set SESSION_ROOT")
    root = root.expanduser()
    absent = [s.folder for s in sessions if not (root / s.folder).is_dir()]
    if absent:
        raise SystemExit(f"session folders not under {root}: {', '.join(absent)}")

    cache = FeatureCache(None if args.no_cache else (args.cache_dir or default_cache_dir()))
    results = run(sessions, parse_params(args.param), session_root=root, cache=cache, training=truth.sessions,
                  identifier=args.identifier, full=args.full)
    results.truth = {"source": truth.source, "exportedAt": truth.exported_at}
    out = args.out or args.results_dir / (datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ") + ".json")
    results.write(out)
    print(report(results))
    print(f"\n{len(sessions)} session(s) in {results.seconds:.1f} s"
          f" (feature cache: {results.cache['hits']} hit, {results.cache['misses']} computed); results: {out}")
    return 0


if __name__ == "__main__":
    # Run the module as imported by name, not this `__main__` copy of it: the
    # identifiers register themselves in `livetrak_worker.evaluate.IDENTIFIERS`.
    from livetrak_worker.evaluate import main as _main

    sys.exit(_main())
