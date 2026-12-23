"""Coverage round-12 HIGH gaps: upload guards, model-switch rollback, settings
persistence across restart, watcher enqueue/dirty paths, tombstone vs re-index,
boot catch-up scan."""
import importlib
import struct
import sys
import time
import zlib
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from conftest import make_image


def _boot(monkeypatch, tmp_path, data_dir_name="index_data"):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_MODEL", "clip-ViT-L-14")  # fresh data dir defaults to no model now; tests boot with one
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / data_dir_name))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    import main
    importlib.reload(main)
    return main


def _client(main, host="127.0.0.1:8000"):
    from fastapi.testclient import TestClient
    return TestClient(main.app, headers={"Host": host})


@pytest.fixture()
def dev(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path)
    with _client(main) as c:
        yield c, main, tmp_path
    if main.queue:
        main.queue.stop()


def _auth(main):
    return {"Authorization": f"Bearer {main.TOKEN}"}


def _wait_job(c, h, job_id, timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        j = next((x for x in jobs if x["id"] == job_id), None)
        if j and j["status"] in ("done", "failed", "cancelled"):
            return j
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def _index_folder(c, h, main, folder):
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200, r.text
    return _wait_job(c, h, r.json()["job_id"])


# ------------------------------------------------------------- upload guards

def _bomb_png() -> bytes:
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", 100_000, 100_000, 8, 2, 0, 0, 0)  # 10^10 px >> 2*60M cap
    return sig + struct.pack(">I", 13) + b"IHDR" + ihdr + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr))


def test_search_image_upload_guards(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    # not indexed yet -> 400 before any decode
    r = c.post("/api/search-image", files={"file": ("q.png", b"x", "image/png")}, headers=h)
    assert r.status_code == 400 and "indexed" in r.json()["detail"].lower()
    # index one file so the endpoint is reachable, then exercise the guards
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    # empty upload -> 400
    r = c.post("/api/search-image", files={"file": ("e.png", b"", "image/png")}, headers=h)
    assert r.status_code == 400
    # over 25 MB -> 413
    r = c.post("/api/search-image", files={"file": ("big.png", b"x" * (25 * 1024 * 1024 + 1), "image/png")}, headers=h)
    assert r.status_code == 413
    # decompression bomb header -> 400, not a 500/OOM
    r = c.post("/api/search-image", files={"file": ("bomb.png", _bomb_png(), "image/png")}, headers=h)
    assert r.status_code == 400
    # top_k out of range -> 422 from query validation
    r = c.post("/api/search-image?top_k=0", files={"file": ("q.png", b"x", "image/png")}, headers=h)
    assert r.status_code == 422


# ------------------------------------------------------------- model switch rollback

def test_model_switch_failure_rolls_back_settings_and_keeps_index(dev, monkeypatch, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    make_image(folder / "b.jpg")
    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    before = main.db.count_files()
    assert before == 2
    old_model = main.settings_mod.load_all(main.db)["model"]

    def boom(*a, **k):
        raise RuntimeError("simulated model load failure")

    # fake-model mode skips the download, so fail at the load seam instead
    monkeypatch.setattr(main.indexer, "set_model", boom)
    r = c.post("/api/model", json={"model": "clip-ViT-B-32"}, headers=h)
    assert r.status_code == 200
    job = _wait_job(c, h, r.json()["job_id"])
    assert job["status"] == "failed"
    settings = c.get("/api/settings", headers=h).json()
    assert settings["model"] == old_model, "failed switch must roll the persisted model back"
    assert main.db.count_files() == before, "failed switch must not wipe the index"


# ------------------------------------------------------------- settings persistence

def test_settings_persist_across_restart(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path)
    with _client(main) as c:
        h = _auth(main)
        r = c.put("/api/settings", json={"settings": {"search_top_k": 500, "auto_watch": False, "onboarded": True}}, headers=h)
        assert r.status_code == 200, r.text
    if main.queue:
        main.queue.stop()
    # "restart": same data dir, fresh module
    main2 = _boot(monkeypatch, tmp_path)
    with _client(main2) as c:
        h = _auth(main2)
        s = c.get("/api/settings", headers=h).json()
        assert s["search_top_k"] == 500
        assert s["auto_watch"] is False
        assert s["onboarded"] is True
        # corrupt stored value falls back to the default without error
        main2.db.set_setting("search_top_k", '"not-a-number"')
        s2 = c.get("/api/settings", headers=h).json()
        assert s2["search_top_k"] == main2.settings_mod.DEFAULTS["search_top_k"]
    if main2.queue:
        main2.queue.stop()


# ------------------------------------------------------------- watcher

def test_watcher_enqueue_dirty_and_outside_root(indexer, queue, tmp_path):
    from watcher import FolderWatcher, FolderWatchHandler

    w = FolderWatcher(indexer, queue=queue)
    root = str(tmp_path)
    w.watches[root] = object()  # pretend the root is watched
    try:
        # an event inside the root schedules a debounce timer
        handler = FolderWatchHandler(on_change=w._trigger_index, supported_formats={".jpg"})

        class E:
            def __init__(self, src, is_dir=False):
                self.src_path = src
                self.is_directory = is_dir

        handler.on_created(E(str(tmp_path / "a.jpg")))
        assert root in w._timers, "event inside a watched root must arm the debounce"
        w._flush(root)
        jobs = queue.db.list_jobs(20)
        assert any(j["type"] == "index_folder" and j["payload"]["folder_path"] == root for j in jobs)

        # events outside every watched root are ignored
        n_before = len(queue.db.list_jobs(50))
        handler.on_created(E("/definitely/not/watched/b.jpg"))
        assert len(w._timers) == 0
        assert len(queue.db.list_jobs(50)) == n_before

        # flush_dirty re-enqueues only when no job is pending for the root
        with w._debounce_lock:
            w._dirty.add(root)
        w.flush_dirty()  # a job IS pending now -> no duplicate
        pend = [j for j in queue.db.list_jobs(50)
                if j["type"] == "index_folder" and j["status"] in ("pending", "running")
                and j["payload"]["folder_path"] == root]
        assert len(pend) == 1
        queue.db.cancel_pending_or_running()  # clear pending
        with w._debounce_lock:
            w._dirty.add(root)
        w.flush_dirty()
        pend = [j for j in queue.db.list_jobs(50)
                if j["type"] == "index_folder" and j["status"] in ("pending", "running")
                and j["payload"]["folder_path"] == root]
        assert len(pend) == 1, "dirty root re-enqueued after the previous job left the queue"

        # unwatched root: flush must not enqueue (no resurrection after remove)
        w.watches.clear()
        n_before = len(queue.db.list_jobs(50))
        w._flush(root)
        assert len(queue.db.list_jobs(50)) == n_before
    finally:
        with w._debounce_lock:
            for t in w._timers.values():
                t.cancel()
            w._timers.clear()


# ------------------------------------------------------------- tombstone vs re-index

def test_remove_file_tombstone_survives_reindex(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    a = make_image(folder / "a.jpg")
    make_image(folder / "b.jpg")
    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    assert c.get("/api/files", headers=h).json()["total"] == 2

    r = c.post("/api/remove-file", json={"path": str(a)}, headers=h)
    assert r.status_code == 200
    assert c.get("/api/files", headers=h).json()["total"] == 1

    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    page = c.get("/api/files", headers=h).json()
    assert page["total"] == 1, "re-indexing must not resurrect a tombstoned file"
    assert c.get("/image", params={"path": str(a)}, headers=h).status_code == 404


# ------------------------------------------------------------- boot catch-up

def test_boot_enqueues_catchup_scan_for_registered_folders(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path)
    with _client(main) as c:
        h = _auth(main)
        folder = tmp_path / "photos"
        folder.mkdir()
        make_image(folder / "a.jpg")
        job = _index_folder(c, h, main, folder)
        assert job["status"] == "done"
        assert str(folder) in [str(Path(f).resolve()) for f in main.indexer.indexed_folders]
    if main.queue:
        main.queue.stop()
    # restart with the same data dir: a catch-up scan must be enqueued
    main2 = _boot(monkeypatch, tmp_path)
    with _client(main2) as c:
        h = _auth(main2)
        jobs = c.get("/api/jobs", headers=h).json()
        catchup = [j for j in jobs if j["type"] == "index_folder"
                   and j["payload"].get("folder_path") == str(folder.resolve())
                   and j["status"] in ("pending", "running")]
        assert catchup, "boot must enqueue a catch-up scan for registered folders"
    if main2.queue:
        main2.queue.stop()


def test_removed_file_readded_when_it_changes_on_disk(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    a = make_image(folder / "a.jpg")
    make_image(folder / "b.jpg")
    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    assert c.post("/api/remove-file", json={"path": str(a)}, headers=h).status_code == 200
    assert c.get("/api/files", headers=h).json()["total"] == 1
    # still out after a no-op re-scan
    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    assert c.get("/api/files", headers=h).json()["total"] == 1
    # but if the file changes on disk, it is indexed again
    import os
    time.sleep(0.05)
    make_image(folder / "a.jpg", color=(10, 200, 10))
    os.utime(a, (time.time() + 5, time.time() + 5))
    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    assert c.get("/api/files", headers=h).json()["total"] == 2


def test_remove_folder_clears_removed_markers(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    a = make_image(folder / "a.jpg")
    job = _index_folder(c, h, main, folder)
    assert job["status"] == "done"
    assert c.post("/api/remove-file", json={"path": str(a)}, headers=h).status_code == 200
    assert main.db.removed_path_mtime(str(a)) is not None
    r = c.post("/api/remove-folder", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200
    job = _wait_job(c, h, r.json()["job_id"])
    assert job["status"] == "done"
    assert main.db.removed_path_mtime(str(a)) is None
