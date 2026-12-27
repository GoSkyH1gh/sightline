"""Folder watcher. File-system events enqueue indexing jobs on the persistent
queue (trailing-edge coalesced per watched root) instead of indexing inline on
the watcher thread, so the API stays responsive and bursts of changes don't
stack up -- and files created inside the debounce window are never missed."""

import os
import threading
import time
from pathlib import Path
from typing import Callable, Optional

from watchdog.observers import Observer
from watchdog.events import FileSystemEventHandler


class FolderWatchHandler(FileSystemEventHandler):
    """Forwards every supported event immediately; debounce lives in the watcher."""

    def __init__(self, on_change: Callable[[Path], None], supported_formats: set):
        self.on_change = on_change
        self.supported_formats = supported_formats

    def on_modified(self, event):
        self._handle_event(event.src_path, event.is_directory)

    def on_created(self, event):
        self._handle_event(event.src_path, event.is_directory)

    def on_deleted(self, event):
        self._handle_event(event.src_path, event.is_directory)

    def on_moved(self, event):
        # directory moves must re-enqueue too: inotify/FSEvents only report the
        # dir event itself, so a whole subtree move would otherwise be missed
        self._handle_event(event.dest_path, event.is_directory)
        self._handle_event(event.src_path, event.is_directory)

    def _handle_event(self, path_str: str, is_directory: bool = False):
        if is_directory:
            self.on_change(Path(path_str))
            return
        path = Path(path_str)
        if path.suffix.lower() in self.supported_formats:
            self.on_change(path.parent)


class FolderWatcher:
    DEBOUNCE_SECONDS = 2.0

    def __init__(self, indexer, queue=None):
        self.indexer = indexer
        self.queue = queue
        self.observer = Observer()
        self.watches: dict[str, object] = {}
        self._timers: dict[str, threading.Timer] = {}
        self._debounce_lock = threading.Lock()
        # roots that changed while an index job for them was already running;
        # re-enqueued by flush_dirty() when the job finishes (its disk scan
        # happened before those changes, so they would otherwise be lost)
        self._dirty: set[str] = set()

    def start(self):
        self.observer.start()
        # honor the auto_watch setting across restarts: with it off, folders are
        # only scanned when the user (re-)indexes them manually
        auto = True
        try:
            auto = bool(self.indexer.db.get_setting("auto_watch", True))
        except Exception:
            pass
        if auto:
            for folder in self.indexer.indexed_folders:
                if self._pending_removal(folder):
                    continue
                self.add_watch(folder)

    def stop(self):
        with self._debounce_lock:
            for t in self._timers.values():
                t.cancel()
            self._timers.clear()
        self.observer.stop()
        self.observer.join()

    def _pending_removal(self, folder_path: str) -> bool:
        """True when a remove_folder job for this root is still queued or running."""
        try:
            return self.indexer.db.has_pending_job("remove_folder", "folder_path", folder_path)
        except Exception:
            return False

    def add_watch(self, folder_path: str):
        path = Path(folder_path).resolve()
        with self._debounce_lock:
            if self._pending_removal(str(path)):
                return
            if not path.exists() or str(path) in self.watches:
                return
            handler = FolderWatchHandler(
                on_change=self._trigger_index,
                supported_formats=self.indexer.SUPPORTED_FORMATS,
            )
            try:
                self.watches[str(path)] = self.observer.schedule(handler, str(path), recursive=True)
            except OSError:
                # the root vanished between exists() and schedule (TOCTOU): the
                # next scan cleans up its rows; don't fail the /index call
                print(f"[watcher] could not watch {path} (vanished?); indexing still queued")
                return
        print(f"[watcher] Now watching: {path}")

    def pause_all(self):
        """Unschedule every watch (auto-watch turned off in settings)."""
        for path, watch in list(self.watches.items()):
            try:
                self.observer.unschedule(watch)
            except Exception:
                pass
        self.watches.clear()
        print("[watcher] Auto-watch paused")

    def resume_all(self):
        for folder in self.indexer.indexed_folders:
            if self._pending_removal(folder):
                continue
            self.add_watch(folder)
        print(f"[watcher] Auto-watch resumed on {len(self.watches)} folders")

    def remove_watch(self, folder_path: str):
        path = str(Path(folder_path).resolve())
        with self._debounce_lock:
            if path in self.watches:
                try:
                    self.observer.unschedule(self.watches[path])
                    del self.watches[path]
                    print(f"[watcher] Stopped watching: {path}")
                except Exception as e:
                    print(f"[watcher] Failed to stop watch for {path}: {e}")

    def _trigger_index(self, folder_path: Path):
        # Walk up to the watched root so the job covers the whole tree. Events
        # outside every watched root (e.g. a file moved OUT of an indexed
        # folder) are ignored -- they must not index arbitrary directories.
        # Uses the in-memory watch list, not a DB query per event.
        target = os.path.normcase(str(folder_path))
        root = None
        # snapshot under the lock: add/remove_watch run on API threads and a
        # mutation mid-iteration would drop the event
        with self._debounce_lock:
            watched_list = list(self.watches)
        for watched in watched_list:
            w = os.path.normcase(watched)
            if target == w or target.startswith(w + os.sep):
                root = watched
                break
        if root is None:
            return
        self._schedule(root)

    def _schedule(self, folder_str: str):
        """Trailing-edge debounce per root: every event re-arms the timer, so a
        sync touching thousands of files enqueues exactly one job 2 s after the
        last event -- never dropping events that arrive inside the window."""
        with self._debounce_lock:
            old = self._timers.pop(folder_str, None)
            if old is not None:
                old.cancel()
            t = threading.Timer(self.DEBOUNCE_SECONDS, self._flush, args=(folder_str,))
            t.daemon = True
            self._timers[folder_str] = t
            t.start()

    def _flush(self, folder_str: str):
        # one critical section for cancel + check + enqueue: remove_watch takes
        # the same lock, so a folder removed mid-flush can never be re-indexed
        # (lock order _debounce_lock -> db.lock, consistent everywhere)
        with self._debounce_lock:
            popped = self._timers.pop(folder_str, None)
            if popped is not None:
                popped.cancel()  # don't leave a replacement timer armed (double flush)
            if folder_str not in self.watches:
                # the watch was removed while this debounce timer was pending; the
                # root must not be re-indexed (or resurrected) after removal
                return
            if self.queue is None:
                print(f"[watcher] Change in {folder_str} (no queue attached, skipping)")
                return
            # enqueue first: the dedup is atomic under the db lock, so a change
            # landing exactly as a job is claimed can't be dropped. If a job is
            # already queued/running for this root, its scan may have happened
            # before this change, so mark the root dirty and re-check when the job
            # finishes instead.
            _, created = self.queue.enqueue("index_folder", {"folder_path": folder_str})
            if not created:
                self._dirty.add(folder_str)
                return
        print(f"[watcher] Change detected in {folder_str}, enqueueing re-index")

    def flush_dirty(self):
        """Called by the job queue after a job finishes: re-enqueue roots that
        changed while their index job was running."""
        with self._debounce_lock:
            pending = sorted(self._dirty)
            self._dirty.clear()
        for root in pending:
            with self._debounce_lock:
                still_watched = root in self.watches
            if not still_watched:
                continue
            if self.queue is not None and not self.queue.db.has_pending_job(
                "index_folder", "folder_path", root
            ):
                print(f"[watcher] Changes landed during a running job; re-indexing {root}")
                self.queue.enqueue("index_folder", {"folder_path": root})
