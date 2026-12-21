import os
import time
from pathlib import Path

from PIL import Image

from conftest import make_image


def test_index_folder_and_search(indexer, photo_folder):
    n = indexer.index_folder(photo_folder)
    assert n == 4
    assert indexer.is_indexed()
    assert indexer.num_images() == 4
    assert str(photo_folder.resolve()) in indexer.indexed_folders

    results = indexer.search("red", top_k=10, use_hybrid=False)
    paths = [r["image_path"] for r in results]
    assert any("red1" in p for p in paths)
    assert results[0]["score"] > 0.8


def test_incremental_add_modify_move_duplicate(indexer, photo_folder, db):
    indexer.index_folder(photo_folder)
    before = indexer.num_images()

    # add a new file
    make_image(photo_folder / "sub" / "blue2.png", color=(40, 40, 210))
    indexer.index_folder(photo_folder)
    assert indexer.num_images() == before + 1

    # exact duplicate under a new name: no new embedding work, still one row per path
    import shutil
    shutil.copy(photo_folder / "red1.jpg", photo_folder / "red1_copy.jpg")
    indexer.index_folder(photo_folder)
    assert indexer.num_images() == before + 2

    # move a file: hash reuse keeps its vector
    (photo_folder / "green.jpg").rename(photo_folder / "green_moved.jpg")
    indexer.index_folder(photo_folder)
    assert indexer.num_images() == before + 2
    assert db.get_file_by_path(str((photo_folder / "green_moved.jpg").resolve())) is not None
    assert db.get_file_by_path(str((photo_folder / "green.jpg").resolve())) is None

    # delete a file
    (photo_folder / "blue1.png").unlink()
    indexer.index_folder(photo_folder)
    assert indexer.num_images() == before + 1


def test_cross_folder_duplicate_keeps_original(indexer, photo_folder, db, tmp_path):
    """Copying a file into another indexed folder must clone the row there,
    not delete the original row in the source folder."""
    import shutil
    indexer.index_folder(photo_folder)
    before = indexer.num_images()
    src_path = str((photo_folder / "red1.jpg").resolve())
    assert db.get_file_by_path(src_path) is not None

    other = tmp_path / "other"
    other.mkdir()
    shutil.copy(photo_folder / "red1.jpg", other / "red1_copy.jpg")
    indexer.index_folder(other)

    assert indexer.num_images() == before + 1
    assert db.get_file_by_path(src_path) is not None, "original row was deleted by cross-folder clone"
    assert db.get_file_by_path(str((other / "red1_copy.jpg").resolve())) is not None

    # re-indexing the source folder must not resurrect/delete anything either
    indexer.index_folder(photo_folder)
    assert db.get_file_by_path(src_path) is not None
    assert indexer.num_images() == before + 1


def test_dangling_row_without_vector_is_reconciled_on_boot(indexer, photo_folder, db, data_dir, model):
    """A crash between DB insert and FAISS save leaves a row with no vector.
    find_duplicates must not crash on it, and a reload must drop the row."""
    indexer.index_folder(photo_folder)
    before = indexer.num_images()
    dangling = db.insert_file({
        "path": str(photo_folder / "ghost.jpg"), "folder": str(photo_folder),
        "hash": "deadbeef", "mtime": 1.0, "size_bytes": 1, "width": 1, "height": 1,
        "date_taken": None, "camera_model": None, "gps_lat": None, "gps_lon": None,
        "ocr_text": "", "thumb": "", "indexed_at": "2026-01-01T00:00:00+00:00",
        "kind": "image", "pages": 1,
    })
    assert db.count_files() == before + 1

    # duplicates endpoint must tolerate the missing vector
    dups = indexer.find_duplicates()
    assert "exact" in dups and "near" in dups

    # reload: reconcile drops the dangling row
    from indexer import ImageIndexer
    indexer2 = ImageIndexer(model, db, index_dir=str(data_dir), use_ocr=False, classifier=None)
    assert indexer2.num_images() == before
    assert db.get_file(dangling) is None


def test_remove_folder(indexer, photo_folder, db):
    indexer.index_folder(photo_folder)
    removed = indexer.remove_folder(photo_folder)
    assert removed == 4
    assert indexer.num_images() == 0
    assert indexer.indexed_folders == []


def test_hybrid_text_search_uses_fts(indexer, photo_folder, db):
    indexer.index_folder(photo_folder)
    # simulate OCR output
    row = db.get_file_by_path(str((photo_folder / "green.jpg").resolve()))
    db.update_file(row["id"], {"ocr_text": "hello world invoice 12345"})
    results = indexer.search("invoice", top_k=10, use_hybrid=True)
    assert results[0]["image_path"].endswith("green.jpg")
    assert results[0]["text_score"] > 0.6


def test_search_by_image(indexer, photo_folder):
    indexer.index_folder(photo_folder)
    from PIL import Image
    probe = Image.new("RGB", (50, 50), color=(215, 28, 28))
    results = indexer.search_by_image(probe, top_k=2)
    assert len(results) == 2
    assert "red" in Path(results[0]["image_path"]).name


def test_duplicates_exact_and_near(indexer, photo_folder):
    import shutil
    shutil.copy(photo_folder / "red1.jpg", photo_folder / "exact_copy.jpg")
    indexer.index_folder(photo_folder)
    dups = indexer.find_duplicates(threshold=0.9)
    exact_hashes = [g["hash"] for g in dups["exact"]]
    assert len(exact_hashes) == 1
    assert dups["exact"][0]["count"] == 2
    near_counts = [g["count"] for g in dups["near"]]
    assert any(c >= 2 for c in near_counts)  # red1/red2 are near-identical


def test_timeline_and_browse(indexer, photo_folder, db):
    indexer.index_folder(photo_folder)
    buckets = indexer.timeline()
    assert len(buckets) >= 1
    assert sum(b["c"] for b in buckets) == 4

    page = indexer.browse(limit=2, offset=0)
    assert page["total"] == 4
    assert len(page["files"]) == 2


def test_tags_assigned(indexer, photo_folder, db):
    indexer.index_folder(photo_folder)
    tags = indexer.list_tags()
    assert isinstance(tags, list)
    # every file should have at least one tag row
    rows = db.query("SELECT COUNT(DISTINCT file_id) AS c FROM file_tags")
    assert rows[0]["c"] == 4


def test_thumbnails_created(indexer, photo_folder, data_dir):
    indexer.index_folder(photo_folder)
    thumbs = list((data_dir / "thumbs").glob("*.jpg"))
    assert len(thumbs) >= 3  # one per distinct content hash


def test_model_change_wipes_index(indexer, photo_folder, db, data_dir, model):
    indexer.index_folder(photo_folder)
    assert indexer.num_images() == 4
    # simulate a model change
    db.set_setting("model_name", "some-other-model")
    from indexer import ImageIndexer
    indexer2 = ImageIndexer(model, db, index_dir=str(data_dir), use_ocr=False)
    assert indexer2.num_images() == 0


def test_job_queue_processes_and_resumes(db, queue, photo_folder):
    processed = []

    def handler(payload, q):
        processed.append(payload["folder_path"])
        q.progress(q.snapshot()["job_id"], phase="working", total=1, processed=1)

    queue.register("noop", handler)
    queue.start()
    queue.enqueue("noop", {"folder_path": "x"})
    for _ in range(50):
        if processed:
            break
        time.sleep(0.05)
    assert processed == ["x"]
    jobs = db.list_jobs()
    assert jobs[0]["status"] == "done"

    # simulate a crash: a job left 'running' becomes pending again on start
    db.enqueue_job("noop", {"folder_path": "y"})
    db.claim_next_job()  # now 'running'
    resumed = db.reset_running_jobs()
    assert resumed == 1
    assert db.query_one("SELECT status FROM jobs ORDER BY id DESC LIMIT 1")["status"] == "pending"


def test_job_cancel(db, queue):
    started = []

    def handler(payload, q):
        started.append(True)
        import time as _t
        for _ in range(300):
            if q.cancel_requested:
                return
            _t.sleep(0.02)

    queue.register("slow", handler)
    queue.start()
    queue.enqueue("slow", {})
    for _ in range(50):
        if started:
            break
        time.sleep(0.02)
    queue.request_cancel()
    time.sleep(0.5)
    job = db.list_jobs()[0]
    assert job["status"] == "cancelled"


def test_job_pause_resume(db, queue):
    import threading

    entered = threading.Event()
    release = threading.Event()

    def handler(payload, q):
        entered.set()
        job_id = q.snapshot()["job_id"]
        for _ in range(300):
            q.wait_if_paused(job_id)
            if q.cancel_requested or release.is_set():
                return
            time.sleep(0.02)

    queue.register("slow", handler)
    queue.start()
    queue.enqueue("slow", {})
    assert entered.wait(timeout=5)
    job_id = db.list_jobs()[0]["id"]

    # pause: the worker blocks inside wait_if_paused, the job stays 'running'
    assert db.pause_job(job_id)
    time.sleep(0.3)
    job = db.query_one("SELECT status, phase FROM jobs WHERE id = ?", (job_id,))
    assert job["status"] == "running" and job["phase"] == "paused"
    assert not db.pause_job(job_id)  # already paused

    # resume lets the handler finish and the worker marks the job done
    assert db.resume_job(job_id)
    release.set()
    for _ in range(50):
        if db.query_one("SELECT status FROM jobs WHERE id = ?", (job_id,))["status"] == "done":
            break
        time.sleep(0.05)
    assert db.query_one("SELECT status FROM jobs WHERE id = ?", (job_id,))["status"] == "done"
    assert not db.pause_job(job_id)  # finished jobs cannot be paused


def test_job_cancel_while_paused(db, queue):
    import threading

    entered = threading.Event()

    def handler(payload, q):
        entered.set()
        job_id = q.snapshot()["job_id"]
        for _ in range(300):
            q.wait_if_paused(job_id)
            if q.cancel_requested:
                return
            time.sleep(0.02)

    queue.register("slow", handler)
    queue.start()
    queue.enqueue("slow", {})
    assert entered.wait(timeout=5)
    job_id = db.list_jobs()[0]["id"]
    assert db.pause_job(job_id)
    time.sleep(0.2)

    queue.request_cancel(job_id)
    time.sleep(0.5)
    job = db.query_one("SELECT status FROM jobs WHERE id = ?", (job_id,))
    assert job["status"] == "cancelled"


def _make_pdf(path, text="Invoice for consulting services, payment due in 30 days."):
    import pymupdf
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), text)
    doc.save(str(path))
    doc.close()
    return path


def test_pdf_and_text_docs_indexed_and_searchable(db, indexer, queue, tmp_path):
    folder = tmp_path / "docs"
    folder.mkdir()
    _make_pdf(folder / "invoice.pdf", "Invoice for consulting services, payment due in 30 days.")
    (folder / "notes.md").write_text("# Shopping list\n\n- coffee beans\n- oat milk\n", encoding="utf-8")
    make_image(folder / "red.jpg", color=(220, 30, 30))

    queue.register("index_folder", lambda payload, q: indexer.index_folder(
        payload["folder_path"], queue=q, job_id=q.snapshot().get("job_id")))
    queue.start()
    queue.enqueue("index_folder", {"folder_path": str(folder)})
    for _ in range(300):
        row = db.query_one("SELECT status FROM jobs ORDER BY id DESC LIMIT 1")
        if row and row["status"] == "done":
            break
        time.sleep(0.05)
    assert db.count_files() == 3

    pdf_row = db.query_one("SELECT * FROM files WHERE path LIKE '%.pdf'")
    assert pdf_row["kind"] == "pdf" and pdf_row["pages"] == 1
    assert "payment due" in pdf_row["ocr_text"]
    assert pdf_row["thumb"] and (Path(indexer.thumbs_dir) / pdf_row["thumb"]).exists()

    md_row = db.query_one("SELECT * FROM files WHERE path LIKE '%.md'")
    assert md_row["kind"] == "doc" and "coffee beans" in md_row["ocr_text"]

    # FTS/hybrid search finds the PDF by its text content
    results = indexer.search("payment due", top_k=10, use_hybrid=True)
    assert any(r["image_path"].endswith("invoice.pdf") and r["text_score"] > 0 for r in results)
    # and the markdown file
    results = indexer.search("oat milk", top_k=10, use_hybrid=True)
    assert any(r["image_path"].endswith("notes.md") for r in results)

    # browse by kind
    docs, total = db.list_files(kind="doc")
    assert total == 2
    imgs, total_i = db.list_files(kind="image")
    assert total_i == 1

    # similar search rejects non-images
    try:
        indexer.search_similar(str(folder / "invoice.pdf"))
        assert False, "expected ValueError"
    except ValueError:
        pass


def test_location_clusters(db, indexer, queue, tmp_path):
    from PIL.ExifTags import IFD
    from PIL.TiffImagePlugin import IFDRational
    folder = tmp_path / "gps"
    folder.mkdir()
    for i in range(3):
        img = Image.new("RGB", (60, 40), color=(10 * i, 100, 200))
        exif = Image.Exif()
        exif[IFD.GPSInfo] = {
            1: b"N", 2: (IFDRational(48), IFDRational(30), IFDRational(0)),
            3: b"E", 4: (IFDRational(11), IFDRational(36), IFDRational(0)),
        }
        img.save(folder / f"g{i}.jpg", exif=exif)
    # one photo ~1 km away: must form its own cluster
    img = Image.new("RGB", (60, 40), color=(200, 10, 10))
    exif = Image.Exif()
    exif[IFD.GPSInfo] = {
        1: b"N", 2: (IFDRational(48), IFDRational(31), IFDRational(0)),
        3: b"E", 4: (IFDRational(11), IFDRational(36), IFDRational(0)),
    }
    img.save(folder / "far.jpg", exif=exif)
    img2 = Image.new("RGB", (60, 40), color=(5, 5, 5))  # no GPS
    img2.save(folder / "nogps.jpg")

    queue.register("index_folder", lambda payload, q: indexer.index_folder(
        payload["folder_path"], queue=q, job_id=q.snapshot().get("job_id")))
    queue.start()
    queue.enqueue("index_folder", {"folder_path": str(folder)})
    for _ in range(300):
        row = db.query_one("SELECT status FROM jobs ORDER BY id DESC LIMIT 1")
        if row and row["status"] == "done":
            break
        time.sleep(0.05)

    clusters = indexer.locations()
    assert len(clusters) == 2  # the 3 nearby photos share one ~100 m cell, the far one is separate
    assert clusters[0]["c"] == 3
    assert clusters[0]["key"]
    assert clusters[0]["sample_path"].endswith(".jpg")
    files, total = db.list_files(cluster=clusters[0]["key"])
    assert total == 3
    files, total_far = db.list_files(cluster=clusters[1]["key"])
    assert total_far == 1


def test_modify_file_in_place_reindexes(db, indexer, queue, photo_folder):
    queue.register("index_folder", lambda payload, q: indexer.index_folder(
        payload["folder_path"], queue=q, job_id=q.snapshot().get("job_id")))
    queue.start()
    folder = photo_folder
    queue.enqueue("index_folder", {"folder_path": str(folder)})
    for _ in range(300):
        if db.count_files() == 4:
            break
        time.sleep(0.05)
    assert db.count_files() == 4
    first_hash = db.query_one("SELECT hash FROM files WHERE path LIKE '%red1.jpg'")["hash"]

    # change the file content in place (same path, new bytes)
    make_image(folder / "red1.jpg", color=(30, 30, 220), text="edited")
    os.utime(folder / "red1.jpg", (time.time() + 5, time.time() + 5))

    queue.enqueue("index_folder", {"folder_path": str(folder)})
    for _ in range(300):
        jobs = db.list_jobs(3)
        if jobs[0]["status"] in ("done", "failed") and jobs[0]["processed"] > 0:
            break
        time.sleep(0.05)
    rows = db.query("SELECT * FROM files")
    assert len(rows) == 4, f"expected 4 rows after in-place edit, got {len(rows)}"
    new_hash = db.query_one("SELECT hash FROM files WHERE path LIKE '%red1.jpg'")["hash"]
    assert new_hash != first_hash
    assert db.query_one("SELECT status FROM jobs ORDER BY id DESC LIMIT 1")["status"] == "done"


def test_model_wipe_clears_tombstones_so_reused_ids_stay_searchable(indexer, photo_folder, db, data_dir, model):
    """Regression: after a model wipe, new rows reuse ids 1..n; stale tombstones
    must be cleared or every re-indexed file is invisible to search."""
    indexer.index_folder(photo_folder)
    ids = [r["id"] for r in db.query("SELECT id FROM files")]
    indexer.remove_vector_ids(ids)  # tombstone everything
    assert indexer.tombstones
    # simulate a model change wipe
    db.set_setting("model_name", "some-other-model")
    from indexer import ImageIndexer
    indexer2 = ImageIndexer(model, db, index_dir=str(data_dir), use_ocr=False)
    assert indexer2.num_images() == 0
    assert indexer2.tombstones == set()
    assert db.query_one("SELECT COUNT(*) c FROM vector_tombstones")["c"] == 0
    # re-index: reused ids must be searchable, not filtered as tombstoned
    indexer2.index_folder(photo_folder)
    results = indexer2.search("red", top_k=10)
    assert len(results) == 4


def test_enqueue_dedupes_identical_pending_jobs(db, queue):
    queue.register("noop", lambda payload, q: None)
    queue.start()
    a, a_created = queue.enqueue("index_folder", {"folder_path": "x"})
    b, b_created = queue.enqueue("index_folder", {"folder_path": "x"})
    c, c_created = queue.enqueue("index_folder", {"folder_path": "y"})
    assert a == b and a_created and not b_created
    assert c != a and c_created
    active = db.query_one("SELECT COUNT(*) c FROM jobs WHERE type='index_folder' AND status IN ('pending','running')")["c"]
    assert active == 2  # the worker may already have claimed one; either way no duplicates


def test_reset_clears_tombstones_and_model_marker(indexer, photo_folder, db, model):
    indexer.index_folder(photo_folder)
    indexer.remove_vector_ids([r["id"] for r in db.query("SELECT id FROM files")])
    indexer.reset_index()
    assert indexer.tombstones == set()
    assert db.get_setting("model_name") == model.model_name

def test_reopen_existing_db_runs_migrations_idempotently(tmp_path):
    """Regression: VIRTUAL generated columns are hidden from PRAGMA table_info,
    so the sort_date migration check must use table_xinfo or reopening an
    existing database crashes with 'duplicate column name'."""
    from db import Database
    p = tmp_path / "sightline.db"
    db1 = Database(p)
    db1.close()
    db2 = Database(p)  # must not raise
    cols = {r["name"] for r in db2.conn.execute("PRAGMA table_xinfo(files)").fetchall()}
    assert "sort_date" in cols
    db2.close()
