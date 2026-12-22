"""Setup-skipped mode: model="" boots the app without any embedding model.
Search endpoints answer 409, /index only registers the folder, and choosing a
model later brings everything up."""
import importlib
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import settings as settings_mod
from indexer import ImageIndexer
from testing import FakeModel
from conftest import make_image


@pytest.fixture()
def client_no_model(tmp_path, monkeypatch):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    monkeypatch.delenv("SIGHTLINE_MODEL", raising=False)  # fresh dir -> no model
    import main
    importlib.reload(main)
    from fastapi.testclient import TestClient
    with TestClient(main.app) as c:
        yield c, main
    if main.queue:
        main.queue.stop()


def auth(c):
    r = c.get("/dev/token")
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['token']}"}


def wait_job(c, h, job_id, timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        j = next((x for x in jobs if x["id"] == job_id), None)
        if j and j["status"] in ("done", "failed", "cancelled"):
            return j
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish within {timeout}s")


def test_settings_allow_empty_model():
    assert settings_mod.NO_MODEL == ""
    assert settings_mod.DEFAULTS["model"] == ""
    assert settings_mod.validate("model", "") == ""
    with pytest.raises(ValueError):
        settings_mod.validate("model", "not-a-model")
    with pytest.raises(ValueError, match="No model selected"):
        settings_mod.repo_for_id("")


def test_indexer_tolerates_no_model(db, data_dir):
    idx = ImageIndexer(None, db, index_dir=str(data_dir), use_ocr=False)
    assert idx.index is None
    assert idx.is_indexed() is False
    with pytest.raises(ValueError, match="No search model"):
        idx.index_folder("whatever")
    idx.set_model(FakeModel())
    assert idx.index is not None


def test_boot_without_model(client_no_model, tmp_path):
    c, main = client_no_model
    h = auth(c)
    assert main.model is None
    st = c.get("/status", headers=h).json()
    assert st["model_loaded"] is False
    assert st["model_name"] is None

    # search endpoints refuse with a clean 409 instead of crashing on model=None
    r = c.post("/search", json={"query": "cat"}, headers=h)
    assert r.status_code == 409
    assert "model" in r.json()["detail"].lower()
    r = c.post("/api/search-similar", json={"image_path": "x.jpg"}, headers=h)
    assert r.status_code == 409
    r = c.post("/api/search-image", files={"file": ("a.jpg", b"123", "image/jpeg")}, headers=h)
    assert r.status_code == 409

    # indexing registers the folder but queues no job without a model
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200
    assert r.json()["status"] == "registered"
    jobs = c.get("/api/jobs", headers=h).json()
    assert not any(j["type"] == "index_folder" for j in jobs)
    st = c.get("/status", headers=h).json()
    assert st["indexed_folders"] == [str(folder)]

    # ocr estimate is null under the fake model (no RapidOCR load in tests)
    r = c.post("/api/ocr-estimate", headers=h)
    assert r.status_code == 200
    assert r.json() == {"ms_per_image": None, "provider": None}


def test_choose_model_after_skip(client_no_model, tmp_path):
    c, main = client_no_model
    h = auth(c)
    r = c.post("/api/model", json={"model": "clip-ViT-B-32"}, headers=h)
    assert r.status_code == 200
    job = wait_job(c, h, r.json()["job_id"])
    assert job["status"] == "done"
    st = c.get("/status", headers=h).json()
    assert st["model_loaded"] is True
    assert st["model_name"] == "clip-ViT-B-32"

    # with a model installed, indexing enqueues for real
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200
    assert r.json()["status"] == "accepted"
    job = wait_job(c, h, r.json()["job_id"])
    assert job["status"] == "done"
    r = c.post("/search", json={"query": "red square"}, headers=h)
    assert r.status_code == 200
    assert len(r.json()) == 1
