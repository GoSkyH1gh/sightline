"""Round-12 medium coverage gaps (backend): hardware recommend/resolve_device
table, EXIF/GPS metadata extraction, /api/files filter validation, /search error
paths, reveal endpoints, compact job worker."""
import importlib
import json
import os
import sys
import time
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from conftest import make_image


def _boot_main(monkeypatch, tmp_path):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_MODEL", "clip-ViT-L-14")  # fresh data dir defaults to no model now; tests boot with one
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
    assert r.status_code == 400 and "Nothing is indexed yet" in r.json()["detail"]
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


# ------------------------------------------------------------- round 15: data correctness

def test_index_stores_original_dimensions_not_embed_copy(dev, tmp_path):
    """A 6000x4000 file is downscaled to 512px for embedding; the DB row must
    still record the real 6000x4000 (the viewer shows these)."""
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "big"
    folder.mkdir()
    Image.new("RGB", (6000, 4000), (120, 40, 40)).save(folder / "big.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"
    row = main.db.get_file_by_path(str(folder / "big.jpg"))
    assert (row["width"], row["height"]) == (6000, 4000)


def test_garbage_exif_date_falls_back_to_mtime(tmp_path):
    from metadata_service import MetadataService
    p = tmp_path / "bad.jpg"
    img = Image.new("RGB", (20, 20))
    exif = Image.Exif()
    exif[36867] = "not-a-date|with|pipes"
    img.save(p, exif=exif)
    md = MetadataService.extract_metadata(p)
    assert md["date_taken"] and "not-a-date" not in md["date_taken"]
    # parseable but implausible date also falls back
    exif[36867] = "0000:00:00 00:00:00"
    img.save(p, exif=exif)
    md2 = MetadataService.extract_metadata(p)
    assert md2["date_taken"] and not md2["date_taken"].startswith("0000")


def test_unreadable_file_keeps_its_row(indexer, db, photo_folder, monkeypatch):
    """stat failing (ACL) is not deletion: the row must survive the rescan."""
    indexer.index_folder(photo_folder, None, None)
    target = str(photo_folder / "red1.jpg")
    assert db.get_file_by_path(target) is not None
    real_getmtime = os.path.getmtime

    def hooked(p):
        if str(p).endswith("red1.jpg"):
            raise PermissionError("denied")
        return real_getmtime(p)

    monkeypatch.setattr(os.path, "getmtime", hooked)
    indexer.index_folder(photo_folder, None, None)
    assert db.get_file_by_path(target) is not None


def test_id_hash_by_path_returns_canonical_path(db, indexer, photo_folder):
    indexer.index_folder(photo_folder, None, None)
    p = str(photo_folder / "red1.jpg")
    row = db.id_hash_by_path(p.upper())  # NOCASE client spelling
    assert row is not None
    assert row["path"] == p  # canonical stored path, so trash recycles the DB spelling


def test_thumb_regen_lookup_is_case_insensitive(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    a = make_image(folder / "A.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"
    row = main.db.column_by_path("thumb", str(a))
    (main.DATA_DIR / "thumbs" / row["v"]).write_bytes(b"")  # corrupt the stored thumb
    r = c.get("/api/thumb", params={"path": str(a).lower()}, headers=h)
    assert r.status_code == 200, r.text  # regenerated, not 404


def test_files_cursor_survives_pipe_in_date(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    _index_folder(c, h, folder)
    r = c.get("/api/files", params={"before": "2026-01-01|5|99"}, headers=h)
    assert r.status_code == 200, r.text  # rsplit("|", 1): pipe inside the date is fine
    r = c.get("/api/files", params={"before": "garbage"}, headers=h)
    assert r.status_code == 400
    assert "page of results" in r.json()["detail"]


def test_422_is_a_human_sentence(dev):
    c, main, _ = dev
    h = _auth(main)
    r = c.get("/api/files", params={"limit": "abc"}, headers=h)
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert isinstance(detail, str) and "invalid" in detail.lower()


def test_boot_failure_message_has_no_raw_exception(monkeypatch, tmp_path, db):
    main = _boot_main(monkeypatch, tmp_path)
    monkeypatch.setattr(main.model_store, "is_installed", lambda d, repo: False)
    def _offline(*a, **kw):
        raise RuntimeError("offline /secret/path")
    monkeypatch.setattr(main.model_store, "ensure_downloaded", _offline)
    with pytest.raises(SystemExit) as ei:
        main._load_boot_model(db, "clip-ViT-B-32", "cpu")
    assert "secret" not in str(ei.value)
    assert "internet" in str(ei.value)


def test_index_job_reports_skipped_files(dev, tmp_path):
    """A4: files that fail to decode are counted and surfaced in the job phase."""
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "mixed"
    folder.mkdir()
    make_image(folder / "good.jpg")
    (folder / "broken.jpg").write_bytes(b"this is not a jpeg at all")
    (folder / "broken2.png").write_bytes(b"\x89PNG\r\n\x1a\n garbage")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"
    assert job["phase"] == "done", job["phase"]
    assert json.loads(job["phase_args"]) == {"skipped": 2}, job["phase_args"]
    # the good image was still indexed
    assert main.db.get_file_by_path(str(folder / "good.jpg")) is not None


def test_index_job_clean_run_keeps_done_phase(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "clean"
    folder.mkdir()
    make_image(folder / "a.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"
    assert job["phase"] == "done", job["phase"]


def test_pdf_text_extraction_is_capped(indexer, tmp_path, monkeypatch):
    """A crafted PDF with a huge page count must not stall the worker: text
    extraction runs over at most MAX_PDF_TEXT_PAGES pages."""
    import pypdfium2
    from indexer import ImageIndexer

    calls = {"n": 0}
    RealDoc = pypdfium2.PdfDocument

    class CountingDoc:
        def __init__(self, *a, **k):
            self._d = RealDoc(*a, **k)
        def __len__(self):
            return len(self._d)
        def __getitem__(self, i):
            calls["n"] += 1
            return self._d[i]
        def get_metadata_dict(self):
            return {}
        def close(self):
            self._d.close()

    monkeypatch.setattr(pypdfium2, "PdfDocument", CountingDoc)
    monkeypatch.setattr(ImageIndexer, "MAX_PDF_TEXT_PAGES", 2)

    folder = tmp_path / "docs"
    folder.mkdir()
    d = RealDoc.new()
    for _ in range(20):
        d.new_page(200, 200)
    pdf_path = folder / "many.pdf"
    import io as _io
    buf = _io.BytesIO()
    d.save(buf)
    pdf_path.write_bytes(buf.getvalue())

    indexer.index_folder(folder, None, None)
    row = indexer.db.get_file_by_path(str(pdf_path))
    assert row is not None
    # capped: 1 size probe + 2 text pages + 2 doc[i] calls per rendered page;
    # uncapped would additionally walk all 20 text pages
    assert calls["n"] <= 1 + 2 + 2 * indexer.MAX_PDF_PAGES_EMBED, calls
    assert calls["n"] < 1 + 20 + 2 * indexer.MAX_PDF_PAGES_EMBED, calls


def test_switch_model_rollback_skipped_when_cancel_in_flight(dev, monkeypatch):
    """Round 18: a switch whose load fails while a cancel/factory-reset is in
    flight must NOT write the rollback into the (possibly wiped) settings table."""
    c, main, _ = dev
    monkeypatch.delenv("SIGHTLINE_FAKE_MODEL", raising=False)  # force the _load_clip_model path
    handler = main.queue.handlers["switch_model"]

    def boom_cancel(name, device):
        main.queue.request_cancel(None)  # factory reset in flight
        raise RuntimeError("load failed")

    def boom_plain(name, device):
        raise RuntimeError("load failed")

    monkeypatch.setattr(main.model_store, "ensure_downloaded", lambda *a, **k: None)

    # with cancel in flight: rollback must be skipped
    main.db.set_setting("model", "clip-ViT-L-14")
    monkeypatch.setattr(main, "_load_clip_model", boom_cancel)
    with pytest.raises(RuntimeError):
        handler({"model": "clip-ViT-L-14", "device": "cpu",
                 "prev_model": "clip-ViT-B-32", "prev_device": "auto"}, main.queue)
    assert main.db.get_setting("model") == "clip-ViT-L-14", "cancel in flight: no rollback write"

    # without cancel: rollback happens (existing behavior preserved)
    main.queue.clear_cancel()
    main.db.set_setting("model", "clip-ViT-L-14")
    monkeypatch.setattr(main, "_load_clip_model", boom_plain)
    with pytest.raises(RuntimeError):
        handler({"model": "clip-ViT-L-14", "device": "cpu",
                 "prev_model": "clip-ViT-B-32", "prev_device": "auto"}, main.queue)
    assert main.db.get_setting("model") == "clip-ViT-B-32", "no cancel: rollback to prev model"


def test_fmt_bytes_is_decimal_like_frontend(dev):
    c, main, _ = dev
    assert main.fmt_bytes(366.4 * 1000 * 1000) == "366.4 MB"
    assert main.fmt_bytes(2 * 1000 * 1000 * 1000) == "2.0 GB"
    assert main.fmt_bytes(500) == "500 B"


def test_settings_validation_uses_ui_labels(dev):
    c, main, _ = dev
    h = _auth(main)
    r = c.put("/api/settings", json={"settings": {"batch_size": "lots"}}, headers=h)
    assert r.status_code == 400
    assert "Files per batch" in r.json()["detail"], r.json()["detail"]
    r = c.put("/api/settings", json={"settings": {"near_dup_threshold": 2.0}}, headers=h)
    assert r.status_code == 400
    assert "Near-duplicate sensitivity" in r.json()["detail"], r.json()["detail"]
    r = c.put("/api/settings", json={"settings": {"nope": 1}}, headers=h)
    assert r.status_code == 400
    assert "nope" in r.json()["detail"]


def test_failed_job_error_is_friendly_not_raw_exception(dev):
    """Job errors land in the UI — they must be a friendly sentence, not a raw
    exception with paths/traceback (the full traceback stays in the log)."""
    c, main, _ = dev
    h = _auth(main)

    def boom(payload, q):
        raise RuntimeError(f"secret internal detail {q.snapshot().get('job_id')} traceback-ish")

    main.queue.register("boom", boom)
    job_id, _ = main.queue.enqueue("boom", {})
    job = _wait_job(c, h, job_id)
    assert job["status"] == "failed", job
    err = job["error"] or ""
    assert "secret internal detail" not in err and "traceback" not in err.lower()
    assert err.endswith("."), err


def test_index_folder_casing_dedup(dev, tmp_path):
    """Re-adding the same folder with different casing must not register twice."""
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "FoO"
    folder.mkdir()
    make_image(folder / "a.jpg")
    _index_folder(c, h, str(folder))
    alt = str(folder).replace("FoO", "fOo")
    r = c.post("/index", json={"folder_path": alt}, headers=h)
    assert r.status_code == 200, r.text
    _wait_job(c, h, r.json()["job_id"])
    st = c.get("/status", headers=h).json()
    assert len(st["indexed_folders"]) == 1, st["indexed_folders"]


def test_unc_path_rejected_cleanly_not_500(dev):
    """A UNC path to a nonexistent host is a clean 400, never a 500."""
    c, main, _ = dev
    h = _auth(main)
    r = c.post("/index", json={"folder_path": r"\\nonexistent-host-xyz\share\photos"}, headers=h)
    assert r.status_code == 400, (r.status_code, r.text)
    assert "Network folders" in r.json()["detail"]  # sec22: explicit UNC rejection, still a clean 400


def test_compact_during_concurrent_searches_stays_healthy(dev, photo_folder):
    """Hammering /search while a compact job runs must not 500 or corrupt."""
    import threading
    c, main, _ = dev
    h = _auth(main)
    _index_folder(c, h, str(photo_folder))
    errors: list = []
    stop = threading.Event()

    def search_loop():
        while not stop.is_set():
            try:
                r = c.post("/search", json={"query": "red", "top_k": 10}, headers=h)
                if r.status_code != 200:
                    errors.append((r.status_code, r.text[:200]))
            except Exception as e:  # noqa: BLE001 - test assertion vehicle
                errors.append(repr(e))
            time.sleep(0.01)

    t = threading.Thread(target=search_loop, daemon=True)
    t.start()
    r = c.post("/api/compact", headers=h)
    assert r.status_code == 200, r.text
    job = _wait_job(c, h, r.json()["job_id"])
    stop.set()
    t.join(timeout=10)
    assert job["status"] == "done", job
    assert errors == [], errors[:5]
    # index still answers searches afterwards
    r = c.post("/search", json={"query": "red", "top_k": 10}, headers=h)
    assert r.status_code == 200
    assert len(r.json()) >= 1


def test_progress_args_roundtrip_on_job_row(dev):
    """Structured phase args land on the job row as JSON — the API contract the
    UI renders from (no English regex parsing of phase strings)."""
    c, main, _ = dev
    h = _auth(main)

    def fake(payload, q):
        q.progress(q.snapshot().get("job_id"), phase="downloading", args={"label": "Fast"}, total=10, processed=3)

    main.queue.register("fake_dl", fake)
    job_id, _ = main.queue.enqueue("fake_dl", {})
    job = _wait_job(c, h, job_id)
    assert job["status"] == "done"
    assert job["phase"] == "downloading"
    assert json.loads(job["phase_args"]) == {"label": "Fast"}


def test_walker_prunes_junction_loops(dev, tmp_path):
    """A self-referential NTFS junction must not recurse the scan (is_symlink()
    misses junctions on Python < 3.12 — _is_reparse_link catches them)."""
    import subprocess
    if os.name != "nt":
        pytest.skip("junctions are Windows-only")
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "loop"
    (folder / "sub").mkdir(parents=True)
    make_image(folder / "sub" / "a.jpg")
    subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(folder / "sub" / "back"), str(folder)],
        check=True, capture_output=True,
    )
    job = _index_folder(c, h, folder)  # must terminate
    assert job["status"] == "done", job
    assert main.db.count_files() == 1, "junction subtree must not be re-scanned into duplicates"


def test_jfif_tiff_indexed_and_trailing_space_name_skipped(dev, tmp_path):
    """Extended extensions index; a name with a trailing space (creatable only via
    the \?\ long-path prefix) is skipped explicitly — normal Win32 stat/open can't
    reach such names, so indexing it would produce an unreadable row."""
    c, main, _ = dev
    h = _auth(main)
    folder = tmp_path / "odd"
    folder.mkdir()
    make_image(folder / "a.jfif")          # PIL saves by content, name carries the ext
    make_image(folder / "b.tiff")
    good = make_image(folder / "good.jpg")
    weird = folder / "sp.jpg "
    with open(rf"\\?\{weird}", "wb") as f:  # long-path prefix allows trailing space
        f.write(good.read_bytes())
    job = _index_folder(c, h, folder)
    assert job["status"] == "done", job
    paths = {r["path"] for r in main.db.query("SELECT path FROM files")}
    assert any(p.lower().endswith(".jfif") for p in paths), paths
    assert any(p.lower().endswith(".tiff") for p in paths), paths
    assert not any("sp.jpg" in p for p in paths), paths


def test_oversize_file_skips_hashing(dev, tmp_path, monkeypatch):
    c, main, _ = dev
    h = _auth(main)
    monkeypatch.setattr(main.indexer, "MAX_HASH_BYTES", 10)  # everything over 10 bytes
    folder = tmp_path / "big"
    folder.mkdir()
    make_image(folder / "big.jpg")
    job = _index_folder(c, h, folder)
    assert job["status"] == "done"
    assert main.db.count_files() == 0
    assert json.loads(job["phase_args"] or "{}").get("skipped") == 1


def test_worker_survives_failed_finish_write(dev, monkeypatch):
    """If persisting a job's finish fails (disk full), the worker thread must
    stay alive and process the next job — not die and stall the queue."""
    import sqlite3
    c, main, _ = dev
    h = _auth(main)
    orig = main.db.finish_job_if_running
    calls = {"n": 0}

    def flaky(job_id, status, **kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise sqlite3.OperationalError("database or disk is full")
        return orig(job_id, status, **kw)

    monkeypatch.setattr(main.db, "finish_job_if_running", flaky)
    main.queue.register("noop20", lambda payload, q: None)
    id1, _ = main.queue.enqueue("noop20", {})
    id2, _ = main.queue.enqueue("noop20", {})
    deadline = time.time() + 15
    jobs = {}
    while time.time() < deadline:
        jobs = {j["id"]: j for j in c.get("/api/jobs", headers=h).json()}
        if id2 in jobs and jobs[id2]["status"] == "done":
            break
        time.sleep(0.05)
    assert jobs.get(id2, {}).get("status") == "done", jobs.get(id2)
    assert main.queue._thread is not None and main.queue._thread.is_alive()


def test_friendly_error_maps_sqlite_disk_errors():
    import sqlite3
    from jobs import _friendly_error
    assert "disk space" in _friendly_error(sqlite3.OperationalError("database or disk is full"))
    assert "read-only" in _friendly_error(sqlite3.OperationalError("attempt to write a readonly database"))
    assert "disk" in _friendly_error(sqlite3.OperationalError("disk I/O error"))


def test_retry_rejects_corrupt_payload_and_remove_folder_tolerates_it(dev, tmp_path):
    c, main, _ = dev
    h = _auth(main)
    # corrupt payload on a failed job -> clean 400 on retry
    main.db.execute(
        "INSERT INTO jobs (type, payload, status, phase, created_at, updated_at) VALUES ('noop20', 'not json', 'failed', 'failed', 'x', 'x')"
    )
    bad_id = main.db.query_one("SELECT id FROM jobs ORDER BY id DESC LIMIT 1")["id"]
    r = c.post(f"/api/jobs/{bad_id}/retry", headers=h)
    assert r.status_code == 400, (r.status_code, r.text)
    # corrupt payload on a RUNNING index_folder row must not 500 remove-folder
    folder = tmp_path / "registered"
    folder.mkdir()
    main.db.add_folder(str(folder))
    main.db.execute(
        "INSERT INTO jobs (type, payload, status, phase, created_at, updated_at) VALUES ('index_folder', '{oops', 'running', 'embedding', 'x', 'x')"
    )
    r = c.post("/api/remove-folder", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200, (r.status_code, r.text)


def test_factory_reset_wipes_removed_paths(dev):
    c, main, _ = dev
    h = _auth(main)
    main.db.execute(
        "INSERT INTO removed_paths (path, mtime, removed_at) VALUES ('C:\gone.jpg', 1.0, 'x')"
    )
    r = c.post("/api/factory-reset", json={"confirm": "reset everything"}, headers=h)
    assert r.status_code == 200, r.text
    assert main.db.query("SELECT path FROM removed_paths") == []


def test_remove_vector_ids_inside_tx_never_enqueues_compact(dev, monkeypatch):
    """enqueue() commits the current transaction; calling it with commit=False
    (inside a caller's tx) would commit early — it must defer instead."""
    c, main, _ = dev
    main.indexer.tombstones.update(range(1, 1001))  # pile-up already at the threshold
    enqueued: list = []
    monkeypatch.setattr(main.queue, "enqueue", lambda t, p: enqueued.append(t) or (999, True))
    with main.db.transaction():
        main.indexer.remove_vector_ids([424242], commit=False)
    assert "compact" not in enqueued


def test_boot_reconciles_orphan_vectors(dev, photo_folder):
    """Kill between the wipe commit and the index save leaves vectors with no
    rows; the next _load_index must tombstone them so compact can reclaim."""
    c, main, _ = dev
    h = _auth(main)
    _index_folder(c, h, str(photo_folder))
    n = main.indexer.index.ntotal
    assert n > 0
    main.db.execute("DELETE FROM files")  # simulate the wiped rows, stale index on disk
    main.indexer._load_index()           # reload from disk + reconcile
    remaining = set() if main.indexer.index is None else set(
        __import__("faiss").vector_to_array(main.indexer.index.id_map).tolist()
    )
    rows_left = {r["id"] for r in main.db.query("SELECT id FROM files")}
    orphans_left = remaining - rows_left - main.indexer.tombstones
    assert orphans_left == set(), orphans_left
    assert main.indexer.tombstones, "orphan vectors should be tombstoned"


def test_transaction_nesting_and_early_commit_are_rejected(dev):
    """db.transaction() must not nest, and execute(commit=True) inside an open tx
    must refuse (it would commit the caller's transaction early)."""
    c, main, _ = dev
    db = main.db
    with db.transaction():
        db.execute("INSERT INTO settings (key, value) VALUES ('k21', '1')", commit=False)
        raised = False
        try:
            db.execute("INSERT INTO settings (key, value) VALUES ('k22', '2')", commit=True)
        except RuntimeError:
            raised = True
        assert raised, "commit=True inside a tx must raise"
        raised = False
        try:
            with db.transaction():
                pass
        except RuntimeError:
            raised = True
        assert raised, "nested transaction() must raise"
    db.execute("DELETE FROM settings WHERE key IN ('k21', 'k22')")


def test_watcher_flush_after_remove_watch_never_enqueues(dev, tmp_path, monkeypatch):
    """remove-watch racing a pending debounce flush must not resurrect the folder."""
    c, main, _ = dev
    h = _auth(main)
    import watcher as watcher_mod
    folder = tmp_path / "watched"
    folder.mkdir()
    make_image(folder / "a.jpg")
    _index_folder(c, h, folder)
    w = main.watcher
    assert w is not None
    w.add_watch(str(folder))
    # simulate a pending debounce firing while the watch is removed mid-flush
    w._schedule(str(folder))
    w.remove_watch(str(folder))
    w._flush(str(folder))  # must see the watch gone and enqueue nothing
    jobs = [j for j in c.get("/api/jobs", headers=h).json() if j["type"] == "index_folder" and j["status"] in ("pending", "running")]
    assert jobs == [], jobs
