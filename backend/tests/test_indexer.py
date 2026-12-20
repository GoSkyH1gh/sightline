import time
from pathlib import Path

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
        for _ in range(100):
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
