"""Persistent background job queue.

Jobs are stored in SQLite so an interrupted run (app quit, crash, restart)
resumes automatically: at startup anything still 'running' is reset to
'pending' and a single worker thread drains the queue FIFO.
"""

import threading
import time
import traceback
from typing import Callable, Optional

from db import Database, utcnow


class JobQueue:
    # job types where a second enqueue for the same payload is a no-op
    DEDUPE_TYPES = {"index_folder", "remove_folder", "switch_model"}

    def __init__(self, db: Database):
        self.db = db
        self.handlers: dict[str, Callable[[dict, "JobQueue"], None]] = {}
        self.current_job_id: Optional[int] = None
        self._cancel_requested = False
        self._wake = threading.Event()
        self._resume = threading.Event()  # signaled by resume endpoints
        self._stop = False
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()

    # --- registration -------------------------------------------------------

    def register(self, type_: str, handler: Callable[[dict, "JobQueue"], None]) -> None:
        self.handlers[type_] = handler

    # --- lifecycle ----------------------------------------------------------

    def start(self) -> None:
        resumed = self.db.reset_running_jobs()
        if resumed:
            print(f"[jobs] Resuming {resumed} interrupted job(s) from a previous run")
        self._stop = False
        self._thread = threading.Thread(target=self._run, name="job-worker", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop = True
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=10)

    # --- public API -----------------------------------------------------------

    def enqueue(self, type_: str, payload: dict) -> int:
        # atomic dedupe: an API call and a watcher burst for the same folder
        # must not stack duplicate jobs
        if type_ in self.DEDUPE_TYPES:
            existing = self.db.query(
                "SELECT id, payload FROM jobs WHERE type = ? AND status IN ('pending', 'running')",
                (type_,),
            )
            import json as _json
            for r in existing:
                try:
                    if _json.loads(r["payload"]) == payload:
                        return int(r["id"])
                except (ValueError, TypeError):
                    continue
        job_id = self.db.enqueue_job(type_, payload)
        print(f"[jobs] Enqueued job #{job_id} ({type_})")
        self._wake.set()
        return job_id

    def request_cancel(self, job_id: Optional[int] = None) -> int:
        """Cancel the running job (and optionally a specific one)."""
        with self._lock:
            if job_id is None or job_id == self.current_job_id:
                self._cancel_requested = True
        if job_id is None:
            return self.db.cancel_pending_or_running(None)
        return self.db.cancel_pending_or_running(job_id)

    @property
    def cancel_requested(self) -> bool:
        with self._lock:
            return self._cancel_requested

    def clear_cancel(self) -> None:
        with self._lock:
            self._cancel_requested = False

    def wait_if_paused(self, job_id: int) -> None:
        """Block while this job is paused; woken by the resume endpoint instead
        of polling the DB every 200 ms."""
        while True:
            row = self.db.query_one("SELECT status, phase FROM jobs WHERE id = ?", (job_id,))
            if not row or row["status"] != "running" or row["phase"] != "paused":
                return
            if self.cancel_requested:
                return
            self._resume.clear()
            self._resume.wait(timeout=0.5)

    def snapshot(self) -> dict:
        """Current progress for the /progress endpoint."""
        with self._lock:
            job_id = self.current_job_id
        if job_id is None:
            pending = self.db.query_one(
                "SELECT COUNT(*) AS c FROM jobs WHERE status = 'pending'"
            )["c"]
            return {
                "is_running": False,
                "paused": False,
                "status": None,
                "phase": "idle",
                "total": 0,
                "processed": 0,
                "queued": int(pending),
                "job_id": None,
            }
        row = self.db.query_one("SELECT * FROM jobs WHERE id = ?", (job_id,))
        if row is None:
            return {"is_running": False, "phase": "idle", "total": 0, "processed": 0, "queued": 0, "job_id": None}
        pending = self.db.query_one(
            "SELECT COUNT(*) AS c FROM jobs WHERE status = 'pending'"
        )["c"]
        return {
            "is_running": row["status"] == "running",
            "paused": row["phase"] == "paused",
            "status": row["status"],
            "phase": row["phase"],
            "total": row["total"],
            "processed": row["processed"],
            "queued": int(pending),
            "job_id": row["id"],
            "type": row["type"],
            "error": row["error"],
        }

    # --- worker ---------------------------------------------------------------

    def progress(self, job_id: int, phase: Optional[str] = None,
                 total: Optional[int] = None, processed: Optional[int] = None) -> None:
        fields = {}
        if phase is not None:
            fields["phase"] = phase
        if total is not None:
            fields["total"] = total
        if processed is not None:
            fields["processed"] = processed
        if fields:
            self.db.update_job(job_id, **fields)

    def _run(self) -> None:
        while not self._stop:
            job = self.db.claim_next_job()
            if job is None:
                self._wake.wait(timeout=1.0)
                self._wake.clear()
                continue
            with self._lock:
                self.current_job_id = job["id"]
                self._cancel_requested = False
            payload = job["payload"]
            if isinstance(payload, str):
                import json
                payload = json.loads(payload)
            handler = self.handlers.get(job["type"])
            try:
                if handler is None:
                    raise ValueError(f"No handler for job type {job['type']}")
                # Re-check cancellation (a cancel may have landed between claim and start)
                fresh = self.db.query_one("SELECT status FROM jobs WHERE id = ?", (job["id"],))
                if fresh and fresh["status"] == "cancelled":
                    continue
                handler(payload, self)
                row = self.db.query_one("SELECT status FROM jobs WHERE id = ?", (job["id"],))
                if row and row["status"] == "running":
                    self.db.finish_job(job["id"], "done")
                    print(f"[jobs] Job #{job['id']} done")
            except Exception as e:
                traceback.print_exc()
                row = self.db.query_one("SELECT status FROM jobs WHERE id = ?", (job["id"],))
                if row and row["status"] == "running":
                    self.db.finish_job(job["id"], "failed", error=str(e))
                print(f"[jobs] Job #{job['id']} failed: {e}")
            finally:
                with self._lock:
                    self.current_job_id = None
