"""Postgres access: the job queue protocol and the few reads/writes analysis needs.

Kept thin on purpose. The analysis pipeline talks to a `Store` (a Protocol),
so tests run it against an in-memory fake; `PgStore` is the only code that
knows SQL for the session tables. The schema is owned by the backend
(backend/src/db/migrations/0001_initial.ts; 0009_song_suggestions.ts for the
fingerprint and suggestion tables) and the queue protocol by
backend/src/db/jobs.ts: the queue functions below mirror that file's SQL and
must change in step with it.

Song identification only ever *reads* `regions`: its writes go to
`session_fingerprints`, `region_suggestions` and `jobs`
(tests/test_identify_job.py holds it to that).
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

import psycopg
from psycopg.types.json import Jsonb

from .segment import Span, drop_overlapping, drop_rejected, is_drum_track


# --- rows --------------------------------------------------------------------

@dataclass(frozen=True)
class Job:
    id: int
    type: str
    payload: dict[str, Any]
    attempts: int
    max_attempts: int


@dataclass(frozen=True)
class Session:
    id: int
    folder: str


@dataclass(frozen=True)
class Track:
    id: int
    file: str
    name: str


@dataclass(frozen=True)
class Region:
    id: int
    start: float
    end: float


@dataclass(frozen=True)
class Take:
    """A region a person confirmed and tagged with a song: what a song is known by."""
    region_id: int
    session_id: int
    song_id: int
    start: float
    end: float


@dataclass(frozen=True)
class Fingerprints:
    """A `session_fingerprints` row: the session's windows, packed (identify_job.pack)."""
    session_id: int
    kind: str
    version: int
    params: dict[str, Any]
    source: list[dict[str, Any]]
    dimensions: int
    window_count: int
    vectors: bytes
    level_db: bytes
    valid: bytes
    track_level_db: bytes
    seconds: float | None = None


@dataclass(frozen=True)
class Suggestion:
    """A `region_suggestions` row, without the group (group-unnamed's)."""
    region_id: int
    song_id: int | None
    confidence: float | None
    candidates: list[dict[str, Any]]
    window_count: int
    evidence: dict[str, Any]
    start: float
    end: float


@dataclass(frozen=True)
class SuggestionMeta:
    identifier: str
    identifier_version: int
    min_confidence: float
    thresholds_version: int


@dataclass(frozen=True)
class Unnamed:
    """A region without a confirmed song whose suggestion is not a known song."""
    region_id: int
    session_id: int
    start: float
    end: float
    group_id: int | None


class Store(Protocol):
    """What the analysis pipeline needs from the database."""

    def get_session(self, session_id: int) -> Session | None: ...

    def get_tracks(self, session_id: int) -> list[Track]: ...

    def get_markers(self, session_id: int) -> list[float]: ...

    def upsert_analysis(self, *, session_id: int, track_id: int | None, region_id: int | None,
                        kind: str, version: int, data: dict[str, Any] | None,
                        blob: bytes | None = None) -> None: ...

    def replace_auto_regions(self, session_id: int, spans: Sequence[Span]) -> list[Region]:
        """Deletes the session's unreviewed auto regions and inserts `spans`,
        skipping any that overlap a remaining (manual or confirmed) region, and
        any that is a rejected ("not a song") region proposed again. Rejected
        regions are never deleted. Returns the inserted regions. Atomic."""
        ...

    def heartbeat(self) -> None:
        """Called between steps of a long job; see PgStore.heartbeat."""
        ...

    def enqueue(self, type_: str, payload: dict[str, Any], *, dedupe_key: str, priority: int = 0,
                delay_seconds: float = 0.0) -> bool:
        """Queues a job unless one with that key is waiting. False if one was."""
        ...


class IdentifyStore(Store, Protocol):
    """What song identification needs on top (identify_job.py)."""

    def start_job(self) -> None:
        """Gives up the running job's dedupe key: from here on, a change that
        wants this job queues a new one instead of counting on this one."""
        ...

    def now(self) -> datetime: ...

    def get_fingerprints(self, session_id: int, kind: str, version: int,
                         params: dict[str, Any]) -> Fingerprints | None:
        """The session's stored windows, if they are of this version and cut this way."""
        ...

    def put_fingerprints(self, fp: Fingerprints) -> None: ...

    def get_drum_stretches(self, session_id: int) -> list[tuple[float, float]] | None:
        """Where the drums play, from the session's beat map; None if it has
        none, or it was tracked on something other than drum tracks."""
        ...

    def get_takes(self) -> list[Take]:
        """Every session's confirmed, song-tagged, not rejected regions."""
        ...

    def get_open_regions(self, session_id: int) -> list[Region]:
        """The session's regions that have no confirmed song and aren't rejected."""
        ...

    def replace_suggestions(self, session_id: int, suggestions: Sequence[Suggestion], meta: SuggestionMeta,
                            as_of: datetime) -> int:
        """Stores a suggestion for each region that is still open, unless a
        newer run already did; drops those of regions that no longer are.
        Returns how many were stored. Never touches `regions`."""
        ...

    def get_unnamed(self, identifier: str, identifier_version: int) -> list[Unnamed]: ...

    def new_group_id(self) -> int: ...

    def set_groups(self, groups: dict[int, int | None]) -> None:
        """The group of each region given (None: in none), and no group for
        every suggestion not given."""
        ...


# --- queue (mirrors backend/src/db/jobs.ts) ----------------------------------

def claim(conn: psycopg.Connection, worker_id: str, types: Sequence[str]) -> Job | None:
    """Claims the highest-priority ready job of one of `types`, or None."""
    if not types:
        return None
    row = conn.execute(
        """
        update jobs
           set status = 'running', attempts = attempts + 1,
               locked_by = %(worker)s, locked_at = now(), updated_at = now()
         where id = (
               select id from jobs
                where status = 'queued' and run_after <= now() and type = any(%(types)s)
                order by priority desc, run_after, id
                limit 1
                  for update skip locked)
        returning id, type, payload, attempts, max_attempts
        """,
        {"worker": worker_id, "types": list(types)},
    ).fetchone()
    if row is None:
        return None
    id_, type_, payload, attempts, max_attempts = row
    if isinstance(payload, str):
        payload = json.loads(payload)
    return Job(id_, type_, payload or {}, attempts, max_attempts)


def complete(conn: psycopg.Connection, job_id: int) -> None:
    conn.execute(
        """
        update jobs
           set status = 'done', locked_by = null, locked_at = null, last_error = null,
               updated_at = now(), finished_at = now()
         where id = %s and status = 'running'
        """,
        (job_id,),
    )


def fail(conn: psycopg.Connection, job_id: int, error: str, backoff_seconds: float = 60) -> None:
    """Retries after `backoff_seconds * attempts` while attempts remain, else marks the job failed."""
    conn.execute(
        """
        update jobs
           set status = case when attempts < max_attempts then 'queued' else 'failed' end,
               run_after = now() + make_interval(secs => %(backoff)s::float8 * attempts),
               finished_at = case when attempts < max_attempts then null else now() end,
               locked_by = null, locked_at = null,
               last_error = %(error)s, updated_at = now()
         where id = %(id)s and status = 'running'
        """,
        {"id": job_id, "error": error[:10_000], "backoff": backoff_seconds},
    )


def requeue_stale(conn: psycopg.Connection, lock_timeout_seconds: float) -> int:
    """Puts running jobs whose lock is older than the timeout back in the queue
    (their worker died). The attempt they used still counts. Returns how many."""
    cur = conn.execute(
        """
        update jobs
           set status = case when attempts < max_attempts then 'queued' else 'failed' end,
               finished_at = case when attempts < max_attempts then null else now() end,
               last_error = 'lock expired (worker ' || coalesce(locked_by, '?') || ' stopped responding)',
               locked_by = null, locked_at = null, updated_at = now()
         where status = 'running' and locked_at < now() - make_interval(secs => %s::float8)
        """,
        (lock_timeout_seconds,),
    )
    return cur.rowcount


def enqueue(conn: psycopg.Connection, type_: str, payload: dict[str, Any], *, dedupe_key: str,
            priority: int = 0, delay_seconds: float = 0.0) -> int | None:
    """jobs.ts enqueue(): the new job's id, or None if one with that key is queued or running."""
    row = conn.execute(
        """
        insert into jobs (type, payload, priority, dedupe_key, run_after)
        values (%s, %s, %s, %s, now() + make_interval(secs => %s::float8))
        on conflict (dedupe_key) where status in ('queued', 'running') do nothing
        returning id
        """,
        (type_, Jsonb(payload), priority, dedupe_key, delay_seconds),
    ).fetchone()
    return row[0] if row else None


# Worker-side additions; not in jobs.ts because only the worker needs them.

def forget_dedupe_key(conn: psycopg.Connection, job_id: int, worker_id: str) -> None:
    """A running job that is about to read what it works from gives its key
    up, so that whatever changes from now on can queue a new job: the key
    then only keeps jobs that haven't started from piling up."""
    conn.execute(
        "update jobs set dedupe_key = null, updated_at = now()"
        " where id = %s and status = 'running' and locked_by = %s",
        (job_id, worker_id),
    )


def release(conn: psycopg.Connection, job_id: int, worker_id: str) -> None:
    """Hands a job back untouched on shutdown: queued, runnable now, and the
    attempt this worker used is given back (it didn't fail, it was stopped)."""
    conn.execute(
        """
        update jobs
           set status = 'queued', attempts = greatest(attempts - 1, 0),
               locked_by = null, locked_at = null, updated_at = now()
         where id = %s and status = 'running' and locked_by = %s
        """,
        (job_id, worker_id),
    )


def touch(conn: psycopg.Connection, job_id: int, worker_id: str) -> bool:
    """Refreshes locked_at so a long job isn't requeued as stale while it is
    still making progress. False if the job is no longer ours (it was
    requeued by someone else's requeue_stale): the caller should stop."""
    cur = conn.execute(
        "update jobs set locked_at = now(), updated_at = now()"
        " where id = %s and status = 'running' and locked_by = %s",
        (job_id, worker_id),
    )
    return cur.rowcount == 1


class LostLock(RuntimeError):
    pass


# --- session tables ----------------------------------------------------------

# A region (alias r) that may get a suggestion: not rejected, and without a
# song that a person confirmed. The backend has the same rule
# (backend/src/analysis/suggestions.ts).
OPEN_REGION = "r.rejected_at is null and not (r.confirmed_at is not null and r.song_id is not null)"
# A suggestion (alias s) that names a known song (migration 0009).
KNOWN_SUGGESTION = "s.song_id is not null and s.confidence >= s.min_confidence"


class PgStore:
    """`Store` over a psycopg connection in autocommit mode; multi-statement
    writes open their own transaction."""

    def __init__(self, conn: psycopg.Connection, job_id: int | None = None, worker_id: str = "") -> None:
        self.conn = conn
        self.job_id = job_id
        self.worker_id = worker_id

    def get_session(self, session_id: int) -> Session | None:
        row = self.conn.execute("select id, folder from sessions where id = %s", (session_id,)).fetchone()
        return Session(row[0], row[1]) if row else None

    def get_tracks(self, session_id: int) -> list[Track]:
        rows = self.conn.execute(
            "select id, file, name from tracks where session_id = %s order by position nulls last, id",
            (session_id,),
        ).fetchall()
        return [Track(*r) for r in rows]

    def get_markers(self, session_id: int) -> list[float]:
        rows = self.conn.execute(
            "select position_seconds from markers where session_id = %s order by position_seconds",
            (session_id,),
        ).fetchall()
        return [float(r[0]) for r in rows]

    def upsert_analysis(self, *, session_id: int, track_id: int | None, region_id: int | None,
                        kind: str, version: int, data: dict[str, Any] | None,
                        blob: bytes | None = None) -> None:
        # The unique constraint is NULLS NOT DISTINCT, so rows with a null
        # track_id/region_id conflict too and ON CONFLICT can use it.
        self.conn.execute(
            """
            insert into analysis (session_id, track_id, region_id, kind, version, data, blob)
            values (%s, %s, %s, %s, %s, %s, %s)
            on conflict (kind, session_id, track_id, region_id) do update
               set version = excluded.version, data = excluded.data, blob = excluded.blob,
                   created_at = now()
            """,
            (session_id, track_id, region_id, kind, version,
             Jsonb(data) if data is not None else None, blob),
        )

    def replace_auto_regions(self, session_id: int, spans: Sequence[Span]) -> list[Region]:
        with self.conn.transaction():
            # Regions a person has touched (confirmed, tagged with a song,
            # given a mix or a note, or rejected as "not a song") are theirs
            # now; only untouched proposals are ours to replace.
            self.conn.execute(
                "delete from regions r where session_id = %s and source = 'auto'"
                " and confirmed_at is null and song_id is null and rejected_at is null"
                " and not exists (select 1 from mixes m where m.region_id = r.id)"
                " and not exists (select 1 from notes n where n.region_id = r.id)",
                (session_id,),
            )
            rows = self.conn.execute(
                "select start_seconds, end_seconds, rejected_at is not null from regions where session_id = %s",
                (session_id,),
            ).fetchall()
            kept = [(float(a), float(b)) for a, b, rejected in rows if not rejected]
            # Rejected ("not a song") regions are hidden from the player, so
            # they don't block a new proposal that overlaps them; only the
            # same span again is dropped.
            rejected = [(float(a), float(b)) for a, b, rejected in rows if rejected]
            out: list[Region] = []
            for s in drop_rejected(drop_overlapping(spans, kept), rejected):
                row = self.conn.execute(
                    "insert into regions (session_id, start_seconds, end_seconds, source, confidence)"
                    " values (%s, %s, %s, 'auto', %s) returning id",
                    (session_id, s.start, s.end, s.confidence),
                ).fetchone()
                assert row is not None
                out.append(Region(row[0], s.start, s.end))
            return out

    def heartbeat(self) -> None:
        if self.job_id is not None and not touch(self.conn, self.job_id, self.worker_id):
            raise LostLock(f"job {self.job_id} is no longer locked by {self.worker_id}")

    def enqueue(self, type_: str, payload: dict[str, Any], *, dedupe_key: str, priority: int = 0,
                delay_seconds: float = 0.0) -> bool:
        return enqueue(self.conn, type_, payload, dedupe_key=dedupe_key, priority=priority,
                       delay_seconds=delay_seconds) is not None

    # --- song identification (IdentifyStore) ---------------------------------

    def start_job(self) -> None:
        if self.job_id is not None:
            forget_dedupe_key(self.conn, self.job_id, self.worker_id)

    def now(self) -> datetime:
        row = self.conn.execute("select now()").fetchone()
        assert row is not None
        return row[0]

    def get_fingerprints(self, session_id: int, kind: str, version: int,
                         params: dict[str, Any]) -> Fingerprints | None:
        row = self.conn.execute(
            """
            select source, dimensions, window_count, vectors, level_db, valid, track_level_db, seconds
              from session_fingerprints
             where session_id = %s and kind = %s and version = %s and params = %s
            """,
            (session_id, kind, version, Jsonb(params)),
        ).fetchone()
        if row is None:
            return None
        source, dimensions, count, vectors, level_db, valid, track_level_db, seconds = row
        return Fingerprints(session_id, kind, version, params, source, dimensions, count, bytes(vectors),
                            bytes(level_db), bytes(valid), bytes(track_level_db), seconds)

    def put_fingerprints(self, fp: Fingerprints) -> None:
        self.conn.execute(
            """
            insert into session_fingerprints (session_id, kind, version, params, source, dimensions, window_count,
                                              vectors, level_db, valid, track_level_db, seconds)
            values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            on conflict (session_id, kind) do update
               set version = excluded.version, params = excluded.params, source = excluded.source,
                   dimensions = excluded.dimensions, window_count = excluded.window_count,
                   vectors = excluded.vectors, level_db = excluded.level_db, valid = excluded.valid,
                   track_level_db = excluded.track_level_db, seconds = excluded.seconds, computed_at = now()
            """,
            (fp.session_id, fp.kind, fp.version, Jsonb(fp.params), Jsonb(fp.source), fp.dimensions, fp.window_count,
             fp.vectors, fp.level_db, fp.valid, fp.track_level_db, fp.seconds),
        )

    def get_drum_stretches(self, session_id: int) -> list[tuple[float, float]] | None:
        row = self.conn.execute(
            "select data from analysis where session_id = %s and kind = 'beats'"
            " and track_id is null and region_id is null",
            (session_id,),
        ).fetchone()
        data = row[0] if row else None
        if not isinstance(data, dict) or not isinstance(data.get("stretches"), list):
            return None
        files = data.get("tracks")
        names = {t.file: t.name for t in self.get_tracks(session_id)}
        if not isinstance(files, list) or not files or not all(is_drum_track(names.get(f, "")) for f in files):
            return None
        return [(float(a), float(b)) for a, b in data["stretches"]]

    def get_takes(self) -> list[Take]:
        rows = self.conn.execute(
            """
            select id, session_id, song_id, start_seconds, end_seconds
              from regions
             where confirmed_at is not null and song_id is not null and rejected_at is null
             order by session_id, start_seconds, id
            """
        ).fetchall()
        return [Take(r[0], r[1], r[2], float(r[3]), float(r[4])) for r in rows]

    def get_open_regions(self, session_id: int) -> list[Region]:
        rows = self.conn.execute(
            f"select r.id, r.start_seconds, r.end_seconds from regions r"
            f" where r.session_id = %s and {OPEN_REGION} order by r.start_seconds, r.id",
            (session_id,),
        ).fetchall()
        return [Region(r[0], float(r[1]), float(r[2])) for r in rows]

    def replace_suggestions(self, session_id: int, suggestions: Sequence[Suggestion], meta: SuggestionMeta,
                            as_of: datetime) -> int:
        stored = 0
        with self.conn.transaction():
            # regions that got a confirmed song, or were rejected, since
            self.conn.execute(
                f"delete from region_suggestions s using regions r"
                f" where r.id = s.region_id and r.session_id = %s and not ({OPEN_REGION})",
                (session_id,),
            )
            for s in suggestions:
                # Selected from the region as it is now: nothing is stored for
                # one that was deleted, rejected or tagged while this ran, and
                # a song that was deleted meanwhile is no guess. The group is
                # left as it is: group-unnamed owns it.
                cur = self.conn.execute(
                    f"""
                    insert into region_suggestions (region_id, song_id, confidence, min_confidence, candidates,
                                                    window_count, evidence, start_seconds, end_seconds, identifier,
                                                    identifier_version, thresholds_version, training_as_of)
                    select r.id, song.id, case when song.id is null then null else %(confidence)s::real end,
                           %(min_confidence)s, %(candidates)s, %(window_count)s, %(evidence)s, %(start)s, %(end)s,
                           %(identifier)s, %(identifier_version)s, %(thresholds_version)s, %(as_of)s
                      from regions r
                      left join songs song on song.id = %(song_id)s
                     where r.id = %(region_id)s and {OPEN_REGION}
                    on conflict (region_id) do update
                       set song_id = excluded.song_id, confidence = excluded.confidence,
                           min_confidence = excluded.min_confidence, candidates = excluded.candidates,
                           window_count = excluded.window_count, evidence = excluded.evidence,
                           start_seconds = excluded.start_seconds, end_seconds = excluded.end_seconds,
                           identifier = excluded.identifier, identifier_version = excluded.identifier_version,
                           thresholds_version = excluded.thresholds_version,
                           training_as_of = excluded.training_as_of, computed_at = now()
                     where region_suggestions.training_as_of <= excluded.training_as_of
                    """,
                    {"region_id": s.region_id, "song_id": s.song_id, "confidence": s.confidence,
                     "min_confidence": meta.min_confidence, "candidates": Jsonb(s.candidates),
                     "window_count": s.window_count, "evidence": Jsonb(s.evidence), "start": s.start, "end": s.end,
                     "identifier": meta.identifier, "identifier_version": meta.identifier_version,
                     "thresholds_version": meta.thresholds_version, "as_of": as_of},
                )
                stored += cur.rowcount
        return stored

    def get_unnamed(self, identifier: str, identifier_version: int) -> list[Unnamed]:
        rows = self.conn.execute(
            f"""
            select r.id, r.session_id, r.start_seconds, r.end_seconds, s.group_id
              from region_suggestions s
              join regions r on r.id = s.region_id
             where {OPEN_REGION} and not ({KNOWN_SUGGESTION})
               and s.identifier = %s and s.identifier_version = %s
             order by r.session_id, r.start_seconds, r.id
            """,
            (identifier, identifier_version),
        ).fetchall()
        return [Unnamed(r[0], r[1], float(r[2]), float(r[3]), r[4]) for r in rows]

    def new_group_id(self) -> int:
        row = self.conn.execute("select nextval('region_group_ids')").fetchone()
        assert row is not None
        return int(row[0])

    def set_groups(self, groups: dict[int, int | None]) -> None:
        regions = list(groups)
        with self.conn.transaction():
            self.conn.execute(
                "update region_suggestions set group_id = null, grouped_at = now()"
                " where group_id is not null and not (region_id = any(%s::int[]))",
                (regions,),
            )
            self.conn.execute(
                """
                update region_suggestions s
                   set group_id = g.group_id, grouped_at = now()
                  from unnest(%s::int[], %s::int[]) as g(region_id, group_id)
                 where s.region_id = g.region_id
                """,
                (regions, [groups[r] for r in regions]),
            )


def connect(url: str) -> psycopg.Connection:
    return psycopg.connect(url, autocommit=True, application_name="livetrak-worker")


__all__ = [
    "Job", "Session", "Track", "Region", "Take", "Fingerprints", "Suggestion", "SuggestionMeta", "Unnamed",
    "Store", "IdentifyStore", "PgStore", "LostLock",
    "claim", "complete", "fail", "requeue_stale", "enqueue", "release", "touch", "forget_dedupe_key", "connect",
]
