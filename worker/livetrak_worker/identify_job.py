"""Job handlers: `identify-session` and `group-unnamed`.

identify-session {"sessionId": N}
 1. The session's fingerprints: one chroma vector per 10 s window every 5 s
    of the pitched mix, over the whole session, stored packed in
    `session_fingerprints`. Computed from the audio once; a later run reuses
    the row while the fingerprint's version, the window parameters and the
    mixed files are the same.
 2. A suggestion for each of the session's *open* regions (not rejected, no
    song that a person confirmed), stored in `region_suggestions`: the best
    song by `identify.identify_region` against the takes people tagged, the
    confidence as measured, the runners-up, and what else is known about the
    region (`evidence`).
 3. Queues `group-unnamed`.

group-unnamed {}
    Every open region whose suggestion is not a known song, in all sessions,
    clustered by `grouping.set_similarity`; groups of two or more get a
    number in `region_suggestions.group_id`.

Neither job writes to `regions`: what a region is stays a person's call.

Who votes. The takes (`Store.get_takes`: confirmed, tagged with a song, not
rejected) of every session whose fingerprints are stored and current, this
session's own included. An open region is by definition not a take, so it
never votes for itself; and a take of the same session that overlaps the
region in time is left out for that region, since the two would share
windows.

A known song is a suggestion and no more. The confidence says the region is
harmonically close to takes of that song. It does not say the region is a
take: the band talking a part through with the guitars in hand, or one
guitar trying the riff before a break, scores like the song. `evidence` is
there to tell those apart later without the audio:

 - `voteShare`: the share of the windows' votes the guessed song got.
 - `windowShare`: the share of the region's windows whose own best song is
   the guessed one.
 - `drumsShare`: the share of the region inside the beat map's stretches,
   i.e. where the drums play (`segment.playing_stretches`); null if the
   session has no beat map, or it was not tracked on drum tracks.
 - `tracks`: for each file of the fingerprint's mix, `levelDb` (the median,
   over the region's windows, of the track's own RMS), `loudDb` (the 90th
   percentile of the same over the session's windows that aren't silent) and
   `active` (`levelDb` within `ACTIVE_WITHIN_DB` of `loudDb`).
 - `pitchedActive` of `pitchedTotal`: how many of those tracks are active.

Running order. Each job gives up its dedupe key before it reads anything
(`Store.start_job`), so a label that changes while it runs queues a new job
rather than being missed; and a suggestion carries the time its takes were
read (`training_as_of`), so of two runs the one that read later wins,
whichever finishes last.
"""

from __future__ import annotations

import dataclasses
import logging
import time
from collections import Counter
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np

from . import evaluate as ev
from . import grouping
from . import identify as idf
from .db import Fingerprints, Region, Session, Suggestion, SuggestionMeta, Take, Track, Unnamed
from .fingerprints import FINGERPRINTS
from .jobs import Context
from .windows import Fingerprint, SessionWindows, WindowParams, embed_paths, session_paths

log = logging.getLogger(__name__)

FINGERPRINT = "chroma"
WINDOWS = WindowParams()
IDENTIFIER = "chroma-knn"
METHOD = idf.METHODS[IDENTIFIER]
# Bump when a stored suggestion would come out differently: the rule, k, the
# confidence, who votes, what the evidence means.
IDENTIFIER_VERSION = 1
# Bump when the groups would: the similarity, the linkage.
GROUPING_VERSION = 1

# how many songs a suggestion keeps, the guess included
CANDIDATES = 3
# a track counts as active in a region when its level there is within this of its loud level
ACTIVE_WITHIN_DB = 12.0

# group-unnamed compares every unnamed region with every other, so it runs
# when nothing else is waiting (below the backfills, which are 0) and not
# before this long: the identify jobs of many sessions are followed by one grouping
GROUP_PRIORITY = -1
GROUP_DELAY_SECONDS = 30.0

Bounds = tuple[float, float]


# --- fingerprints, packed -------------------------------------------------------------------

def window_key(fingerprint: Fingerprint, params: WindowParams) -> dict[str, Any]:
    """`session_fingerprints.params`: everything but the fingerprint's own
    version that the windows depend on."""
    from .windows import WINDOWS_VERSION

    return {"windowSeconds": params.window_seconds, "hopSeconds": params.hop_seconds, "mix": params.mix,
            "silenceDb": params.silence_db, "sampleRate": fingerprint.sample_rate, "windowsVersion": WINDOWS_VERSION}


def file_source(paths: Sequence[Path]) -> list[dict[str, Any]]:
    """`session_fingerprints.source`. Name and size, not the modification
    time: session folders don't change after upload, and a volume restored
    from a backup must not look like new audio."""
    return [{"file": p.name, "size": p.stat().st_size} for p in paths]


def pack(session_id: int, w: SessionWindows, fingerprint: Fingerprint, source: list[dict[str, Any]]) -> Fingerprints:
    n = len(w.valid)
    levels = w.track_level_db if w.track_level_db is not None else np.full((len(source), n), -120.0)
    if levels.shape != (len(source), n):
        raise ValueError(f"track levels {levels.shape}: expected {(len(source), n)}")
    return Fingerprints(
        session_id=session_id, kind=fingerprint.name, version=fingerprint.version,
        params=window_key(fingerprint, w.params), source=source,
        dimensions=w.vectors.shape[1] if n else 0, window_count=n,
        vectors=np.ascontiguousarray(w.vectors, dtype="<f4").tobytes(),
        level_db=np.ascontiguousarray(w.level_db, dtype="<f4").tobytes(),
        valid=np.ascontiguousarray(w.valid, dtype=np.uint8).tobytes(),
        track_level_db=np.ascontiguousarray(levels, dtype="<f4").tobytes(),
        seconds=round(w.seconds, 1),
    )


def unpack(fp: Fingerprints) -> SessionWindows:
    n = fp.window_count
    params = WindowParams(window_seconds=fp.params["windowSeconds"], hop_seconds=fp.params["hopSeconds"],
                          mix=fp.params["mix"], silence_db=fp.params["silenceDb"])
    return SessionWindows(
        fingerprint=fp.kind, params=params,
        vectors=np.frombuffer(fp.vectors, dtype="<f4").reshape(n, fp.dimensions),
        level_db=np.frombuffer(fp.level_db, dtype="<f4"),
        valid=np.frombuffer(fp.valid, dtype=np.uint8).astype(bool),
        seconds=fp.seconds or 0.0,
        track_level_db=np.frombuffer(fp.track_level_db, dtype="<f4").reshape(len(fp.source), n),
    )


@dataclasses.dataclass(frozen=True)
class Stored:
    windows: SessionWindows
    files: list[str]


def stored_windows(ctx: Context, session_id: int, fingerprint: Fingerprint) -> Stored | None:
    """The session's stored windows, if current. No audio."""
    fp = ctx.store.get_fingerprints(session_id, fingerprint.name, fingerprint.version,
                                    window_key(fingerprint, WINDOWS))
    return Stored(unpack(fp), [f["file"] for f in fp.source]) if fp is not None else None


def session_windows(ctx: Context, session: Session, tracks: Sequence[Track],
                    fingerprint: Fingerprint) -> tuple[Stored | None, bool]:
    """Step 1: the stored windows if they are current and of the same files,
    else computed from the audio and stored. (None, False) for a session with
    no track file to fingerprint and nothing stored."""
    store = ctx.store
    paths = session_paths(ctx.session_root / session.folder, tracks, WINDOWS)
    source = file_source(paths)
    fp = store.get_fingerprints(session.id, fingerprint.name, fingerprint.version, window_key(fingerprint, WINDOWS))
    if fp is not None and (not paths or fp.source == source):
        return Stored(unpack(fp), [f["file"] for f in fp.source]), False
    if not paths:
        return None, False
    w = embed_paths(paths, fingerprint, WINDOWS, ctx.should_stop, ctx.checkpoint)
    fp = pack(session.id, w, fingerprint, source)
    store.put_fingerprints(fp)
    log.info("session %d: %d windows (%d fingerprinted) of %d file(s) with %s in %.1f s", session.id,
             len(w.valid), int(w.valid.sum()), len(paths), fingerprint.name, w.seconds)
    # what is used is what was stored
    return Stored(unpack(fp), [f["file"] for f in source]), True


# --- evidence ------------------------------------------------------------------------------

def covered(bounds: Bounds, stretches: Sequence[Bounds]) -> float:
    """The share of `bounds` that lies inside the stretches (which don't overlap)."""
    start, end = bounds
    inside = sum(max(0.0, min(end, b) - max(start, a)) for a, b in stretches)
    return min(1.0, inside / (end - start)) if end > start else 0.0


def loud_levels(w: SessionWindows) -> np.ndarray | None:
    """Each mixed track's loud level: the 90th percentile of its RMS over the
    session's windows that aren't silent. nan for a session that is all silent."""
    if w.track_level_db is None:
        return None
    if not w.valid.any():
        return np.full(len(w.track_level_db), np.nan)
    return np.percentile(w.track_level_db[:, w.valid], 90, axis=1)


def region_evidence(stored: Stored, loud: np.ndarray | None, names: dict[str, str], bounds: Bounds,
                    guess: idf.RegionGuess, stretches: Sequence[Bounds] | None) -> dict[str, Any]:
    w = stored.windows
    out: dict[str, Any] = {
        "voteShare": round(guess.scores[0], 4) if guess.scores else None,
        "windowShare": round(float(np.mean(guess.labels == guess.song_id)), 4) if guess.song_id is not None else None,
        "drumsShare": round(covered(bounds, stretches), 4) if stretches is not None else None,
    }
    at = w.spanning(*bounds)
    if w.track_level_db is not None and loud is not None and len(at):
        tracks = []
        for i, file in enumerate(stored.files):
            level = float(np.median(w.track_level_db[i, at]))
            known = bool(np.isfinite(loud[i]))
            tracks.append({
                "file": file, "name": names.get(file), "levelDb": round(level, 1),
                "loudDb": round(float(loud[i]), 1) if known else None,
                "active": known and level >= float(loud[i]) - ACTIVE_WITHIN_DB,
            })
        out["tracks"] = tracks
        out["pitchedActive"] = sum(t["active"] for t in tracks)
        out["pitchedTotal"] = len(tracks)
    return out


# --- identify-session ------------------------------------------------------------------------

def overlaps(a: Bounds, b: Bounds) -> bool:
    return a[0] < b[1] and b[0] < a[1]


def suggest(ctx: Context, session: Session, tracks: Sequence[Track], stored: Stored | None,
            fingerprint: Fingerprint) -> tuple[int, int]:
    """Step 2. Returns (suggestions stored, takes compared with)."""
    store = ctx.store
    as_of = store.now()
    takes = store.get_takes()
    regions = store.get_open_regions(session.id)
    meta = SuggestionMeta(IDENTIFIER, IDENTIFIER_VERSION, ctx.thresholds.known_min_confidence, ctx.thresholds.version)
    if stored is None or not regions:
        # nothing to say; still drops the suggestions of regions that are no longer open
        return store.replace_suggestions(session.id, [], meta, as_of), 0

    # the takes' windows, session by session; a session without current fingerprints has no say
    windows: dict[int, SessionWindows] = {session.id: stored.windows}
    training: list[tuple[Take, np.ndarray]] = []
    for take in takes:
        if take.session_id not in windows:
            ctx.checkpoint()
            other = stored_windows(ctx, take.session_id, fingerprint)
            windows[take.session_id] = other.windows if other is not None else None  # type: ignore[assignment]
        w = windows[take.session_id]
        if w is not None:
            training.append((take, w.vectors[w.inside(take.start, take.end)]))
    index = idf.build_index([(v, t.song_id) for t, v in training], METHOD.center)

    w = stored.windows
    loud = loud_levels(w)
    names = {t.file: t.name for t in tracks}
    stretches = store.get_drum_stretches(session.id)
    suggestions = []
    for r in regions:
        bounds = (r.start, r.end)
        # a take of this session over the same stretch of time has the region's own windows
        shared = {t.region_id for t, _ in training if t.session_id == session.id and overlaps(bounds, (t.start, t.end))}
        own = idf.build_index([(v, t.song_id) for t, v in training if t.region_id not in shared],
                              METHOD.center) if shared else index
        guess = idf.identify_region(own, w, bounds, METHOD)
        suggestions.append(Suggestion(
            region_id=r.id, song_id=guess.song_id,
            confidence=guess.confidence if guess.song_id is not None else None,
            candidates=[{"songId": s, "score": round(score, 4)}
                        for s, score in zip(guess.ranking[:CANDIDATES], guess.scores[:CANDIDATES])],
            window_count=len(guess.windows),
            evidence=region_evidence(stored, loud, names, bounds, guess, stretches),
            start=r.start, end=r.end,
        ))
    return store.replace_suggestions(session.id, suggestions, meta, as_of), len(training)


def identify_session(ctx: Context, session_id: int) -> dict[str, Any]:
    started = time.monotonic()
    store = ctx.store
    store.start_job()
    session = store.get_session(session_id)
    if session is None:
        raise ValueError(f"session {session_id} not found")
    tracks = store.get_tracks(session_id)
    fingerprint = FINGERPRINTS[FINGERPRINT]()

    ctx.checkpoint()
    stored, computed = session_windows(ctx, session, tracks, fingerprint)
    if stored is None:
        # a data problem a retry won't fix, like a missing track file in analyze-session
        log.warning("session %d: no track file to fingerprint under %s", session_id, ctx.session_root / session.folder)

    ctx.checkpoint()
    suggestions, takes = suggest(ctx, session, tracks, stored, fingerprint)
    log.info("session %d: %d suggestion(s) from %d take(s)", session_id, suggestions, takes)

    store.enqueue("group-unnamed", {}, dedupe_key="group-unnamed", priority=GROUP_PRIORITY,
                  delay_seconds=GROUP_DELAY_SECONDS)
    return {
        "identifier": IDENTIFIER, "version": IDENTIFIER_VERSION,
        "windows": len(stored.windows.valid) if stored is not None else 0,
        "fingerprinted": computed, "suggestions": suggestions, "takes": takes,
        "seconds": round(time.monotonic() - started, 1),
    }


# --- group-unnamed ---------------------------------------------------------------------------

def assign_group_ids(clusters: Sequence[Sequence[int]], previous: dict[int, int | None],
                     new_id: Callable[[], int]) -> list[int]:
    """A number for each cluster (lists of region ids). A cluster keeps the
    number most of its regions had before; of two clusters that want the same
    number, the one with more of its old regions gets it (ties: the lower
    number, then the earlier cluster) and the other a new one. So a group
    that gains or loses a take keeps its number, the larger half of a group
    that splits keeps it, and two groups that merge keep the larger one's."""
    wanted = []
    for at, members in enumerate(clusters):
        had = Counter(previous[m] for m in members if previous.get(m) is not None)
        wanted += [(-n, number, at) for number, n in had.items()]
    ids: dict[int, int] = {}
    taken: set[int] = set()
    for _, number, at in sorted(wanted):
        if at not in ids and number not in taken:
            ids[at] = number  # type: ignore[assignment]
            taken.add(number)  # type: ignore[arg-type]
    return [ids[at] if at in ids else new_id() for at in range(len(clusters))]


def group_unnamed(ctx: Context) -> dict[str, Any]:
    """Recomputed over every unnamed region each time, not added to: the
    clustering is the one that was measured (average linkage over all pairs),
    and its result doesn't depend on the order the sessions arrived in. The
    numbers are kept stable by `assign_group_ids`."""
    started = time.monotonic()
    store = ctx.store
    store.start_job()
    unnamed = store.get_unnamed(IDENTIFIER, IDENTIFIER_VERSION)
    fingerprint = FINGERPRINTS[FINGERPRINT]()

    windows: dict[int, SessionWindows | None] = {}
    members: list[Unnamed] = []
    vectors: list[np.ndarray] = []
    for u in unnamed:
        if u.session_id not in windows:
            ctx.checkpoint()
            stored = stored_windows(ctx, u.session_id, fingerprint)
            windows[u.session_id] = stored.windows if stored is not None else None
        w = windows[u.session_id]
        at = w.inside(u.start, u.end) if w is not None else []
        if len(at):
            members.append(u)
            vectors.append(w.vectors[at])  # type: ignore[union-attr]

    similarity = grouping.set_similarity(vectors, ctx.checkpoint)
    labels = grouping.cluster(similarity, ctx.thresholds.group_min_similarity)
    by_label: dict[int, list[int]] = {}
    for u, label in zip(members, labels):
        by_label.setdefault(int(label), []).append(u.region_id)
    clusters = [regions for regions in by_label.values() if len(regions) > 1]
    ids = assign_group_ids(clusters, {u.region_id: u.group_id for u in unnamed}, store.new_group_id)

    groups: dict[int, int | None] = {u.region_id: None for u in unnamed}
    for number, regions in zip(ids, clusters):
        groups.update(dict.fromkeys(regions, number))
    ctx.checkpoint()
    store.set_groups(groups)
    return {
        "version": GROUPING_VERSION, "threshold": ctx.thresholds.group_min_similarity,
        "regions": len(unnamed), "compared": len(members), "groups": len(clusters),
        "grouped": sum(len(c) for c in clusters), "seconds": round(time.monotonic() - started, 1),
    }


# --- in memory ---------------------------------------------------------------------------------

@dataclasses.dataclass
class MemoryRegion:
    id: int
    start: float
    end: float
    song_id: int | None = None
    confirmed: bool = False
    rejected: bool = False

    @property
    def open(self) -> bool:
        return not self.rejected and not (self.confirmed and self.song_id is not None)


class MemoryStore:
    """`IdentifyStore` in memory: what the tests run the jobs against, and
    the harness's `chroma-knn-stored`. Fingerprints go through the same
    `pack` / `unpack` as with Postgres; only the SQL is not exercised."""

    def __init__(self) -> None:
        self.sessions: dict[int, Session] = {}
        self.tracks: dict[int, list[Track]] = {}
        self.regions: dict[int, list[MemoryRegion]] = {}
        self.stretches: dict[int, list[Bounds]] = {}
        self.fingerprints: dict[tuple[int, str], Fingerprints] = {}
        # region id -> row: the Suggestion, its meta, as_of, group_id
        self.suggestions: dict[int, dict[str, Any]] = {}
        self.jobs: list[dict[str, Any]] = []
        self.started = 0
        self.heartbeats = 0
        self.clock = datetime(2026, 12, 1, tzinfo=UTC)
        self._group_ids = 0

    def add_session(self, session_id: int, folder: str, tracks: Sequence[Any]) -> None:
        self.sessions[session_id] = Session(session_id, folder)
        self.tracks[session_id] = [Track(t.id, t.file, t.name) for t in tracks]
        self.regions.setdefault(session_id, [])

    def add_region(self, session_id: int, region: MemoryRegion) -> MemoryRegion:
        self.regions[session_id].append(region)
        return region

    def get_session(self, session_id: int) -> Session | None:
        return self.sessions.get(session_id)

    def get_tracks(self, session_id: int) -> list[Track]:
        return list(self.tracks.get(session_id, []))

    def heartbeat(self) -> None:
        self.heartbeats += 1

    def enqueue(self, type_: str, payload: dict[str, Any], *, dedupe_key: str, priority: int = 0,
                delay_seconds: float = 0.0) -> bool:
        if any(j["dedupe_key"] == dedupe_key for j in self.jobs):
            return False
        self.jobs.append({"type": type_, "payload": payload, "dedupe_key": dedupe_key, "priority": priority,
                          "delay_seconds": delay_seconds})
        return True

    def start_job(self) -> None:
        self.started += 1

    def now(self) -> datetime:
        self.clock += timedelta(seconds=1)
        return self.clock

    def get_fingerprints(self, session_id: int, kind: str, version: int,
                         params: dict[str, Any]) -> Fingerprints | None:
        fp = self.fingerprints.get((session_id, kind))
        return fp if fp is not None and fp.version == version and fp.params == params else None

    def put_fingerprints(self, fp: Fingerprints) -> None:
        self.fingerprints[(fp.session_id, fp.kind)] = fp

    def get_drum_stretches(self, session_id: int) -> list[Bounds] | None:
        return self.stretches.get(session_id)

    def get_takes(self) -> list[Take]:
        return [Take(r.id, sid, r.song_id, r.start, r.end)
                for sid in sorted(self.regions) for r in sorted(self.regions[sid], key=lambda r: (r.start, r.id))
                if r.confirmed and r.song_id is not None and not r.rejected]

    def _region(self, region_id: int) -> tuple[int, MemoryRegion] | None:
        for sid, regions in self.regions.items():
            for r in regions:
                if r.id == region_id:
                    return sid, r
        return None

    def get_open_regions(self, session_id: int) -> list[Region]:
        return [Region(r.id, r.start, r.end)
                for r in sorted(self.regions.get(session_id, []), key=lambda r: (r.start, r.id)) if r.open]

    def replace_suggestions(self, session_id: int, suggestions: Sequence[Suggestion], meta: SuggestionMeta,
                            as_of: datetime) -> int:
        here = {r.id: r for r in self.regions.get(session_id, [])}
        for region_id in [i for i in self.suggestions if i in here and not here[i].open]:
            del self.suggestions[region_id]
        stored = 0
        for s in suggestions:
            region = here.get(s.region_id)
            old = self.suggestions.get(s.region_id)
            if region is None or not region.open or (old is not None and old["as_of"] > as_of):
                continue
            self.suggestions[s.region_id] = {"suggestion": s, "meta": meta, "as_of": as_of,
                                             "group_id": old["group_id"] if old else None}
            stored += 1
        return stored

    def get_unnamed(self, identifier: str, identifier_version: int) -> list[Unnamed]:
        out = []
        for region_id, row in self.suggestions.items():
            found = self._region(region_id)
            s, meta = row["suggestion"], row["meta"]
            known = s.song_id is not None and s.confidence >= meta.min_confidence
            if found is None or not found[1].open or known:
                continue
            if (meta.identifier, meta.identifier_version) != (identifier, identifier_version):
                continue
            out.append(Unnamed(region_id, found[0], found[1].start, found[1].end, row["group_id"]))
        return sorted(out, key=lambda u: (u.session_id, u.start, u.region_id))

    def new_group_id(self) -> int:
        self._group_ids += 1
        return self._group_ids

    def set_groups(self, groups: dict[int, int | None]) -> None:
        for region_id, row in self.suggestions.items():
            row["group_id"] = groups.get(region_id)


# --- the harness -------------------------------------------------------------------------------

class StoredIdentifier:
    """`evaluate.SongIdentifier` through the job: every session's windows are
    computed from the audio, packed, stored and read back, and the guesses
    are the suggestions `identify_session` stores. It must score exactly as
    `chroma-knn` does, which answers from the windows in memory."""

    def __init__(self) -> None:
        self.store = MemoryStore()
        self._ids = 0

    def _context(self, session_root: Path) -> Context:
        return Context(store=self.store, session_root=session_root)  # type: ignore[arg-type]

    def fit(self, training: Sequence[ev.TruthSession], session_root: Path) -> None:
        for session in training:
            takes = idf.training_takes(session)
            if not takes:
                continue
            self.store.add_session(session.id, session.folder, session.tracks)
            for r in takes:
                self.store.add_region(session.id, MemoryRegion(r.id, r.start, r.end, r.song_id, confirmed=True))
            identify_session(self._context(session_root), session.id)

    def identify(self, session: ev.BlindSession, regions: Sequence[Bounds]) -> list[ev.Guess]:
        self.store.add_session(session.id, session.folder, session.tracks)
        asked = []
        for start, end in regions:
            self._ids -= 1
            asked.append(MemoryRegion(self._ids, start, end))
        self.store.regions[session.id] = list(asked)
        identify_session(self._context(session.path.parent), session.id)
        out = []
        for r in asked:
            s: Suggestion = self.store.suggestions[r.id]["suggestion"]
            # like the registered `chroma-knn`: always names a song, whatever the threshold
            out.append(ev.Guess(s.song_id, s.confidence if s.confidence is not None else 0.0))
        return out


def register() -> None:
    ev.register_identifier(f"{IDENTIFIER}-stored", StoredIdentifier)
