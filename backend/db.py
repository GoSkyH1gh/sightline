"""SQLite storage layer for Sightline.

All structured metadata lives here (files, folders, tags, jobs, settings).
FAISS only stores vectors; every vector is linked to a row in `files` by id.
OCR text is mirrored into an FTS5 virtual table for full-text search.
"""

import json
import os
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS folders (
    path TEXT PRIMARY KEY,
    added_at TEXT NOT NULL,
    watch INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT UNIQUE NOT NULL,
    folder TEXT NOT NULL,
    hash TEXT NOT NULL,
    mtime REAL NOT NULL,
    size_bytes INTEGER,
    width INTEGER,
    height INTEGER,
    date_taken TEXT,
    camera_model TEXT,
    gps_lat REAL,
    gps_lon REAL,
    ocr_text TEXT NOT NULL DEFAULT '',
    thumb TEXT,
    indexed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder);
CREATE INDEX IF NOT EXISTS idx_files_hash ON files(hash);
CREATE INDEX IF NOT EXISTS idx_files_date ON files(date_taken);

CREATE VIRTUAL TABLE IF NOT EXISTS ocr_fts USING fts5(
    ocr_text,
    content='files',
    content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS files_ai AFTER INSERT ON files BEGIN
    INSERT INTO ocr_fts(rowid, ocr_text) VALUES (new.id, new.ocr_text);
END;
CREATE TRIGGER IF NOT EXISTS files_ad AFTER DELETE ON files BEGIN
    INSERT INTO ocr_fts(ocr_fts, rowid, ocr_text) VALUES('delete', old.id, old.ocr_text);
END;
CREATE TRIGGER IF NOT EXISTS files_au AFTER UPDATE OF ocr_text ON files BEGIN
    INSERT INTO ocr_fts(ocr_fts, rowid, ocr_text) VALUES('delete', old.id, old.ocr_text);
    INSERT INTO ocr_fts(rowid, ocr_text) VALUES (new.id, new.ocr_text);
END;

CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS file_tags (
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    score REAL NOT NULL,
    PRIMARY KEY (file_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_file_tags_tag ON file_tags(tag_id);

CREATE TABLE IF NOT EXISTS vector_tombstones (
    id INTEGER PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | running | done | failed | cancelled
    phase TEXT NOT NULL DEFAULT 'queued',
    total INTEGER NOT NULL DEFAULT 0,
    processed INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, id);
"""

FILE_COLUMNS = (
    "id, path, folder, hash, mtime, size_bytes, width, height, date_taken, "
    "camera_model, gps_lat, gps_lon, ocr_text, thumb, indexed_at, kind, pages"
)
# list/search payloads never need the (up to 200 KB) OCR text; the document
# viewer fetches it separately via /api/file
FILE_COLUMNS_LITE = (
    "id, path, folder, hash, mtime, size_bytes, width, height, date_taken, "
    "camera_model, gps_lat, gps_lon, thumb, indexed_at, kind, pages"
)


def escape_like(s: str) -> str:
    """Escape LIKE wildcards so folder names containing % or _ don't over-match."""
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def path_prefix_pattern(folder: str) -> str:
    """LIKE pattern matching everything under a folder, separator-safe on Windows."""
    return escape_like(str(folder).rstrip("\\/")) + os.sep.replace("\\", "\\\\") + "%"


class Database:
    """Thread-safe wrapper around a single SQLite connection (WAL mode)."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        with self.lock:
            self.conn.executescript(SCHEMA)
            self._migrate()
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.conn.execute("PRAGMA foreign_keys=ON")
            self.conn.commit()

    def _migrate(self) -> None:
        """Add columns introduced after the initial schema (kind, pages for documents)."""
        # table_xinfo, not table_info: VIRTUAL generated columns (sort_date) are
        # "hidden" and invisible to table_info, which made this check re-run the
        # ALTER on every boot for existing databases -> "duplicate column name"
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_xinfo(files)").fetchall()}
        if "kind" not in cols:
            self.conn.execute("ALTER TABLE files ADD COLUMN kind TEXT NOT NULL DEFAULT 'image'")
        if "pages" not in cols:
            self.conn.execute("ALTER TABLE files ADD COLUMN pages INTEGER NOT NULL DEFAULT 1")
        if "sort_date" not in cols:
            # stored generated column so library pagination can use a real index
            # instead of sorting COALESCE(date_taken, indexed_at) per page
            self.conn.execute(
                "ALTER TABLE files ADD COLUMN sort_date TEXT GENERATED ALWAYS AS "
                "(COALESCE(date_taken, indexed_at)) VIRTUAL"
            )
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_files_sort ON files(sort_date DESC)")
        # expression indexes keep month-bucket and GPS-cluster queries off full
        # table scans at 100k+ rows (usable on the VIRTUAL sort_date column)
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_files_ym ON files(substr(sort_date, 1, 7))")
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_files_gps ON files(round(gps_lat, 3), round(gps_lon, 3))")
        # composite so folder-browsing pagination is index-ordered (no temp b-tree sort)
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_files_folder_sort ON files(folder, sort_date DESC)")
        # path lookups are COLLATE NOCASE (Windows paths), which can't use the
        # default BINARY unique index; give NOCASE its own index
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_files_path_nocase ON files(path COLLATE NOCASE)")
        self.conn.commit()

    def close(self):
        with self.lock:
            self.conn.close()

    def execute(self, sql: str, params: tuple = (), commit: bool = True) -> sqlite3.Cursor:
        with self.lock:
            cur = self.conn.execute(sql, params)
            if commit:
                self.conn.commit()
            return cur

    def executemany(self, sql: str, rows, commit: bool = True) -> None:
        with self.lock:
            self.conn.executemany(sql, rows)
            if commit:
                self.conn.commit()

    @contextmanager
    def transaction(self):
        """Group many writes into one fsync'd commit (batch indexing hot path)."""
        with self.lock:
            self.conn.execute("BEGIN")
            try:
                yield self.conn
                self.conn.commit()
            except Exception:
                self.conn.rollback()
                raise

    def query(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        with self.lock:
            return self.conn.execute(sql, params).fetchall()

    def query_one(self, sql: str, params: tuple = ()) -> Optional[sqlite3.Row]:
        with self.lock:
            return self.conn.execute(sql, params).fetchone()

    # --- settings ---------------------------------------------------------

    def get_setting(self, key: str, default: Any = None) -> Any:
        row = self.query_one("SELECT value FROM settings WHERE key = ?", (key,))
        if row is None:
            return default
        try:
            return json.loads(row["value"])
        except (ValueError, TypeError):
            return row["value"]

    def set_setting(self, key: str, value: Any, commit: bool = True) -> None:
        self.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, json.dumps(value)),
            commit=commit,
        )

    # --- folders ----------------------------------------------------------

    def add_folder(self, path: str) -> None:
        self.execute(
            "INSERT OR IGNORE INTO folders(path, added_at) VALUES (?, ?)",
            (str(path), utcnow()),
        )

    def remove_folder_row(self, path: str) -> None:
        self.execute("DELETE FROM folders WHERE path = ?", (str(path),))

    def list_folders(self) -> list[str]:
        return [r["path"] for r in self.query("SELECT path FROM folders ORDER BY added_at")]

    # --- files ------------------------------------------------------------

    def insert_file(self, row: dict, commit: bool = True) -> int:
        cur = self.execute(
            "INSERT INTO files(path, folder, hash, mtime, size_bytes, width, height, "
            "date_taken, camera_model, gps_lat, gps_lon, ocr_text, thumb, indexed_at, kind, pages) "
            "VALUES (:path, :folder, :hash, :mtime, :size_bytes, :width, :height, "
            ":date_taken, :camera_model, :gps_lat, :gps_lon, :ocr_text, :thumb, :indexed_at, :kind, :pages)",
            {**row, "kind": row.get("kind", "image"), "pages": row.get("pages", 1)},
            commit=commit,
        )
        return int(cur.lastrowid)

    def update_file(self, file_id: int, row: dict, commit: bool = True) -> None:
        cols = ", ".join(f"{k} = :{k}" for k in row)
        self.execute(f"UPDATE files SET {cols} WHERE id = :id", {**row, "id": file_id}, commit=commit)

    def delete_files_under(self, folder: str) -> int:
        cur = self.execute(
            "DELETE FROM files WHERE folder = ? OR path LIKE ? ESCAPE '\\'",
            (folder, path_prefix_pattern(folder)),
        )
        return cur.rowcount

    def delete_file_ids(self, ids: list[int]) -> int:
        if not ids:
            return 0
        removed = 0
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            marks = ",".join("?" for _ in chunk)
            cur = self.execute(f"DELETE FROM files WHERE id IN ({marks})", tuple(chunk))
            removed += cur.rowcount
        return removed

    def get_file(self, file_id: int) -> Optional[sqlite3.Row]:
        return self.query_one(f"SELECT {FILE_COLUMNS} FROM files WHERE id = ?", (file_id,))

    def get_file_by_path(self, path: str) -> Optional[sqlite3.Row]:
        # NOCASE: Windows paths are case-insensitive, client casing must not 404
        return self.query_one(
            f"SELECT {FILE_COLUMNS} FROM files WHERE path = ? COLLATE NOCASE", (str(path),)
        )

    def files_by_ids(self, ids: list[int], columns: str = FILE_COLUMNS) -> dict[int, sqlite3.Row]:
        if not ids:
            return {}
        out: dict[int, sqlite3.Row] = {}
        for start in range(0, len(ids), 500):  # SQLite caps bound variables (~999)
            chunk = ids[start:start + 500]
            marks = ",".join("?" for _ in chunk)
            rows = self.query(f"SELECT {columns} FROM files WHERE id IN ({marks})", tuple(chunk))
            out.update({r["id"]: r for r in rows})
        return out

    def find_by_hash(self, file_hash: str) -> Optional[sqlite3.Row]:
        return self.query_one(f"SELECT {FILE_COLUMNS} FROM files WHERE hash = ? LIMIT 1", (file_hash,))

    def count_files(self) -> int:
        return int(self.query_one("SELECT COUNT(*) AS c FROM files")["c"])

    def list_files(self, folder: Optional[str] = None, tag: Optional[str] = None,
                   month: Optional[str] = None, limit: int = 200, offset: int = 0,
                   cluster: Optional[str] = None, kind: Optional[str] = None,
                   include_ocr: bool = False) -> tuple[list[sqlite3.Row], int]:
        where, params = "1=1", []
        if folder:
            # folder always stores the indexed root, so this hits idx_files_folder;
            # the old `OR path LIKE` branch forced a full scan on every page
            where += " AND folder = ?"
            params += [folder]
        if tag:
            where += " AND id IN (SELECT file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.name = ?)"
            params.append(tag)
        if month:
            where += " AND substr(sort_date, 1, 7) = ?"
            params.append(month)
        if cluster:
            lat_s, lon_s = cluster.split(",")
            where += " AND round(gps_lat, 3) = ? AND round(gps_lon, 3) = ?"
            params += [float(lat_s), float(lon_s)]
        if kind == "image":
            where += " AND kind = 'image'"
        elif kind == "doc":
            where += " AND kind <> 'image'"
        cols = FILE_COLUMNS if include_ocr else FILE_COLUMNS_LITE
        total = int(self.query_one(f"SELECT COUNT(*) AS c FROM files WHERE {where}", tuple(params))["c"])
        rows = self.query(
            f"SELECT {cols} FROM files WHERE {where} "
            "ORDER BY sort_date DESC, id DESC LIMIT ? OFFSET ?",
            tuple(params) + (limit, offset),
        )
        return rows, total

    # --- full-text search ---------------------------------------------------

    @staticmethod
    def fts_query(query: str) -> Optional[str]:
        """Build a safe FTS5 MATCH expression: quoted tokens OR-ed together."""
        import re
        tokens = re.findall(r"[\w]+", query, re.UNICODE)
        if not tokens:
            return None
        return " OR ".join('"' + t.replace('"', '""') + '"' for t in tokens)

    def fts_search(self, query: str, limit: int = 2000) -> dict[int, float]:
        """Return {file_id: bm25 rank} (higher is better) for OCR text matches."""
        expr = self.fts_query(query)
        if not expr:
            return {}
        rows = self.query(
            "SELECT rowid AS id, bm25(ocr_fts) AS rank FROM ocr_fts "
            "WHERE ocr_fts MATCH ? ORDER BY rank LIMIT ?",
            (expr, limit),
        )
        return {r["id"]: -float(r["rank"]) for r in rows}

    # --- tags ---------------------------------------------------------------

    def add_tags(self, file_id: int, tags: list[tuple[str, float]], commit: bool = True) -> None:
        # one lookup for existing tag ids + one executemany; the old per-tag
        # INSERT+SELECT ran thousands of queries per 200-file batch
        if not tags:
            return
        names = list(dict.fromkeys(n for n, _ in tags))
        marks = ",".join("?" for _ in names)
        ids = {
            r["name"]: r["id"]
            for r in self.query(f"SELECT id, name FROM tags WHERE name IN ({marks})", tuple(names))
        }
        for name in names:
            if name not in ids:
                self.execute("INSERT OR IGNORE INTO tags(name) VALUES (?)", (name,), commit=False)
                ids[name] = self.query_one("SELECT id FROM tags WHERE name = ?", (name,))["id"]
        rows = [(file_id, ids[name], score) for name, score in tags]
        self.executemany(
            "INSERT OR REPLACE INTO file_tags(file_id, tag_id, score) VALUES (?, ?, ?)", rows, commit=commit
        )

    def clear_tags(self, file_id: int) -> None:
        self.execute("DELETE FROM file_tags WHERE file_id = ?", (file_id,))

    def list_tags(self, limit: int = 60) -> list[dict]:
        rows = self.query(
            "SELECT t.name, COUNT(*) AS count, AVG(ft.score) AS avg_score "
            "FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
            "GROUP BY t.name ORDER BY count DESC, t.name LIMIT ?",
            (limit,),
        )
        return [dict(r) for r in rows]

    def tags_for_files(self, ids: list[int]) -> dict[int, list[dict]]:
        if not ids:
            return {}
        rows = []
        for start in range(0, len(ids), 500):  # SQLite caps bound variables (~999)
            chunk = ids[start:start + 500]
            marks = ",".join("?" for _ in chunk)
            rows.extend(self.query(
                f"SELECT ft.file_id, t.name, ft.score FROM file_tags ft "
                f"JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id IN ({marks}) "
                f"ORDER BY ft.score DESC",
                tuple(chunk),
            ))
        out: dict[int, list[dict]] = {}
        for r in rows:
            out.setdefault(r["file_id"], []).append({"name": r["name"], "score": r["score"]})
        return out

    # --- duplicates / timeline / locations -----------------------------------

    def duplicate_hash_groups(self) -> list[dict]:
        rows = self.query(
            "SELECT hash, COUNT(*) AS c FROM files GROUP BY hash HAVING c > 1 "
            "ORDER BY c DESC, hash LIMIT 200"
        )
        groups = []
        for r in rows:
            # cap members per group: one viral hash (e.g. a blank screenshot)
            # must not push megabytes of rows into the duplicates payload
            files = self.query(
                f"SELECT {FILE_COLUMNS_LITE} FROM files WHERE hash = ? ORDER BY path LIMIT 100", (r["hash"],)
            )
            groups.append({"kind": "exact", "hash": r["hash"], "count": r["c"],
                           "files": [dict(f) for f in files]})
        return groups

    def timeline_buckets(self) -> list[dict]:
        rows = self.query(
            "SELECT substr(sort_date, 1, 7) AS ym, COUNT(*) AS c, "
            "MIN(id) AS sample_id FROM files "
            "GROUP BY ym ORDER BY ym DESC"
        )
        return [dict(r) for r in rows]

    def location_clusters(self, precision: int = 3) -> list[dict]:
        """Grid-cluster GPS points (~100 m cells at precision 3) with a stable key."""
        rows = self.query(
            f"SELECT round(gps_lat, {precision}) AS lat, round(gps_lon, {precision}) AS lon, "
            "AVG(gps_lat) AS mean_lat, AVG(gps_lon) AS mean_lon, "
            "COUNT(*) AS c, MIN(id) AS sample_id FROM files "
            "WHERE gps_lat IS NOT NULL AND gps_lon IS NOT NULL "
            "GROUP BY lat, lon ORDER BY c DESC LIMIT 200"
        )
        out = []
        for r in rows:
            d = dict(r)
            d["key"] = f"{d['lat']},{d['lon']}"
            out.append(d)
        return out

    # --- jobs ---------------------------------------------------------------

    def enqueue_job(self, type_: str, payload: dict) -> int:
        now = utcnow()
        cur = self.execute(
            "INSERT INTO jobs(type, payload, status, phase, created_at, updated_at) "
            "VALUES (?, ?, 'pending', 'queued', ?, ?)",
            (type_, json.dumps(payload), now, now),
        )
        return int(cur.lastrowid)

    def enqueue_job_dedup(self, type_: str, payload: dict) -> tuple[int, bool]:
        """Insert a pending job unless an identical pending/running one exists.

        Single locked statement, so an API call and a watcher burst racing for
        the same folder cannot stack duplicate jobs (check-then-insert could).
        Returns (job_id, created)."""
        now = utcnow()
        payload_json = json.dumps(payload, sort_keys=True)
        with self.lock:
            cur = self.conn.execute(
                "INSERT INTO jobs(type, payload, status, phase, created_at, updated_at) "
                "SELECT ?, ?, 'pending', 'queued', ?, ? "
                "WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE type = ? "
                "AND status IN ('pending', 'running') AND payload = ?)",
                (type_, payload_json, now, now, type_, payload_json),
            )
            if cur.rowcount:
                self.conn.commit()
                return int(cur.lastrowid), True
            row = self.conn.execute(
                "SELECT id FROM jobs WHERE type = ? AND status IN ('pending', 'running') AND payload = ? "
                "ORDER BY id LIMIT 1",
                (type_, payload_json),
            ).fetchone()
            self.conn.commit()
            return int(row["id"]), False

    def has_pending_job(self, type_: str, payload_key: str, payload_value: str) -> bool:
        rows = self.query(
            "SELECT payload FROM jobs WHERE type = ? AND status IN ('pending', 'running')",
            (type_,),
        )
        return any(json.loads(r["payload"]).get(payload_key) == payload_value for r in rows)

    def claim_next_job(self) -> Optional[sqlite3.Row]:
        with self.lock:
            row = self.conn.execute(
                "SELECT * FROM jobs WHERE status = 'pending' ORDER BY id LIMIT 1"
            ).fetchone()
            if row is None:
                return None
            self.conn.execute(
                "UPDATE jobs SET status = 'running', phase = 'starting', updated_at = ? WHERE id = ?",
                (utcnow(), row["id"]),
            )
            self.conn.commit()
            return self.conn.execute("SELECT * FROM jobs WHERE id = ?", (row["id"],)).fetchone()

    def update_job(self, job_id: int, **fields) -> None:
        fields["updated_at"] = utcnow()
        cols = ", ".join(f"{k} = ?" for k in fields)
        self.execute(f"UPDATE jobs SET {cols} WHERE id = ?", tuple(fields.values()) + (job_id,))

    def finish_job(self, job_id: int, status: str, error: Optional[str] = None) -> None:
        self.update_job(job_id, status=status, phase=status, error=error)

    def list_jobs(self, limit: int = 20) -> list[dict]:
        rows = self.query("SELECT * FROM jobs ORDER BY id DESC LIMIT ?", (limit,))
        out = []
        for r in rows:
            d = dict(r)
            d["payload"] = json.loads(d["payload"])
            out.append(d)
        return out

    def cancel_pending_or_running(self, job_id: Optional[int] = None) -> int:
        """Mark jobs cancelled. If job_id is None, cancel all pending and the running one."""
        if job_id is not None:
            cur = self.execute(
                "UPDATE jobs SET status = 'cancelled', phase = 'cancelled', updated_at = ? "
                "WHERE id = ? AND status IN ('pending', 'running')",
                (utcnow(), job_id),
            )
            return cur.rowcount
        cur = self.execute(
            "UPDATE jobs SET status = 'cancelled', phase = 'cancelled', updated_at = ? "
            "WHERE status IN ('pending', 'running')",
            (utcnow(),),
        )
        return cur.rowcount

    def pause_job(self, job_id: int) -> bool:
        """Pause a running job. Status stays 'running' so the worker does not
        re-claim it; the handler blocks in wait_if_paused until resumed."""
        cur = self.execute(
            "UPDATE jobs SET phase = 'paused', updated_at = ? "
            "WHERE id = ? AND status = 'running' AND phase != 'paused'",
            (utcnow(), job_id),
        )
        return cur.rowcount > 0

    def resume_job(self, job_id: int) -> bool:
        cur = self.execute(
            "UPDATE jobs SET phase = 'running', updated_at = ? "
            "WHERE id = ? AND status = 'running' AND phase = 'paused'",
            (utcnow(), job_id),
        )
        return cur.rowcount > 0

    def reset_running_jobs(self) -> int:
        """Called at startup: anything left 'running' from a previous process goes back to pending."""
        cur = self.execute(
            "UPDATE jobs SET status = 'pending', phase = 'queued', updated_at = ? WHERE status = 'running'",
            (utcnow(),),
        )
        # finished history is only useful for a while; prune so the table doesn't grow forever
        self.execute(
            "DELETE FROM jobs WHERE status IN ('done', 'failed', 'cancelled') "
            "AND updated_at < datetime('now', '-7 days')"
        )
        return cur.rowcount
