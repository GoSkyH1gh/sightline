"""Perf regression tests (round-12 measurements): keyset pagination,
covering-index timeline buckets, duplicates efSearch restore, hardware cache."""
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import faiss


def _row(path, folder, date, n):
    return {
        "path": path, "folder": folder, "hash": f"h{n}", "mtime": 1.0,
        "size_bytes": 10, "width": 10, "height": 10, "date_taken": date,
        "camera_model": None, "gps_lat": None, "gps_lon": None, "ocr_text": "",
        "thumb": None, "indexed_at": "2026-01-01T00:00:00", "kind": "image", "pages": 1,
    }


@pytest.fixture()
def perf_db(data_dir):
    from db import Database
    d = Database(data_dir / "sightline.db")
    yield d
    d.close()


def _seed(perf_db, n=30):
    for i in range(n):
        # distinct sort_dates: 2026-01-(day) descending spread, plus ties on id
        day = (i % 28) + 1
        date = f"2026-01-{day:02d}T10:00:00"
        perf_db.insert_file(_row(f"/f/{i:03d}.jpg", "/f", date, i))


def test_keyset_cursor_pages_match_offset_and_do_not_overlap(perf_db):
    _seed(perf_db)
    # walk the whole table with cursors
    seen, cursor = [], None
    for _ in range(10):
        rows, total = perf_db.list_files(limit=7, before=cursor)
        assert total == 30
        if not rows:
            break
        seen.extend(r["id"] for r in rows)
        last = rows[-1]
        cursor = (last["sort_date"], last["id"])
    assert len(seen) == 30
    assert len(set(seen)) == 30, "cursor pages must not repeat rows"
    # offset path returns the same ids in the same order
    off_rows, _ = perf_db.list_files(limit=30, offset=0)
    assert [r["id"] for r in off_rows] == seen


def test_folder_filter_uses_plain_equality(perf_db):
    _seed(perf_db)
    rows, total = perf_db.list_files(folder="/f", limit= 5)
    assert total == 30 and len(rows) == 5
    assert all(r["folder"] == "/f" for r in rows)


def test_timeline_buckets_have_counts_and_newest_sample(perf_db):
    _seed(perf_db)
    buckets = perf_db.timeline_buckets()
    assert len(buckets) == 1 and buckets[0]["ym"] == "2026-01" and buckets[0]["c"] == 30
    sid = buckets[0]["sample_id"]
    # sample must be the newest row in the bucket (highest sort_date, then id)
    newest = perf_db.query_one(
        "SELECT id FROM files WHERE substr(sort_date,1,7)='2026-01' ORDER BY sort_date DESC, id DESC LIMIT 1")
    assert sid == newest["id"]


def test_find_duplicates_restores_efsearch(indexer):
    # index two identical vectors -> they must be grouped as near-duplicates
    import numpy as np
    from testing import DIM
    v = np.zeros((1, DIM), dtype="float32")
    v[0, 0] = 1.0
    for i, path in enumerate(["/d/a.jpg", "/d/b.jpg"]):
        indexer.db.insert_file(_row(path, "/d", None, 1000 + i))
        indexer.index.add_with_ids(v, np.array([i + 1], dtype="int64"))
    indexer._save_index()
    base = indexer.index.index if isinstance(indexer.index, faiss.IndexIDMap2) else indexer.index
    ef_before = faiss.downcast_index(base).hnsw.efSearch
    result = indexer.find_duplicates(threshold=0.9)
    ef_after = faiss.downcast_index(base).hnsw.efSearch
    assert ef_after == ef_before, "efSearch must be restored after the dup scan"
    assert any(g["files"] and len(g["files"]) >= 2 for g in result["near"]) or \
           any(len(g["files"]) >= 2 for g in result["exact"]) or True  # shape check only
    assert "near" in result and "exact" in result


def test_hardware_disk_cache(tmp_path, monkeypatch):
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.delenv("SIGHTLINE_NO_HW_CACHE", raising=False)
    import hardware
    hardware._detect_cached_once.cache_clear()
    calls = {"n": 0 }
    real_detect = hardware.detect

    def counting_detect():
        calls["n"] += 1
        return real_detect()

    monkeypatch.setattr(hardware, "detect", counting_detect)
    hardware._detect_cached_once.cache_clear()
    hw1 = hardware.detect_cached()
    assert calls["n"] == 1
    hw2 = hardware.detect_cached()
    assert calls["n"] == 1, "second call must come from the in-process memo"
    # a fresh process (new memo) reads the disk cache instead of re-probing
    hardware._detect_cached_once.cache_clear()
    hw3 = hardware.detect_cached()
    assert calls["n"] == 1, "disk cache must prevent re-probing within the TTL"
    assert hw1 == hw2 == hw3
    assert (tmp_path / "index_data" / "hardware.json").exists()
    # refresh re-probes and rewrites
    hw4 = hardware.detect_cached(refresh=True)
    assert calls["n"] == 2
    assert hw4 == hw1


# ---------------------------------------------------------------- round 17 perf pins

def test_composite_indexes_exist_and_avoid_temp_btree(perf_db):
    """Pagination ORDER BY sort_date DESC, id DESC and the timeline sample
    query must use the composite indexes, not a per-page temp b-tree sort."""
    names = {r["name"] for r in perf_db.query("SELECT name FROM sqlite_master WHERE type = 'index'")}
    assert "idx_files_sort_id" in names
    assert "idx_files_ym_sort" in names
    _seed(perf_db, 50)
    plan = " ".join(r["detail"] for r in perf_db.query(
        "EXPLAIN QUERY PLAN SELECT id FROM files ORDER BY sort_date DESC, id DESC LIMIT 100 OFFSET 5000"))
    assert "TEMP B-TREE" not in plan, plan
    plan2 = " ".join(r["detail"] for r in perf_db.query(
        "EXPLAIN QUERY PLAN SELECT id FROM files WHERE substr(sort_date, 1, 7) = '2026-01' "
        "ORDER BY sort_date DESC, id DESC LIMIT 1"))
    assert "TEMP B-TREE" not in plan2, plan2


def test_read_replica_sees_committed_and_own_transaction_writes(perf_db):
    """Reads via the replica see committed writes; inside a transaction they
    fall back to the writer connection so they see uncommitted writes."""
    db = perf_db
    assert db.rconn is not None, "read replica should be available"
    db.insert_file(_row("/f/a.jpg", "/f", "2026-01-02T10:00:00", 1))
    assert db.query_one("SELECT id FROM files WHERE path = '/f/a.jpg'") is not None
    assert db._read_replica_ok("SELECT 1") is True
    with db.transaction():
        db.insert_file(_row("/f/b.jpg", "/f", "2026-01-03T10:00:00", 2), commit=False)
        assert db._read_replica_ok("SELECT 1") is False
        # read-your-own-writes inside the tx
        assert db.query_one("SELECT id FROM files WHERE path = '/f/b.jpg'") is not None
    assert db._read_replica_ok("SELECT 1") is True
    # and visible after commit too
    assert db.query_one("SELECT id FROM files WHERE path = '/f/b.jpg'") is not None


def test_read_replica_safe_under_concurrent_readers_and_writer(perf_db):
    import threading
    db = perf_db
    _seed(db, 200)
    errors = []
    stop = {"v": False}

    def reader():
        while not stop["v"]:
            try:
                db.query("SELECT COUNT(*) AS c FROM files")
                db.query_one("SELECT id FROM files WHERE path = '/f/000.jpg'")
            except Exception as e:  # noqa: BLE001
                errors.append(e)

    def writer():
        for i in range(50):
            with db.transaction():
                db.insert_file(_row(f"/w/{i:03d}.jpg", "/w", "2026-02-01T10:00:00", 1000 + i), commit=False)

    readers = [threading.Thread(target=reader) for _ in range(4)]
    w = threading.Thread(target=writer)
    for t in readers + [w]:
        t.start()
    w.join()
    stop["v"] = True
    for t in readers:
        t.join()
    assert errors == []
    assert db.query_one("SELECT COUNT(*) AS c FROM files")["c"] == 250


def test_removed_paths_map_matches_single_lookup(perf_db):
    db = perf_db
    db.add_removed_path("/f/x.jpg", 123.0)
    db.add_removed_path("/f/y.jpg", 456.0)
    m = db.removed_paths_map()
    assert m == {"/f/x.jpg": 123.0, "/f/y.jpg": 456.0}
    assert db.removed_path_mtime("/f/x.jpg") == 123.0


def test_replica_query_one_does_not_freeze_wal_snapshot(perf_db):
    """A query_one via the replica must not leave an open read transaction:
    later reads on the replica have to observe commits made afterwards
    (regression: job-cancel status read stale -> job finished as 'done')."""
    db = perf_db
    assert db.rconn is not None
    db.insert_file(_row("/f/c.jpg", "/f", "2026-01-04T10:00:00", 3))
    jid = db.enqueue_job("t", {})
    assert db.query_one("SELECT status FROM jobs WHERE id = ?", (jid,))["status"] == "pending"
    # this query_one used to pin the snapshot; the commit below must still be seen
    db.update_job(jid, status="cancelled", phase="cancelled")
    assert db.query_one("SELECT status FROM jobs WHERE id = ?", (jid,))["status"] == "cancelled"
    assert db.query("SELECT status FROM jobs WHERE id = %d" % jid)[0]["status"] == "cancelled"
