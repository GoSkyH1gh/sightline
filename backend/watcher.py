"""Folder watcher. File-system events enqueue indexing jobs on the persistent
queue (trailing-edge coalesced per watched root) instead of indexing inline on
the watcher thread, so the API stays responsive and bursts of changes don't
stack up -- and files created inside the debounce window are never missed."""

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
        if not event.is_directory:
            self._handle_event(event.src_path)

    def on_created(self, event):
        if not event.is_directory:
            self._handle_event(event.src_path)

    def on_deleted(self, event):
        if not event.is_directory:
            self._handle_event(event.src_path)

    def on_moved(self, event):
        if not event.is_directory:
            self._handle_event(event.dest_path)
            self._handle_event(event.src_path)

    def _handle_event(self, path_str: str):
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

    def start(self):
        self.observer.start()
        for folder in self.indexer.indexed_folders:
            self.add_watch(folder)

    def stop(self):
        with self._debounce_lock:
            for t in self._timers.values():
                t.cancel()
            self._timers.clear()
        self.observer.stop()
        self.observer.join()

    def add_watch(self, folder_path: str):
        path = Path(folder_path).resolve()
        if not path.exists() or str(path) in self.watches:
            return
        handler = FolderWatchHandler(
            on_change=self._trigger_index,
            supported_formats=self.indexer.SUPPORTED_FORMATS,
        )
        self.watches[str(path)] = self.observer.schedule(handler, str(path), recursive=True)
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
            self.add_watch(folder)
        print(f"[watcher] Auto-watch resumed on {len(self.watches)} folders")

    def remove_watch(self, folder_path: str):
        path = str(Path(folder_path).resolve())
        if path in self.watches:
            try:
                self.observer.unschedule(self.watches[path])
                del self.watches[path]
                print(f"[watcher] Stopped watching: {path}")
            except Exception as e:
                print(f"[watcher] Failed to stop watch for {path}: {e}")

    def _trigger_index(self, folder_path: Path):
        root = folder_path
        # Walk up to the indexed root folder so the job covers the whole tree
        for watched in self.indexer.indexed_folders:
            p = Path(watched)
            if root == p or p in root.parents:
                root = p
                break
        self._schedule(str(root))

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
        with self._debounce_lock:
            self._timers.pop(folder_str, None)
        if self.queue is None:
            print(f"[watcher] Change in {folder_str} (no queue attached, skipping)")
            return
        if self.queue.db.has_pending_job("index_folder", "folder_path", folder_str):
            return  # a job is already queued/running for this root
        print(f"[watcher] Change detected in {folder_str}, enqueueing re-index")
        self.queue.enqueue("index_folder", {"folder_path": folder_str})
