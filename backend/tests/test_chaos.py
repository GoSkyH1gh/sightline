"""Round-13 chaos/durability regression tests: crash-atomic tombstone+delete,
boot fallback when the configured model is unavailable, mid-index remove not
resurrected, remove-folder cancelling pending index jobs, add/remove folder
races, concurrent hardware-cache writes, efSearch restore."""
import asyncio
import importlib
import json
import sys
import threading
import time
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from conftest import make_image
from indexer import ImageIndexer
from testing import FakeModel


# ------------------------------------------------------------- A1: crash atomicity

def test_reconcile_drops_rows_with_tombstoned_vectors(indexer, db, photo_folder, model, data_dir):
    """Kill between tombstone commit and row delete: the row must be dropped on
    the next boot's reconcile (tombstoned ids are still in the FAISS id map, so
    db_ids - index_ids alone doesn't see them)."""
    indexer.index_folder(photo_folder, None, None)
    target = str(photo_folder / "red1.jpg")
    row = db.get_file_by_path(target)
    assert row is not None
    # simulate the crash: tombstone committed, row delete never happened
    db.executemany("INSERT OR IGNORE INTO vector_tombstones(id) VALUES (?)", [(row["id"],)])
    indexer2 = ImageIndexer(model, db, index_dir=str(data_dir), use_ocr=False)
    assert indexer2.tombstones == {row["id"]}
    assert db.get_file_by_path(target) is None
    assert db.get_file_by_path(str(photo_folder / "blue1.png")) is not None


def test_delete_file_ids_rollback_keeps_rows(db, indexer, photo_folder):
    """delete_file_ids(commit=False) inside a transaction must roll back with it."""
    indexer.index_folder(photo_folder, None, None)
    ids = [r["id"] for r in db.query("SELECT id FROM files")]
    assert ids
    with pytest.raises(RuntimeError):
        with db.transaction():
            db.delete_file_ids(ids, commit=False)
            raise RuntimeError("simulated kill mid-delete")
    assert [r["id"] for r in db.query("SELECT id FROM files")] == ids


# ------------------------------------------------------------- B1: mid-index remove

def test_batch_commit_skips_file_removed_mid_index(indexer, db, photo_folder, monkeypatch):
    """A remove-from-index landing between planning and the batch commit must
    not be resurrected by the batch insert."""
    import os
    target = str(photo_folder / "red1.jpg")
    real_progress = indexer._progress

    def hooked_progress(job_id, **kw):
        if kw.get("phase") == "embedding":
            # the "embedding" progress fires after planning, before the batch
            # commit: this is where remove-file lands in the race window
            db.add_removed_path(target, os.path.getmtime(target))
        return real_progress(job_id, **kw)

    monkeypatch.setattr(indexer, "_progress", hooked_progress)
    indexer.index_folder(photo_folder, None, None)
    assert db.get_file_by_path(target) is None
    assert db.removed_path_mtime(target) is not None
    assert db.get_file_by_path(str(photo_folder / "blue1.png")) is not None


# ------------------------------------------------------------- B2/B3: folder races

def test_remove_folder_api_cancels_pending_index_and_404s_unknown(
        db, queue, indexer, photo_folder, monkeypatch, tmp_path):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    import main
    importlib.reload(main)
    monkeypatch.setattr(main, "db", db)
    monkeypatch.setattr(main, "queue", queue)
    monkeypatch.setattr(main, "indexer", indexer)
    monkeypatch.setattr(main, "watcher", None)

    folder_str = str(photo_folder)
    # what /index does now: register the folder row immediately, then enqueue
    db.add_folder(folder_str)
    queue.enqueue("index_folder", {"folder_path": folder_str})
    assert db.has_pending_job("index_folder", "folder_path", folder_str)

    resp = asyncio.run(main.remove_folder_api(main.IndexRequest(folder_path=folder_str)))
    assert resp["status"] == "accepted"
    # the pending index job must be cancelled, or the folder would be
    # re-indexed right after the removal runs
    assert not db.has_pending_job("index_folder", "folder_path", folder_str)
    jobs = db.list_jobs(20)
    idx_job = next(j for j in jobs if j["type"] == "index_folder")
    assert idx_job["status"] == "cancelled"

    # an unknown folder still 404s
    with pytest.raises(main.HTTPException) as ei:
        asyncio.run(main.remove_folder_api(
            main.IndexRequest(folder_path=str(tmp_path / "never-added"))))
    assert ei.value.status_code == 404


@pytest.fixture()
def dev(tmp_path, monkeypatch):
    main = _boot_main(monkeypatch, tmp_path)
    from fastapi.testclient import TestClient
    with TestClient(main.app) as c:
        yield c, main, tmp_path
    if main.queue:
        main.queue.stop()


def test_index_registers_folder_row_immediately(dev, tmp_path):
    c, main, _ = dev
    h = {"Authorization": f"Bearer {main.TOKEN}"}
    folder = tmp_path / "photos2"
    folder.mkdir()
    make_image(folder / "a.jpg")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200, r.text
    assert str(folder) in main.db.list_folders()


# ------------------------------------------------------------- A2: boot model fallback

def _boot_main(monkeypatch, tmp_path):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    import main
    importlib.reload(main)
    return main


def test_boot_model_falls_back_to_installed_model(monkeypatch, tmp_path, db):
    import settings as settings_mod
    main = _boot_main(monkeypatch, tmp_path)
    b16_repo = settings_mod.repo_for_id("clip-ViT-B-16")

    monkeypatch.setattr(main.model_store, "is_installed",
                        lambda d, repo: repo == b16_repo)
    def _offline(*a, **kw):
        raise RuntimeError("offline")
    monkeypatch.setattr(main.model_store, "ensure_downloaded", _offline)
    monkeypatch.setattr(main, "_load_clip_model",
                        lambda name, dev: FakeModel(name=name))

    model, name = main._load_boot_model(db, "clip-ViT-B-32", "cpu")
    assert name == "clip-ViT-B-16"
    assert model.model_name == "clip-ViT-B-16"
    # the fallback is persisted so the next boot doesn't try B-32 again
    assert settings_mod.load_all(db)["model"] == "clip-ViT-B-16"


def test_boot_model_systemexit_when_nothing_installed(monkeypatch, tmp_path, db):
    main = _boot_main(monkeypatch, tmp_path)
    monkeypatch.setattr(main.model_store, "is_installed", lambda d, repo: False)
    def _offline(*a, **kw):
        raise RuntimeError("offline")
    monkeypatch.setattr(main.model_store, "ensure_downloaded", _offline)
    with pytest.raises(SystemExit):
        main._load_boot_model(db, "clip-ViT-B-32", "cpu")


# ------------------------------------------------------------- A3: hw cache write

def test_hw_cache_concurrent_refresh_writes_valid_json(monkeypatch, tmp_path):
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("SIGHTLINE_NO_HW_CACHE", raising=False)
    import hardware
    importlib.reload(hardware)
    hw = {"cpu_cores": 8, "ram_gb": 16, "gpu": {"name": "test-gpu", "vram_gb": 8}, "directml": True}

    def slow_detect():
        time.sleep(0.2)
        return dict(hw)

    monkeypatch.setattr(hardware, "detect", slow_detect)
    threads = [threading.Thread(target=hardware.detect_cached, kwargs={"refresh": True})
               for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    data = json.loads(hardware._hw_cache_path().read_text(encoding="utf-8"))
    assert all(k in data for k in hardware._HW_KEYS)
    leftovers = [p for p in tmp_path.iterdir() if p.name.endswith(".tmp")]
    assert leftovers == []


# ------------------------------------------------------------- K: efSearch restore

def test_faiss_search_restores_efsearch(indexer, db, tmp_path):
    import faiss
    big = tmp_path / "many"
    for i in range(80):
        make_image(big / f"im{i}.jpg", color=(i % 256, 30, 30))
    indexer.index_folder(big, None, None)
    hnsw = faiss.downcast_index(indexer.index.index).hnsw  # IndexIDMap2 -> HNSW
    assert indexer.index.ntotal == 80
    assert hnsw.efSearch == 64
    q = np.zeros((1, indexer.model.embedding_dim), dtype=np.float32)
    indexer._faiss_search(q, 80)  # fetch_k = 80 -> efSearch raised to 80 during
    assert hnsw.efSearch == 64   # ...and restored afterwards
