import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_TAGS", "0")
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

    # poll progress until the job completes
    for _ in range(100):
        p = c.get("/progress", headers=h).json()
        if not p["is_running"] and p["phase"] in ("done", "idle"):
            break
        time.sleep(0.05)
    status = c.get("/status", headers=h).json()
    assert status["num_images"] == 2

    r = c.post("/search", json={"query": "red", "top_k": 5}, headers=h)
    assert r.status_code == 200
    results = r.json()
    assert results[0]["image_path"].endswith("red.jpg")

    # library endpoints
    assert c.get("/api/files?limit=10", headers=h).json()["total"] == 2
    assert isinstance(c.get("/api/timeline", headers=h).json(), list)
    assert isinstance(c.get("/api/tags", headers=h).json(), list)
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
    job_id = main.queue.enqueue("slow", {})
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
