"""Pins for corrupt/hostile-data handling: a corrupt SQLite file, corrupt job
payloads, unique index tmp files, reset/epoch abort, PDF render clamping and
cancellation, and the 404 mapping for undecodable PDFs."""

import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from db import Database, utcnow
from indexer import ImageIndexer, JobCancelled


def make_pdf(path: Path, pages: int = 5, width: int = 612, height: int = 792) -> Path:
    """Hand-written minimal PDF: enough for pypdfium2 to open, render and count."""
    kids = " ".join(f"{3 + i * 2} 0 R" for i in range(pages))
    objs = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Kids [{kids}] /Count {pages} >>",
    ]
    for i in range(pages):
        objs.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] "
            f"/Contents {4 + i * 2} 0 R >>"
        )
        objs.append("<< /Length 0 >>\nstream\nendstream")
    out = "%PDF-1.4\n"
    offsets = []
    for n, body in enumerate(objs, start=1):
        offsets.append(len(out.encode()))
        out += f"{n} 0 obj\n{body}\nendobj\n"
    xref = len(out.encode())
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n"
    for off in offsets:
        out += f"{off:010d} 00000 n \n"
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(out.encode())
    return path


def test_corrupt_sqlite_file_is_quarantined_and_recreated(tmp_path):
    db_path = tmp_path / "sightline.db"
    db_path.write_bytes(b"this is not a sqlite database at all " * 100)
    db = Database(db_path)
    try:
        assert db.count_files() == 0
        assert db.get_setting("anything") is None
    finally:
        db.close()
    quarantined = list(tmp_path.glob("sightline.db.corrupt-*"))
    assert len(quarantined) == 1
    assert quarantined[0].read_bytes().startswith(b"this is not a sqlite")
    # the fresh database is fully usable
    db2 = Database(db_path)
    db2.close()


def test_list_jobs_and_pending_tolerate_corrupt_payload(tmp_path):
    db = Database(tmp_path / "sightline.db")
    try:
        db.execute(
            "INSERT INTO jobs (type, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ("index_folder", "not-json{{", "pending", utcnow(), utcnow()),
        )
        jobs = db.list_jobs()
        assert len(jobs) == 1
        assert jobs[0]["payload"] == {}
        assert db.has_pending_job("index_folder", "folder_path", "/x") is False
    finally:
        db.close()


def test_save_index_uses_unique_tmp_names_and_leaves_none_behind(indexer, data_dir):
    t1 = indexer._tmp_path()
    t2 = indexer._tmp_path()
    assert t1 != t2
    assert t1.name.startswith(".faiss.index.") and t1.name.endswith(".tmp")
    indexer._save_index()
    assert indexer.index_path.exists()
    assert list(indexer.index_dir.glob("*.tmp")) == []


def test_reset_index_bumps_epoch_and_stale_job_aborts(indexer):
    before = indexer.epoch
    indexer.reset_index()
    assert indexer.epoch == before + 1
    with pytest.raises(JobCancelled):
        indexer._check_epoch(before)
    indexer._check_epoch(indexer.epoch)  # current epoch passes


def test_process_pdf_clamps_huge_page_render(indexer, tmp_path):
    pdf = make_pdf(tmp_path / "huge.pdf", pages=2, width=20000, height=20000)
    info = indexer._process_pdf(pdf, "hash-huge")
    assert info["pages"] == 2
    assert len(info["page_images"]) == 2
    for img in info["page_images"]:
        assert max(img.size) <= 4096


def test_process_pdf_aborts_when_cancel_requested(indexer, tmp_path):
    pdf = make_pdf(tmp_path / "many.pdf", pages=25)

    class CancelledQueue:
        cancel_requested = True

        def wait_if_paused(self, job_id):
            pass

    with pytest.raises(JobCancelled):
        indexer._process_pdf(pdf, "hash-many", queue=CancelledQueue(), job_id=1)


def test_index_tmp_files_are_cleaned_on_boot(indexer, data_dir):
    stale = indexer.index_dir / ".faiss.index.stale-1-2-3.tmp"
    stale.write_bytes(b"junk")
    stale_thumb = indexer.thumbs_dir / ".abc.tmp"
    stale_thumb.write_bytes(b"junk")
    fresh = ImageIndexer(indexer.model, indexer.db, index_dir=str(data_dir), use_ocr=False)
    assert not stale.exists()
    assert not stale_thumb.exists()
    assert fresh.index_path is not None


# ------------------------------------------------------------- API level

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
    if main.queue:
        main.queue.stop()


def _auth(c):
    r = c.get("/dev/token")
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['token']}"}


def _wait_job(c, h, job_id, timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        j = next((x for x in jobs if x["id"] == job_id), None)
        if j and j["status"] in ("done", "failed", "cancelled"):
            return j
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish within {timeout}s")


def test_render_after_source_pdf_corrupted_returns_404(client, tmp_path):
    c, main = client
    h = _auth(c)
    folder = tmp_path / "docs"
    pdf = make_pdf(folder / "ok.pdf", pages=3)
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200
    _wait_job(c, h, r.json()["job_id"])
    files = c.get("/api/files", headers=h).json()
    row = next(f for f in files["files"] if f["image_path"].endswith("ok.pdf"))
    # the source file turns corrupt after indexing (truncated write, bad sync)
    pdf.write_bytes(b"%PDF-1.4\n" + b"garbage-not-a-real-page-tree " * 200)
    r = c.get("/api/render", params={"path": row["image_path"], "page": 1, "width": 800}, headers=h)
    assert r.status_code == 404
    assert "could not be rendered" in r.json()["detail"].lower()


def test_render_missing_source_returns_404(client, tmp_path):
    c, main = client
    h = _auth(c)
    folder = tmp_path / "docs"
    pdf = make_pdf(folder / "gone.pdf", pages=2)
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    _wait_job(c, h, r.json()["job_id"])
    files = c.get("/api/files", headers=h).json()
    row = next(f for f in files["files"] if f["image_path"].endswith("gone.pdf"))
    pdf.unlink()
    r = c.get("/api/render", params={"path": row["image_path"], "page": 1, "width": 800}, headers=h)
    assert r.status_code == 404


def test_cancel_pending_jobs_by_payload_only_cancels_matching(tmp_path):
    db = Database(tmp_path / "sightline.db")
    try:
        for folder in ("/x", "/y"):
            db.execute(
                "INSERT INTO jobs (type, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                ("remove_folder", json.dumps({"folder_path": folder}), "pending", utcnow(), utcnow()),
            )
        n = db.cancel_pending_jobs("remove_folder", "folder_path", "/x")
        assert n == 1
        by_folder = {j["payload"]["folder_path"]: j["status"] for j in db.list_jobs()}
        assert by_folder == {"/x": "cancelled", "/y": "pending"}
    finally:
        db.close()


def test_reset_landing_mid_batch_does_not_commit_it(indexer, photo_folder, db, queue):
    """A reset (or model switch) landing during the slow encode step must abort
    the batch at commit time: no rows/vectors may survive the wipe."""
    (photo_folder / "notes.txt").write_text("some document text")
    orig = indexer._process_document
    calls = {"n": 0}

    def wrapped(path, content_hash, queue=None, job_id=None):
        calls["n"] += 1
        if calls["n"] == 1:
            indexer.reset_index()  # simulates /api/reset landing mid-batch
        return orig(path, content_hash, queue=queue, job_id=job_id)

    indexer._process_document = wrapped
    with pytest.raises(JobCancelled):
        indexer.index_folder(photo_folder, queue=queue, job_id=1)
    assert db.count_files() == 0
    assert indexer.index.ntotal == 0


def test_failed_download_job_does_not_block_model_delete(client, tmp_path):
    """Only pending/running jobs block deleting a model; a failed one must not
    (otherwise partial files from a failed download could never be removed)."""
    c, main = client
    h = _auth(c)
    main.db.execute(
        "INSERT INTO jobs (type, payload, status, phase, error, created_at, updated_at) "
        "VALUES ('download_model', ?, 'failed', 'failed', 'boom', ?, ?)",
        (json.dumps({"model": "clip-ViT-B-32"}), utcnow(), utcnow()),
    )
    from model_store import repo_dir
    snap = repo_dir(main.MODELS_DIR, "sentence-transformers/clip-ViT-B-32") / "snapshots" / "fake"
    snap.mkdir(parents=True, exist_ok=True)
    (snap / "model.safetensors").write_bytes(b"fake")
    r = c.post("/api/models/delete", json={"model": "clip-ViT-B-32"}, headers=h)
    assert r.status_code == 200, r.text
