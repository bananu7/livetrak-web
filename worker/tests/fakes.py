"""An in-memory `Store`, standing in for Postgres in pipeline tests."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from livetrak_worker.db import Region, Session, Track
from livetrak_worker.segment import Span, drop_overlapping, drop_rejected


@dataclass
class FakeRegion:
    id: int
    start: float
    end: float
    source: str
    confidence: float | None = None
    confirmed: bool = False
    song_id: int | None = None
    # a mix or a note is attached to it
    attached: bool = False
    # a person judged it "not a song": hidden in the player, kept in the table
    rejected: bool = False


@dataclass
class FakeStore:
    sessions: dict[int, Session] = field(default_factory=dict)
    tracks: dict[int, list[Track]] = field(default_factory=dict)
    markers: dict[int, list[float]] = field(default_factory=dict)
    regions: dict[int, list[FakeRegion]] = field(default_factory=dict)
    # (kind, session_id, track_id, region_id) -> row, like the unique constraint
    analysis: dict[tuple[str, int, int | None, int | None], dict[str, Any]] = field(default_factory=dict)
    heartbeats: int = 0
    # what the job asked to queue
    jobs: list[dict[str, Any]] = field(default_factory=list)
    _next_id: int = 1

    def get_session(self, session_id: int) -> Session | None:
        return self.sessions.get(session_id)

    def get_tracks(self, session_id: int) -> list[Track]:
        return list(self.tracks.get(session_id, []))

    def get_markers(self, session_id: int) -> list[float]:
        return sorted(self.markers.get(session_id, []))

    def upsert_analysis(self, *, session_id: int, track_id: int | None, region_id: int | None,
                        kind: str, version: int, data: dict[str, Any] | None,
                        blob: bytes | None = None) -> None:
        self.analysis[(kind, session_id, track_id, region_id)] = {"version": version, "data": data, "blob": blob}

    def add_region(self, session_id: int, start: float, end: float, source: str, **kw: Any) -> FakeRegion:
        r = FakeRegion(self._new_id(), start, end, source, **kw)
        self.regions.setdefault(session_id, []).append(r)
        return r

    def replace_auto_regions(self, session_id: int, spans: Sequence[Span]) -> list[Region]:
        removed = {r.id for r in self.regions.get(session_id, [])
                   if r.source == "auto" and not r.confirmed and r.song_id is None and not r.attached
                   and not r.rejected}
        kept = [r for r in self.regions.get(session_id, []) if r.id not in removed]
        # ON DELETE CASCADE from regions to analysis
        self.analysis = {k: v for k, v in self.analysis.items() if k[3] not in removed}
        self.regions[session_id] = kept
        out = []
        visible = [(r.start, r.end) for r in kept if not r.rejected]
        rejected = [(r.start, r.end) for r in kept if r.rejected]
        for s in drop_rejected(drop_overlapping(spans, visible), rejected):
            r = self.add_region(session_id, s.start, s.end, "auto", confidence=s.confidence)
            out.append(Region(r.id, r.start, r.end))
        return out

    def heartbeat(self) -> None:
        self.heartbeats += 1

    def enqueue(self, type_: str, payload: dict[str, Any], *, dedupe_key: str, priority: int = 0,
                delay_seconds: float = 0.0) -> bool:
        self.jobs.append({"type": type_, "payload": payload, "dedupe_key": dedupe_key, "priority": priority,
                          "delay_seconds": delay_seconds})
        return True

    def _new_id(self) -> int:
        self._next_id += 1
        return self._next_id - 1
