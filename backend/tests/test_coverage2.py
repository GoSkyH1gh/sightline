"""Round-12 medium coverage gaps (backend): hardware recommend/resolve_device
table, EXIF/GPS metadata extraction, /api/files filter validation, /search error
paths, reveal endpoints, compact job worker."""
import importlib
import sys
import time
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from conftest import make_image


def _boot_main(monkeypatch, tmp_path):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_DEV", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    import main
    importlib.reload(main)
    return main


@pytest.fixture()
def dev(tmp_path, monkeypatch):
    main = _boot_main(monkeypatch, tmp_path)
    from fastapi.testclient import TestClient
    with TestClient(main.app) as c:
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


def _index_folder(c, h, folder):
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200, r.text
    return _wait_job(c, h, r.json()["job_id"])


# ------------------------------------------------------------- hardware table

def test_recommend_table():
    import hardware
    from settings import MODEL_OPTIONS
    fast, balanced, best = (o["id"] for o in MODEL_OPTIONS)
    cases = [
        ({"cpu_cores": 16, "ram_gb": 32, "gpu": {"name": " RTX 9070 XT", "vram_gb": 16}, "directml": True}, best, "directml"),
        ({"cpu_cores": 8, "ram_gb": 16, "gpu": {"name": "GTX 1060", "vram_gb": 6}, "directml": True}, balanced, "directml"),
        ({"cpu_cores": 8, "ram_gb": 32, "gpu": {"name": "GTX 1060", "vram_gb": 6}, "directml": False}, balanced, "cpu"),
        ({"cpu_cores": 4, "ram_gb": 8, "gpu": {"name": "GTX 1060", "vram_gb": 6}, "directml": False}, fast, "cpu"),
        ({"cpu_cores": 8, "ram_gb": 32, "gpu": None, "directml": False}, balanced, "cpu"),
        ({"cpu_cores": 4, "ram_gb": 8, "gpu": None, "directml": False}, fast, "cpu"),
    ]
    for hw, model, device in cases:
        r = hardware.recommend(hw)
        assert (r["model"], r["device"]) == (model, device), (hw, r)
        assert r["reason"].strip()


def test_resolve_device_table():
    import hardware
    dml = {"cpu_cores": 8, "ram_gb": 16, "gpu": {"name": "g", "vram_gb": 8}, "directml": True}
    no_dml = {"cpu_cores": 8, "ram_gb": 16, "gpu": None, "directml": False}
    assert hardware.resolve_device("cpu", dml) == "cpu"
    assert hardware.resolve_device("directml", dml) == "directml"
    assert hardware.resolve_device("directml", no_dml) == "cpu"  # asked for GPU, none usable
    assert hardware.resolve_device("auto", dml) == "directml"
    assert hardware.resolve_device("auto", no_dml) == "cpu"
    assert "GPU" in hardware.device_label("directml", dml)
    assert hardware.device_label("cpu", no_dml)


# ------------------------------------------------------------- EXIF / GPS

def test_extract_metadata_exif_and_fallback(tmp_path):
    from metadata_service import MetadataService, _gps_to_float

    p = tmp_path / "with_exif.jpg"
    img = Image.new("RGB", (60, 40), (10, 200, 10))
    exif = Image.Exif()
    exif[36867] = "2026:03:04 05:06:07"  # DateTimeOriginal
    exif[272] = "TestCam 9000"          # Model
    img.save(p, exif=exif)
    md = MetadataService.extract_metadata(p)
    assert md["width"] == 60 and md["height"] == 40
    assert md["date_taken"] == "2026-03-04T05:06:07"
    assert md["camera_model"] == "TestCam 9000"
    assert md["size_bytes"] > 0

    p2 = tmp_path / "no_exif.jpg"
    Image.new("RGB", (10, 10)).save(p2)
    md2 = MetadataService.extract_metadata(p2)
    assert md2["date_taken"] is not None  # falls back to file mtime
    assert md2["camera_model"] is None

    # GPS rational triplets + hemisphere reference -> decimal degrees
    assert _gps_to_float(((37, 1), (51, 1), (30, 1)), "N") == pytest.approx(37.858333, abs=1e-4)
    assert _gps_to_float(((37, 1), (51, 1), (30, 1)), "S") == pytest.approx(-37.858333, abs=1e-4)


# ------------------------------------------------------------- /api/files validation

def test_files_endpoint_filter_validation(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    make_image(folder / "b.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"

    base = "/api/files"
    assert c.get(base, params={"kind": "bogus"}, headers=h).status_code == 400
    assert c.get(base, params={"month": "2026-13"}, headers=h).status_code == 400
    assert c.get(base, params={"month": "junk"}, headers=h).status_code == 400
    assert c.get(base, params={"cluster": "abc,def"}, headers=h).status_code == 400
    assert c.get(base, params={"before": "garbage"}, headers=h).status_code == 400
    assert c.get(base, params={"before": "2026-01-01|x"}, headers=h).status_code == 400

    r = c.get(base, params={"folder": str(folder)}, headers=h)
    assert r.status_code == 200
    assert r.json()["total"] == 2
    r = c.get(base, params={"folder": str(tmp_path / "elsewhere")}, headers=h)
    assert r.status_code == 200 and r.json()["total"] == 0
    r = c.get(base, params={"kind": "image"}, headers=h)
    assert r.status_code == 200 and r.json()["total"] == 2
    # valid cursor walks back
    r = c.get(base, headers=h)
    total = r.json()["total"]
    cursor = r.json().get("next_cursor")
    assert cursor
    r2 = c.get(base, params={"before": cursor, "limit": 1}, headers=h)
    assert r2.status_code == 200 and r2.json()["total"] == total


# ------------------------------------------------------------- /search errors

def test_search_error_paths(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    # nothing indexed yet
    r = c.post("/search", json={"query": "cat"}, headers=h)
    assert r.status_code == 400 and "No images indexed" in r.json()["detail"]
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"
    assert c.post("/search", json={"query": "   "}, headers=h).status_code == 400
    assert c.post("/search", json={"query": "cat", "top_k": 0}, headers=h).status_code == 422
    r = c.post("/search", json={"query": "red"}, headers=h)
    assert r.status_code == 200 and isinstance(r.json(), list) and len(r.json()) >= 1


# ------------------------------------------------------------- reveal endpoints

def test_reveal_endpoints(dev, tmp_path, monkeypatch):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    a = make_image(folder / "a.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"

    calls = []
    monkeypatch.setattr(main, "_open_in_file_manager", lambda args: calls.append(args))

    # unindexed path: 404 (token is not a file-existence oracle)
    r = c.post("/api/show-in-folder", json={"path": str(tmp_path / "secret.txt")}, headers=h)
    assert r.status_code == 404
    # indexed but gone from disk: 404
    a.unlink()
    r = c.post("/api/show-in-folder", json={"path": str(a)}, headers=h)
    assert r.status_code == 404
    # indexed and present: 200, explorer /select
    make_image(folder / "b.jpg")
    _index_folder(c, h, folder)
    r = c.post("/api/show-in-folder", json={"path": str(folder / "b.jpg")}, headers=h)
    assert r.status_code == 200
    assert any("/select," in arg for arg in calls[-1])

    r = c.post("/api/reveal-data-dir", headers=h)
    assert r.status_code == 200 and calls[-1]

    def _boom(args):
        raise OSError("no explorer")
    monkeypatch.setattr(main, "_open_in_file_manager", _boom)
    assert c.post("/api/reveal-data-dir", headers=h).status_code == 500


# ------------------------------------------------------------- compact worker

def test_compact_job_clears_tombstones(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    a = make_image(folder / "a.jpg")
    make_image(folder / "b.jpg")
    make_image(folder / "c.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"
    assert main.indexer.index.ntotal == 3

    assert c.post("/api/remove-file", json={"path": str(a)}, headers=h).status_code == 200
    assert main.db.query("SELECT id FROM vector_tombstones")

    r = c.post("/api/compact", headers=h)
    assert r.status_code == 200
    job = _wait_job(c, h, r.json()["job_id"])
    assert job["status"] == "done"
    assert main.db.query("SELECT id FROM vector_tombstones") == []
    assert main.indexer.index.ntotal == main.db.count_files() == 2


# ------------------------------------------------------------- GPU detection merge

def test_gpu_detection_merges_registry_cim_and_dxdiag(monkeypatch):
    """RX 9070 XT case: CIM AdapterRAM caps at 4 GB, registry has the real 16 GB
    under a differently-spelled name, dxdiag yet another spelling — all three
    must merge onto one adapter with the max VRAM."""
    import hardware

    def fake_ps(script, timeout=10):
        if "qwMemorySize" in script:  # registry query
            return [{"name": "Radeon RX 9070 XT", "vram": 16.0}]
        return [{"name": "AMD Radeon RX 9070 XT", "vram": 4.0}]  # CIM (capped)

    monkeypatch.setattr(hardware, "_ps_json", fake_ps)
    monkeypatch.setattr(hardware, "_dxdiag_vram", lambda: {"AMD Radeon (TM) RX 9070 XT": 16.0})
    g = hardware._gpu()
    assert g is not None
    assert g["vram_gb"] == 16.0
    assert "9070" in g["name"]
    # normalized names all land on one key
    assert hardware._norm_gpu_name("AMD Radeon (TM) RX 9070 XT") == hardware._norm_gpu_name("Radeon RX 9070 XT") == "rx 9070 xt"


def test_gpu_dxdiag_fallback_when_all_capped(monkeypatch):
    import hardware
    monkeypatch.setattr(hardware, "_ps_json", lambda s, timeout=10: [{"name": "Some GPU", "vram": 4.0}])
    monkeypatch.setattr(hardware, "_dxdiag_vram", lambda: {"Some GPU": 12.0})
    assert hardware._gpu()["vram_gb"] == 12.0


def test_gpu_none_when_no_sources(monkeypatch):
    import hardware
    monkeypatch.setattr(hardware, "_ps_json", lambda s, timeout=10: None)
    monkeypatch.setattr(hardware, "_dxdiag_vram", lambda: {})
    assert hardware._gpu() is None


def test_ps_json_falls_back_to_pwsh(monkeypatch):
    import hardware
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd[0])
        if cmd[0] == "powershell":
            raise FileNotFoundError("no Windows PowerShell")
        class R:
            returncode = 0
            stdout = '[{"a": 1}]'
            stderr = ""
        return R()

    monkeypatch.setattr(hardware.subprocess, "run", fake_run)
    assert hardware._ps_json("x") == [{"a": 1}]
    assert calls == ["powershell", "pwsh"]
