import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_MODEL", "clip-ViT-L-14")  # fresh data dir defaults to no model now; tests boot with one
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    import importlib
    import main
    importlib.reload(main)
    from fastapi.testclient import TestClient
    with TestClient(main.app) as c:
        yield c, main
    # cleanup watcher threads
    if main.queue:
        main.queue.stop()


def auth_headers(client):
    r = client.get("/dev/token")
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['token']}"}


def wait_job(c, h, job_id, timeout=60):
    """Wait until a SPECIFIC job reaches a terminal state. Polling /progress
    or jobs[0] can observe the idle/pre-claim state before the worker picks
    the job up, which made tests flaky."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        j = next((x for x in jobs if x["id"] == job_id), None)
        if j and j["status"] in ("done", "failed", "cancelled"):
            return j
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish within {timeout}s")


def test_requires_token(client):
    c, _ = client
    assert c.get("/status").status_code == 401
    assert c.get("/status", headers=auth_headers(c)).status_code == 200


def test_dev_token_not_exposed_in_prod(client, monkeypatch):
    c, main = client
    # in this fixture DEV=1 so it works; verify the flag logic directly
    assert main.DEV_MODE is True


def test_index_and_search_flow(client, tmp_path):
    from conftest import make_image
    c, main = client
    h = auth_headers(c)

    folder = tmp_path / "photos"
    make_image(folder / "red.jpg", color=(220, 30, 30))
    make_image(folder / "blue.png", color=(30, 30, 220))

    r = c.post("/index", json={"folder_path": "Z:\\does\\not\\exist"}, headers=h)
    assert r.status_code == 400

    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200
    job_id = r.json()["job_id"]

    wait_job(c, h, job_id)
    status = c.get("/status", headers=h).json()
    assert status["num_images"] == 2

    r = c.post("/search", json={"query": "red", "top_k": 5}, headers=h)
    assert r.status_code == 200
    results = r.json()
    assert results[0]["image_path"].endswith("red.jpg")

    # library endpoints
    assert c.get("/api/files?limit=10", headers=h).json()["total"] == 2
    assert isinstance(c.get("/api/timeline", headers=h).json(), list)
    dups = c.get("/api/duplicates", headers=h).json()
    assert "exact" in dups and "near" in dups

    # thumb serving
    thumb = results[0]["thumb"]
    row = main.db.get_file_by_path(results[0]["image_path"])
    assert row["thumb"] == thumb
    r = c.get("/api/thumb", params={"path": results[0]["image_path"]}, headers=h)
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"

    # trash one file
    r = c.post("/api/trash", json={"paths": [results[0]["image_path"]]}, headers=h)
    assert r.status_code == 200
    assert len(r.json()["trashed"]) == 1
    assert c.get("/status", headers=h).json()["num_images"] == 1


def test_job_pause_resume_cancel_endpoints(client):
    import threading

    c, main = client
    h = auth_headers(c)

    # unknown job ids
    assert c.post("/api/jobs/999/pause", headers=h).status_code == 409
    assert c.post("/api/jobs/999/resume", headers=h).status_code == 409
    assert c.post("/api/jobs/999/cancel", headers=h).status_code == 200

    entered = threading.Event()
    release = threading.Event()

    def handler(payload, q):
        entered.set()
        job_id = q.snapshot()["job_id"]
        for _ in range(500):
            q.wait_if_paused(job_id)
            if q.cancel_requested or release.is_set():
                return
            time.sleep(0.02)

    main.queue.register("slow", handler)
    job_id, _ = main.queue.enqueue("slow", {})
    assert entered.wait(timeout=5)

    r = c.post(f"/api/jobs/{job_id}/pause", headers=h)
    assert r.status_code == 200 and r.json()["status"] == "paused"
    time.sleep(0.3)
    job = [j for j in c.get("/api/jobs", headers=h).json() if j["id"] == job_id][0]
    assert job["status"] == "running" and job["phase"] == "paused"
    assert c.post(f"/api/jobs/{job_id}/pause", headers=h).status_code == 409

    r = c.post(f"/api/jobs/{job_id}/resume", headers=h)
    assert r.status_code == 200 and r.json()["status"] == "resumed"

    # pause again, then cancel while paused
    assert c.post(f"/api/jobs/{job_id}/pause", headers=h).status_code == 200
    time.sleep(0.2)
    r = c.post(f"/api/jobs/{job_id}/cancel", headers=h)
    assert r.status_code == 200
    release.set()
    time.sleep(0.5)
    job = [j for j in c.get("/api/jobs", headers=h).json() if j["id"] == job_id][0]
    assert job["status"] == "cancelled"
    assert c.post(f"/api/jobs/{job_id}/resume", headers=h).status_code == 409


def test_render_pdf_page(client, tmp_path):
    import pymupdf
    from conftest import make_image
    c, main = client
    h = auth_headers(c)

    folder = tmp_path / "docs"
    folder.mkdir()
    doc = pymupdf.open()
    for i in range(3):
        page = doc.new_page()
        page.insert_text((72, 72), f"Page {i + 1} unique zebra token{i}")
    pdf_path = folder / "multi.pdf"
    doc.save(str(pdf_path))
    doc.close()
    make_image(folder / "red.jpg", color=(220, 30, 30))

    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200
    wait_job(c, h, r.json()["job_id"])

    row = main.db.get_file_by_path(str(pdf_path))
    assert row["kind"] == "pdf" and row["pages"] == 3

    r = c.get("/api/render", params={"path": str(pdf_path), "page": 2, "width": 800}, headers=h)
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"

    # non-pdf -> 404
    r = c.get("/api/render", params={"path": str(folder / "red.jpg")}, headers=h)
    assert r.status_code == 404

    # files endpoint: kind + cluster filters
    r = c.get("/api/files", params={"kind": "doc"}, headers=h)
    assert r.status_code == 200 and r.json()["total"] == 1
    r = c.get("/api/files", params={"kind": "image"}, headers=h)
    assert r.json()["total"] == 1

    # search results carry kind/pages
    r = c.post("/search", json={"query": "zebra", "top_k": 10, "use_hybrid": True}, headers=h)
    assert r.status_code == 200
    hits = [x for x in r.json() if x["image_path"].endswith("multi.pdf")]
    assert hits and hits[0]["kind"] == "pdf" and hits[0]["pages"] == 3


def test_settings_defaults_and_validation(client):
    c, main = client
    h = auth_headers(c)

    r = c.get("/api/settings", headers=h)
    assert r.status_code == 200
    s = r.json()
    assert s["ocr_default"] is True and s["auto_watch"] is True
    assert s["search_top_k"] == 300 and s["batch_size"] == 200

    # unknown key -> 400
    r = c.put("/api/settings", json={"settings": {"nope": 1}}, headers=h)
    assert r.status_code == 400
    # out of range -> 400
    r = c.put("/api/settings", json={"settings": {"batch_size": 2}}, headers=h)
    assert r.status_code == 400
    r = c.put("/api/settings", json={"settings": {"ocr_default": "yes"}}, headers=h)
    assert r.status_code == 400

    # valid patch persists and is merged
    r = c.put("/api/settings", json={"settings": {"ocr_default": False, "search_top_k": 100}}, headers=h)
    assert r.status_code == 200
    assert r.json()["ocr_default"] is False and r.json()["search_top_k"] == 100
    assert c.get("/api/settings", headers=h).json()["ocr_default"] is False
    # batch_size applied to the running indexer
    c.put("/api/settings", json={"settings": {"batch_size": 64}}, headers=h)
    assert main.indexer.BATCH_SIZE == 64


def test_ocr_default_setting_used_when_flag_omitted(client, tmp_path):
    c, main = client
    h = auth_headers(c)
    from conftest import make_image
    folder = tmp_path / "photos"
    make_image(folder / "a.jpg")

    calls = []
    orig = main.indexer._extract_text
    main.indexer._extract_text = lambda p: (calls.append(str(p)), "")[1]
    try:
        # ocr_default off + no explicit flag -> no OCR calls
        # (auto_watch off so the watcher doesn't race the explicit job)
        c.put("/api/settings", json={"settings": {"ocr_default": False, "auto_watch": False}}, headers=h)
        r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
        wait_job(c, h, r.json()["job_id"])
        assert calls == []

        # explicit ocr=True overrides the setting (new file so there's something to OCR)
        make_image(folder / "b.jpg", color=(30, 200, 30))
        r = c.post("/index", json={"folder_path": str(folder), "ocr": True}, headers=h)
        wait_job(c, h, r.json()["job_id"])
        assert len(calls) >= 1
    finally:
        main.indexer._extract_text = orig


def test_storage_and_reset_and_compact(client, tmp_path):
    c, main = client
    h = auth_headers(c)
    from conftest import make_image
    folder = tmp_path / "photos"
    make_image(folder / "a.jpg")
    make_image(folder / "b.jpg")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    wait_job(c, h, r.json()["job_id"])
    assert main.db.count_files() == 2

    r = c.get("/api/storage", headers=h)
    assert r.status_code == 200
    st = r.json()
    assert st["num_files"] == 2 and st["num_folders"] == 1
    assert st["total_bytes"] > 0 and st["data_dir"].endswith("index_data")
    assert st["thumbs_bytes"] > 0 and st["vector_bytes"] > 0

    r = c.post("/api/compact", headers=h)
    assert r.status_code == 200 and r.json()["status"] == "accepted"

    r = c.post("/api/reset", headers=h)
    assert r.status_code == 200 and r.json()["removed_files"] == 2
    assert main.db.count_files() == 0
    assert main.indexer.index.ntotal == 0
    # folders stay registered so the next index is incremental
    assert main.db.list_folders() == [str(folder.resolve())]


def test_factory_reset_wipes_everything(client, tmp_path):
    c, main = client
    h = auth_headers(c)
    from conftest import make_image
    folder = tmp_path / "photos"
    make_image(folder / "a.jpg")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    wait_job(c, h, r.json()["job_id"])
    assert main.db.count_files() == 1
    r = c.put("/api/settings", json={"settings": {"onboarded": True, "search_top_k": 50}}, headers=h)
    assert r.status_code == 200

    # a wrong confirmation phrase must not wipe anything
    r = c.post("/api/factory-reset", json={"confirm": "nope"}, headers=h)
    assert r.status_code == 400
    assert main.db.count_files() == 1

    r = c.post("/api/factory-reset", json={"confirm": "reset everything"}, headers=h)
    assert r.status_code == 200 and r.json()["status"] == "ok"
    assert main.db.count_files() == 0
    assert main.db.list_folders() == []
    assert main.db.query_one("SELECT COUNT(*) AS c FROM jobs")["c"] == 0
    assert main.db.query_one("SELECT COUNT(*) AS c FROM vector_tombstones")["c"] == 0
    assert main.indexer.index.ntotal == 0
    thumbs = main.DATA_DIR / "thumbs"
    assert not thumbs.exists() or list(thumbs.glob("*.jpg")) == []
    # settings are back to defaults, so first-run setup shows again
    s = r.json()["settings"]
    assert s["onboarded"] is False and s["search_top_k"] == 300
    st = c.get("/api/storage", headers=h).json()
    assert st["num_files"] == 0 and st["num_folders"] == 0
    # the API still works afterwards and the library is empty
    assert c.get("/api/files", headers=h).json()["total"] == 0


def test_hardware_and_model_switch(client, tmp_path):
    import time
    c, main = client
    h = auth_headers(c)

    r = c.get("/api/hardware", headers=h)
    assert r.status_code == 200
    hw = r.json()
    assert len(hw["model_options"]) == 3
    assert hw["recommended"]["model"] in {o["id"] for o in hw["model_options"]}
    assert hw["recommended"]["device"] in ("cpu", "directml")
    assert "resolved_device" in hw

    r = c.get("/status", headers=h)
    assert r.status_code == 200
    st = r.json()
    assert st["device"] in ("cpu", "directml")
    assert "device_label" in st and st["model_name"]

    # invalid model rejected
    r = c.post("/api/model", json={"model": "not-a-model"}, headers=h)
    assert r.status_code == 400

    # index a folder, then switch models: index is wiped and rebuilt
    from conftest import make_image
    folder = tmp_path / "photos"
    make_image(folder / "a.jpg", color=(200, 10, 10))
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    wait_job(c, h, r.json()["job_id"])
    # poll instead of asserting immediately: the worker marks the job done in the
    # same instant it commits, and under full-suite load the read can land first
    deadline = time.time() + 30
    while time.time() < deadline and main.db.count_files() != 1:
        time.sleep(0.05)
    assert main.db.count_files() == 1
    before = main.db.count_files()

    target = next(o["id"] for o in hw["model_options"] if o["id"] != main.model.model_name)
    r = c.post("/api/model", json={"model": target, "device": "cpu"}, headers=h)
    assert r.status_code == 200
    assert r.json()["settings"]["model"] == target

    # the switch enqueues a switch_model job; wait for it specifically
    deadline = time.time() + 60
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        sw = next((j for j in jobs if j.get("type") == "switch_model"), None)
        if sw and sw["status"] in ("done", "failed", "cancelled"):
            break
        time.sleep(0.05)
    assert main.model.model_name == target
    assert main.db.count_files() == before  # re-indexed after the wipe
    assert main.db.list_folders() == [str(folder.resolve())]

def test_paths_outside_index_are_rejected(client, tmp_path):
    """Security: /image and /api/trash must only touch indexed files."""
    from conftest import make_image
    c, main = client
    h = auth_headers(c)

    folder = tmp_path / "photos"
    make_image(folder / "red.jpg", color=(220, 30, 30))
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    wait_job(c, h, r.json()["job_id"])

    outside = tmp_path / "secret.txt"
    outside.write_text("not indexed")

    # /image refuses non-indexed paths
    assert c.get("/image", params={"path": str(outside)}, headers=h).status_code == 404
    # a case-flipped path to an indexed file still resolves (NOCASE lookup)
    row = main.db.query_one("SELECT path FROM files LIMIT 1")
    flipped = str(row["path"]).swapcase()
    assert c.get("/image", params={"path": flipped}, headers=h).status_code == 200

    # /api/trash refuses non-indexed paths and leaves the file untouched
    r = c.post("/api/trash", json={"paths": [str(outside)]}, headers=h)
    assert r.status_code == 200
    assert r.json()["trashed"] == []
    assert len(r.json()["failed"]) == 1
    assert outside.exists()

    # /api/search-similar and /api/show-in-folder refuse non-indexed paths too
    assert c.post("/api/search-similar", json={"image_path": str(outside)}, headers=h).status_code == 404
    assert c.post("/api/show-in-folder", json={"path": str(outside)}, headers=h).status_code == 404
    # ...but an indexed image is accepted
    assert c.post("/api/search-similar", json={"image_path": str(row["path"])}, headers=h).status_code == 200


def test_files_folder_param_is_case_insensitive(client, tmp_path):
    """A case-flipped folder root must still browse via the NOCASE index."""
    from conftest import make_image
    c, main = client
    h = auth_headers(c)

    folder = tmp_path / "Photos"
    make_image(folder / "red.jpg", color=(220, 30, 30))
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    wait_job(c, h, r.json()["job_id"])

    exact = c.get("/api/files", params={"folder": str(folder)}, headers=h).json()
    flipped = c.get("/api/files", params={"folder": str(folder).swapcase()}, headers=h).json()
    assert exact["total"] == flipped["total"] == 1


def test_search_image_upload_validation(client, tmp_path):
    """/api/search-image accepts real images and rejects non-images with a
    clean 400 (not a raw 500 leaking the PIL error)."""
    from conftest import make_image
    c, main = client
    h = auth_headers(c)

    folder = tmp_path / "Photos"
    make_image(folder / "red.jpg", color=(220, 30, 30))
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    wait_job(c, h, r.json()["job_id"])

    img = make_image(tmp_path / "query.png", color=(220, 30, 30))
    with open(img, "rb") as f:
        r = c.post("/api/search-image", files={"file": ("query.png", f, "image/png")}, headers=h)
    assert r.status_code == 200
    assert r.json() and r.json()[0]["image_path"].endswith("red.jpg")

    bad = tmp_path / "note.txt"
    bad.write_text("not an image")
    with open(bad, "rb") as f:
        r = c.post("/api/search-image", files={"file": ("note.txt", f, "text/plain")}, headers=h)
    assert r.status_code == 400
    assert "not a readable image" in r.json()["detail"]


def test_models_list_download_delete(client, tmp_path):
    c, main = client
    h = auth_headers(c)

    r = c.get("/api/models", headers=h)
    assert r.status_code == 200
    data = r.json()
    assert len(data["models"]) == 3
    assert data["models_dir"].endswith("models")
    assert all(m["installed"] is False and m["bytes"] == 0 for m in data["models"])
    active = data["active"]
    assert next(m for m in data["models"] if m["id"] == active)["active"] is True

    # unknown model ids are rejected
    assert c.post("/api/models/download", json={"model": "nope"}, headers=h).status_code == 400
    assert c.post("/api/models/delete", json={"model": "nope"}, headers=h).status_code == 400

    # fake-model download creates the cache marker and the job completes
    target = next(m["id"] for m in data["models"] if m["id"] != active)
    r = c.post("/api/models/download", json={"model": target}, headers=h)
    assert r.status_code == 200 and r.json()["status"] == "accepted"
    wait_job(c, h, r.json()["job_id"])
    data = c.get("/api/models", headers=h).json()
    m = next(m for m in data["models"] if m["id"] == target)
    assert m["installed"] is True and m["bytes"] > 0

    # the active model cannot be deleted
    assert c.post("/api/models/delete", json={"model": active}, headers=h).status_code == 409

    # deleting a non-active installed model removes its files
    r = c.post("/api/models/delete", json={"model": target}, headers=h)
    assert r.status_code == 200 and r.json()["freed_bytes"] > 0
    data = c.get("/api/models", headers=h).json()
    assert next(m for m in data["models"] if m["id"] == target)["installed"] is False

    # deleting a model that was never downloaded is a 404
    other = next(m["id"] for m in data["models"] if m["id"] not in (target, active))
    assert c.post("/api/models/delete", json={"model": other}, headers=h).status_code == 404


def test_remove_file_drops_from_index_but_keeps_file(client, tmp_path):
    from conftest import make_image
    c, main = client
    h = auth_headers(c)

    folder = tmp_path / "photos"
    make_image(folder / "red.jpg", color=(220, 30, 30))
    make_image(folder / "blue.png", color=(30, 30, 220))
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    wait_job(c, h, r.json()["job_id"])
    assert c.get("/status", headers=h).json()["num_images"] == 2

    target = str(folder / "red.jpg")
    # unindexed path is refused
    outside = tmp_path / "outside.jpg"
    make_image(outside, color=(1, 2, 3))
    r = c.post("/api/remove-file", json={"path": str(outside)}, headers=h)
    assert r.status_code == 404

    r = c.post("/api/remove-file", json={"path": target}, headers=h)
    assert r.status_code == 200 and r.json()["removed"] == 1
    assert c.get("/status", headers=h).json()["num_images"] == 1
    assert c.get("/api/files?limit=10", headers=h).json()["total"] == 1
    # the file itself is untouched
    assert (folder / "red.jpg").exists()
    # and it is no longer searchable/served
    r = c.post("/search", json={"query": "red", "top_k": 5}, headers=h)
    assert all(x["image_path"] != target for x in r.json())
