"""Poll loop: claim a job, run it, record the outcome.

Shutdown: SIGTERM/SIGINT set a flag. A job in progress checks it between
tracks/regions and on every ffmpeg read; when set, the job stops and is
released (queued again, attempt given back) so the next pod picks it up
straight away instead of waiting for the stale-lock timeout. With no job
running, the loop just exits.
"""

from __future__ import annotations

import logging
import os
import signal
import socket
import sys
import threading
import time
import traceback
from dataclasses import dataclass
from pathlib import Path
from types import FrameType

import psycopg

from . import db
from .audio import Interrupted
from .jobs import HANDLERS, Context
from .thresholds import Thresholds

log = logging.getLogger("livetrak_worker")

# how often this worker sweeps for jobs whose worker died
REQUEUE_EVERY_SECONDS = 60.0


@dataclass(frozen=True)
class Config:
    database_url: str
    session_root: Path
    worker_id: str
    poll_seconds: float
    lock_timeout_seconds: float
    thresholds: Thresholds = Thresholds()

    @staticmethod
    def from_env() -> Config:
        try:
            url = os.environ["DATABASE_URL"]
            root = os.environ["SESSION_ROOT"]
        except KeyError as e:
            raise SystemExit(f"missing environment variable {e.args[0]}") from None
        return Config(
            database_url=url,
            session_root=Path(root),
            worker_id=os.environ.get("WORKER_ID") or socket.gethostname(),
            poll_seconds=float(os.environ.get("POLL_SECONDS", "5")),
            lock_timeout_seconds=float(os.environ.get("LOCK_TIMEOUT_SECONDS", "3600")),
            thresholds=Thresholds.from_env(),
        )


class Worker:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.stop = threading.Event()
        self.conn: psycopg.Connection | None = None
        self._last_requeue = 0.0

    def request_stop(self, signum: int, _frame: FrameType | None) -> None:
        log.info("received %s, stopping after releasing the current job", signal.Signals(signum).name)
        self.stop.set()

    def connection(self) -> psycopg.Connection:
        if self.conn is None or self.conn.closed or self.conn.broken:
            self.conn = db.connect(self.config.database_url)
        return self.conn

    def run(self) -> None:
        log.info("worker %s up: session root %s, job types %s",
                 self.config.worker_id, self.config.session_root, sorted(HANDLERS))
        while not self.stop.is_set():
            try:
                if not self.step():
                    self.stop.wait(self.config.poll_seconds)
            except psycopg.OperationalError as e:
                # DB restarted or network blip: drop the connection and retry.
                # A job we held is requeued by requeue_stale after the lock timeout.
                log.warning("database error, reconnecting: %s", e)
                if self.conn is not None:
                    self.conn.close()
                self.conn = None
                self.stop.wait(self.config.poll_seconds)
        if self.conn is not None:
            self.conn.close()
        log.info("worker %s stopped", self.config.worker_id)

    def step(self) -> bool:
        """Runs at most one job. Returns False if there was nothing to do."""
        conn = self.connection()
        now = time.monotonic()
        if now - self._last_requeue >= REQUEUE_EVERY_SECONDS:
            self._last_requeue = now
            n = db.requeue_stale(conn, self.config.lock_timeout_seconds)
            if n:
                log.warning("requeued %d stale job(s)", n)

        job = db.claim(conn, self.config.worker_id, list(HANDLERS))
        if job is None:
            return False
        self.run_job(conn, job)
        return True

    def run_job(self, conn: psycopg.Connection, job: db.Job) -> None:
        log.info("job %d %s %s: start (attempt %d/%d)",
                 job.id, job.type, job.payload, job.attempts, job.max_attempts)
        started = time.monotonic()
        ctx = Context(
            store=db.PgStore(conn, job.id, self.config.worker_id),
            session_root=self.config.session_root,
            should_stop=self.stop.is_set,
            thresholds=self.config.thresholds,
        )
        try:
            result = HANDLERS[job.type](ctx, job)
        except Interrupted:
            db.release(conn, job.id, self.config.worker_id)
            log.info("job %d %s: released after %.1f s (shutting down)", job.id, job.type, time.monotonic() - started)
            return
        except db.LostLock as e:
            log.warning("job %d %s: abandoned after %.1f s: %s", job.id, job.type, time.monotonic() - started, e)
            return
        except psycopg.OperationalError:
            raise  # connection trouble: handled by run()
        except Exception as e:
            error = f"{type(e).__name__}: {e}\n{traceback.format_exc(limit=8)}"
            db.fail(conn, job.id, error)
            log.error("job %d %s: failed after %.1f s: %s: %s",
                      job.id, job.type, time.monotonic() - started, type(e).__name__, e)
            return
        db.complete(conn, job.id)
        log.info("job %d %s: done in %.1f s %s", job.id, job.type, time.monotonic() - started, result)


def main() -> None:
    logging.basicConfig(
        stream=sys.stdout, level=os.environ.get("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    # numba (via librosa) is chatty at INFO
    logging.getLogger("numba").setLevel(logging.WARNING)
    worker = Worker(Config.from_env())
    signal.signal(signal.SIGTERM, worker.request_stop)
    signal.signal(signal.SIGINT, worker.request_stop)
    worker.run()


if __name__ == "__main__":
    main()
