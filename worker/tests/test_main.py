"""The poll loop's bookkeeping: which queue call follows which job outcome.

The SQL itself mirrors backend/src/db/jobs.ts and is exercised against
Postgres by the backend's tests; here the queue functions are stubbed.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from livetrak_worker import db, main
from livetrak_worker.audio import Interrupted

JOB = db.Job(id=5, type="analyze-session", payload={"sessionId": 1}, attempts=1, max_attempts=3)


@pytest.fixture
def calls(monkeypatch: pytest.MonkeyPatch) -> list[tuple[Any, ...]]:
    log: list[tuple[Any, ...]] = []
    monkeypatch.setattr(db, "complete", lambda conn, job_id: log.append(("complete", job_id)))
    monkeypatch.setattr(db, "fail", lambda conn, job_id, error: log.append(("fail", job_id, error)))
    monkeypatch.setattr(db, "release", lambda conn, job_id, worker: log.append(("release", job_id, worker)))
    return log


def worker() -> main.Worker:
    return main.Worker(main.Config("postgres://x", Path("/srv/BAIT"), "w1", 5, 3600))


def with_handler(monkeypatch: pytest.MonkeyPatch, fn: Any) -> None:
    monkeypatch.setitem(main.HANDLERS, "analyze-session", fn)


def test_success_completes(monkeypatch: pytest.MonkeyPatch, calls: list) -> None:
    with_handler(monkeypatch, lambda ctx, job: {"ok": True})
    worker().run_job(object(), JOB)  # type: ignore[arg-type]
    assert calls == [("complete", 5)]


def test_error_fails_with_message(monkeypatch: pytest.MonkeyPatch, calls: list) -> None:
    def boom(ctx: Any, job: Any) -> dict:
        raise RuntimeError("ffmpeg exploded")
    with_handler(monkeypatch, boom)
    worker().run_job(object(), JOB)  # type: ignore[arg-type]
    assert calls[0][:2] == ("fail", 5)
    assert calls[0][2].startswith("RuntimeError: ffmpeg exploded")


def test_shutdown_releases(monkeypatch: pytest.MonkeyPatch, calls: list) -> None:
    def interrupted(ctx: Any, job: Any) -> dict:
        assert not ctx.should_stop()
        raise Interrupted()
    with_handler(monkeypatch, interrupted)
    worker().run_job(object(), JOB)  # type: ignore[arg-type]
    assert calls == [("release", 5, "w1")]


def test_lost_lock_leaves_job_alone(monkeypatch: pytest.MonkeyPatch, calls: list) -> None:
    def lost(ctx: Any, job: Any) -> dict:
        raise db.LostLock("gone")
    with_handler(monkeypatch, lost)
    worker().run_job(object(), JOB)  # type: ignore[arg-type]
    assert calls == []


def test_config_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgres://db/livetrak")
    monkeypatch.setenv("SESSION_ROOT", "/srv/BAIT")
    monkeypatch.delenv("WORKER_ID", raising=False)
    monkeypatch.delenv("POLL_SECONDS", raising=False)
    monkeypatch.setenv("LOCK_TIMEOUT_SECONDS", "600")
    c = main.Config.from_env()
    assert (c.session_root, c.poll_seconds, c.lock_timeout_seconds) == (Path("/srv/BAIT"), 5.0, 600.0)
    assert c.worker_id
