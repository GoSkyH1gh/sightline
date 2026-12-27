"""Regression tests for folder-removal resurrection races: a queued removal
must win over index catch-up scans, watcher re-arming and model switches."""
import importlib
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from conftest import make_image


def _boot(monkeypatch, tmp_path):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_MODEL", "clip-ViT-L-14")
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    import main
    importlib.reload(main)
    return main


def _client(main, host="127.0.0.1:8000"):
    from fastapi.testclient import TestClient
    return TestClient(main.app, headers={"Host": host})


def _auth(main):
    return {"Authorization": f"Bearer {main.TOKEN}"}


def _wait_job(c, h, job_id, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        j = next((x for x in jobs if x["id"] == job_id), None)
        if j and j["status"] in ("done", "failed", "cancelled"):
            return j
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def _wait_idle(c, h, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        if not any(j["status"] in ("pending", "running") for j in jobs):
            return jobs
        time.sleep(0.05)
    raise AssertionError("queue did not go idle")


def _index_folder(c, h, folder):
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200, r.text
    return _wait_job(c, h, r.json()["job_id"])


def test_index_folder_skips_folder_pending_removal(db, queue, indexer, photo_folder):
    folder = str(photo_folder.resolve())
    db.add_folder(folder)
    job_id, created = queue.enqueue("remove_folder", {"folder_path": folder})
    assert created and job_id
    assert db.has_pending_job("remove_folder", "folder_path", folder)

    removed = indexer.index_folder(folder, queue=queue)

    assert removed == 0
    assert db.count_files() == 0, "indexing must not resurrect a folder whose removal is queued"


def test_watcher_start_and_resume_skip_pending_removal(db, queue, indexer, photo_folder, tmp_path, monkeypatch):
    from watcher import FolderWatcher

    other = tmp_path / "other"
    make_image(other / "other.jpg")
    a_str = str(photo_folder.resolve())
    b_str = str(other.resolve())
    db.add_folder(a_str)
    db.add_folder(b_str)
    queue.enqueue("remove_folder", {"folder_path": a_str})

    w = FolderWatcher(indexer, queue=queue)
    monkeypatch.setattr(w.observer, "start", lambda: None)
    monkeypatch.setattr(w.observer, "schedule", lambda handler, path, recursive=True: object())
    monkeypatch.setattr(w.observer, "unschedule", lambda watch: None)

    w.start()
    assert b_str in w.watches
    assert a_str not in w.watches, "boot watcher must not re-watch a folder being removed"

    w.watches.clear()
    w.resume_all()
    assert b_str in w.watches
    assert a_str not in w.watches, "auto-watch resume must not re-watch a folder being removed"


def test_switch_model_skips_folder_pending_removal(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path)
    with _client(main) as c:
        h = _auth(main)
        folder_a = tmp_path / "a"
        folder_b = tmp_path / "b"
        make_image(folder_a / "a1.jpg")
        make_image(folder_b / "b1.jpg")
        _index_folder(c, h, folder_a)
        _index_folder(c, h, folder_b)
        a_str = str(folder_a.resolve())
        b_str = str(folder_b.resolve())
        initial_a_jobs = [
            j["id"] for j in c.get("/api/jobs", headers=h).json()
            if j["type"] == "index_folder" and j["payload"].get("folder_path") == a_str
        ]
        assert len(initial_a_jobs) == 1

        entered = threading.Event()
        release = threading.Event()
        orig_set_model = main.indexer.set_model

        def blocking_set_model(m):
            orig_set_model(m)
            entered.set()
            release.wait(timeout=10)

        monkeypatch.setattr(main.indexer, "set_model", blocking_set_model)

        r = c.post("/api/model", json={"model": "clip-ViT-B-16"}, headers=h)
        assert r.status_code == 200, r.text
        switch_id = r.json()["job_id"]
        assert entered.wait(timeout=10)

        # removal queued while the switch job is still running, before it
        # walks the registered folders and re-enqueues index jobs
        rr = c.post("/api/remove-folder", json={"folder_path": a_str}, headers=h)
        assert rr.status_code == 200, rr.text
        remove_id = rr.json()["job_id"]

        release.set()
        assert _wait_job(c, h, switch_id)["status"] == "done"
        assert _wait_job(c, h, remove_id)["status"] == "done"
        jobs = _wait_idle(c, h)

        a_index_jobs = [
            j["id"] for j in jobs
            if j["type"] == "index_folder" and j["payload"].get("folder_path") == a_str
        ]
        assert a_index_jobs == initial_a_jobs, "switch_model must not re-index a folder being removed"
        assert a_str not in main.db.list_folders()
        assert b_str in main.db.list_folders()
        assert main.db.get_file_by_path(str((folder_a / "a1.jpg").resolve())) is None
        assert main.db.get_file_by_path(str((folder_b / "b1.jpg").resolve())) is not None
        assert a_str not in main.watcher.watches


def test_boot_catchup_and_watcher_skip_folder_pending_removal(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path)
    with _client(main) as c:
        h = _auth(main)
        folder_a = tmp_path / "a"
        folder_b = tmp_path / "b"
        make_image(folder_a / "a1.jpg")
        make_image(folder_b / "b1.jpg")
        _index_folder(c, h, folder_a)
        _index_folder(c, h, folder_b)
    if main.queue:
        main.queue.stop()
    a_str = str(folder_a.resolve())
    b_str = str(folder_b.resolve())
    # a removal queued just before quitting stays pending in the saved queue
    main.db.enqueue_job("remove_folder", {"folder_path": a_str})

    main2 = _boot(monkeypatch, tmp_path)
    # keep the worker from draining the queue so boot's catch-up decision is observable
    monkeypatch.setattr(main2.JobQueue, "start", lambda self: None)
    with _client(main2) as c:
        h = _auth(main2)
        jobs = c.get("/api/jobs", headers=h).json()
        catchup = [
            j["payload"]["folder_path"] for j in jobs
            if j["type"] == "index_folder" and j["status"] == "pending"
        ]
        assert b_str in catchup
        assert a_str not in catchup, "boot catch-up must not enqueue an index for a folder being removed"
        assert b_str in main2.watcher.watches
        assert a_str not in main2.watcher.watches


def test_readd_cancels_pending_removal_before_enqueueing_index(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path)
    with _client(main) as c:
        h = _auth(main)
        folder_a = tmp_path / "a"
        make_image(folder_a / "a1.jpg")
        _index_folder(c, h, folder_a)
        a_str = str(folder_a.resolve())

        # hold the worker so the queued removal is still pending when /index runs
        main.queue.stop()
        remove_id, created = main.queue.enqueue("remove_folder", {"folder_path": a_str})
        assert created
        assert main.db.has_pending_job("remove_folder", "folder_path", a_str)

        r = c.post("/index", json={"folder_path": a_str}, headers=h)
        assert r.status_code == 200, r.text
        assert r.json()["status"] == "accepted"
        jobs = c.get("/api/jobs", headers=h).json()
        removal = next(j for j in jobs if j["id"] == remove_id)
        assert removal["status"] == "cancelled", "re-adding must cancel the pending removal"
        assert not main.db.has_pending_job("remove_folder", "folder_path", a_str)
        pending_index = [
            j for j in jobs
            if j["type"] == "index_folder"
            and j["payload"].get("folder_path") == a_str
            and j["status"] == "pending"
        ]
        assert pending_index, "the re-added folder must be queued for indexing"
