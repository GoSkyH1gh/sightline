"""Persistent background job queue.

Jobs are stored in SQLite so an interrupted run (app quit, crash, restart)
resumes automatically: at startup anything still 'running' is reset to
'pending' and a single worker thread drains the queue FIFO.
"""

import json
import sqlite3
import threading
import time
import traceback
from typing import Callable, Optional

from db import Database, utcnow
from indexer import JobCancelled


def _friendly_error(e: Exception) -> str:
    """Job errors are shown in the UI (titlebar popover, model cards) — never
    ship raw exception text (paths, URLs, tracebacks); those stay in the log."""
    try:
        from model_store import DownloadCancelled
        if isinstance(e, DownloadCancelled):
            return "The download was cancelled."
    except ImportError:
        pass
    if isinstance(e, sqlite3.OperationalError):
        m = str(e).lower()
        if "full" in m:
            return "Not enough disk space in the data folder. Free some space, then retry the job."
        if "readonly" in m or "read-only" in m:
            return "The data folder is read-only. Fix its permissions, then retry the job."
        if "i/o" in m:
            return "The data folder couldn't be read or written. Check the disk, then retry the job."
    if isinstance(e, PermissionError):
        return "A file couldn't be read (permission denied). Check the folder's permissions."
    if isinstance(e, FileNotFoundError):
        return "A file or folder disappeared while it was being processed."
    if isinstance(e, OSError):
        return "A file or folder couldn't be accessed. Check it's still available."
    return "The job failed. Details are in the app log."


class JobQueue:
    # job types where a second enqueue for the same payload is a no-op
    DEDUPE_TYPES = {"index_folder", "remove_folder", "switch_model", "download_model", "compact"}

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
        # called on the worker thread after every job finishes (watcher uses it
        # to re-enqueue folders that changed while their job was running)
        self.on_finished: Optional[Callable[[], None]] = None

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
        self._cancel_requested = True  # a running job aborts at its next checkpoint
        self._wake.set()
        self._resume.set()
        # unpause any running job so it doesn't block in wait_if_paused forever
        try:
            self.db.execute(
                "UPDATE jobs SET phase = 'running', updated_at = ? WHERE status = 'running' AND phase = 'paused'",
                (utcnow(),),
            )
        except Exception:
            pass
        if self._thread:
            self._thread.join(timeout=10)

    # --- public API -----------------------------------------------------------

    def enqueue(self, type_: str, payload: dict) -> tuple[int, bool]:
        """Enqueue a job; returns (job_id, created). For DEDUPE_TYPES an identical
        pending/running job is a no-op (atomic in db.enqueue_job_dedup)."""
        if type_ == "index_folder":
            # normalize the payload so an API enqueue (with ocr flag) and a
            # watcher enqueue (without) dedup against each other instead of
            # stacking two full re-scans of the same folder; a missing flag
            # resolves to the same ocr_default setting the indexer would use
            ocr = payload.get("ocr")
            if ocr is None:
                ocr = self.db.get_setting("ocr_default", True)
            payload = {"folder_path": payload["folder_path"], "ocr": bool(ocr)}
        if type_ in self.DEDUPE_TYPES:
            job_id, created = self.db.enqueue_job_dedup(type_, payload)
        else:
            job_id = self.db.enqueue_job(type_, payload)
            created = True
        if created:
            print(f"[jobs] Enqueued job #{job_id} ({type_})")
        self._wake.set()
        return job_id, created

    def request_cancel(self, job_id: Optional[int] = None) -> int:
        """Cancel the running job (and optionally a specific one)."""
        # DB first: once _cancel_requested is visible the row must already be
        # 'cancelled' — replica readers don't take the db lock, so flag-first
        # would let the worker finish the job as 'done' over the cancel
        n = self.db.cancel_pending_or_running(job_id)
        with self._lock:
            if job_id is None or job_id == self.current_job_id:
                self._cancel_requested = True
        self._resume.set()  # wake any paused waiter so it sees the cancel
        return n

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
            # the resume endpoint sets this event; the timeout is only a
            # safety net for direct db.resume_job callers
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
                 total: Optional[int] = None, processed: Optional[int] = None,
                 args: Optional[dict] = None) -> None:
        fields = {}
        if phase is not None:
            fields["phase"] = phase
        if args is not None:
            # structured detail for composed phases — the UI renders from
            # these args, never by parsing English out of the phase string
            fields["phase_args"] = json.dumps(args)
        if total is not None:
            fields["total"] = total
        if processed is not None:
            fields["processed"] = processed
        if fields:
            self.db.update_job(job_id, **fields)

    def _safe_finish(self, job_id: int, status: str, **kw) -> bool:
        """Persist a job finish. A failed write (disk full, read-only DB) must
        never kill the worker thread — the row is recovered at next boot."""
        try:
            return self.db.finish_job_if_running(job_id, status, **kw)
        except Exception as e:
            print(f"[jobs] could not persist finish of job #{job_id} as {status}: {e}")
            return False

    def _run(self) -> None:
        while not self._stop:
            try:
                job = self.db.claim_next_job()
            except Exception as e:
                print(f"[jobs] claim failed: {e}")
                time.sleep(1.0)
                continue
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
                try:
                    payload = json.loads(payload)
                except ValueError:
                    payload = {}
            handler = self.handlers.get(job["type"])
            try:
                if handler is None:
                    raise ValueError(f"No handler for job type {job['type']}")
                # Re-check cancellation (a cancel may have landed between claim and start)
                fresh = self.db.query_one("SELECT status FROM jobs WHERE id = ?", (job["id"],))
                if fresh and fresh["status"] == "cancelled":
                    continue
                handler(payload, self)
                cur = self.db.query_one("SELECT phase FROM jobs WHERE id = ?", (job["id"],))
                # conditional finish: a cancel landing between handler-return and
                # here must not be overwritten with 'done'/'failed'
                if self._safe_finish(job["id"], "done", phase=(cur["phase"] if cur and cur["phase"] else None)):
                    print(f"[jobs] Job #{job['id']} done")
            except JobCancelled:
                # epoch bump (reset/switch) or explicit cancel: not a failure
                self._safe_finish(job["id"], "cancelled")
                print(f"[jobs] Job #{job['id']} cancelled")
            except Exception as e:
                traceback.print_exc()  # full detail stays in the log
                self._safe_finish(job["id"], "failed", error=_friendly_error(e))
                print(f"[jobs] Job #{job['id']} failed: {e}")
            finally:
                with self._lock:
                    self.current_job_id = None
                if self.on_finished is not None:
                    try:
                        self.on_finished()
                    except Exception:
                        pass
