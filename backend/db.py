"""SQLite storage layer for Sightline.

All structured metadata lives here (files, folders, jobs, settings).
FAISS only stores vectors; every vector is linked to a row in `files` by id.
OCR text is mirrored into an FTS5 virtual table for full-text search.
"""

import json
import os
import re
import sqlite3
import threading
import time

_TOUCHES_FILES_RE = re.compile('files')  # any write touching the files table invalidates the cached count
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

CREATE TABLE IF NOT EXISTS vector_tombstones (
    id INTEGER PRIMARY KEY
);
-- paths the user explicitly removed from the index: re-scans skip them
-- until the file changes on disk (mtime moves)
CREATE TABLE IF NOT EXISTS removed_paths (
    path TEXT PRIMARY KEY,
    mtime REAL NOT NULL,
    removed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | running | done | failed | cancelled
    phase TEXT NOT NULL DEFAULT 'queued',
    phase_args TEXT,  -- JSON detail for composed phases (never parse the English phase string)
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
# whitelists for f-string column interpolation: a bad column name must raise,
# not reach the SQL parser (asserts vanish under python -O)
_FILE_COLUMNS_SET = {c.strip() for c in FILE_COLUMNS.split(",")}
_FILE_COLUMNS_LITE_SET = {c.strip() for c in FILE_COLUMNS_LITE.split(",")}
_JOB_COLUMNS_SET = {"id", "type", "payload", "status", "phase", "phase_args", "total", "processed",
                    "error", "created_at", "updated_at"}


class Database:
    """Thread-safe wrapper around a single SQLite connection (WAL mode)."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.rlock = threading.Lock()  # guards the read-replica connection
        self._tx_depth = 0
        self._pending_writes = False
        self.rconn = None
        self.conn = self._connect()
        try:
            self._init_schema()
        except sqlite3.DatabaseError:
            # a corrupt database (truncated write, bad disk) must not brick the
            # app: move it aside for inspection and start fresh
            self.conn.close()
            ts = datetime.now().strftime("%Y%m%d-%H%M%S")
            orig = self.path
            moved = True
            for suffix in ("", "-wal", "-shm"):
                src = Path(str(orig) + suffix)
                if src.exists():
                    try:
                        os.replace(src, src.with_name(src.name + f".corrupt-{ts}"))
                    except OSError:
                        if suffix == "":
                            moved = False
            if moved:
                print(f"[db] Database was corrupt; moved it aside as {orig.name}.corrupt-{ts}, starting fresh")
            else:
                # the corrupt file couldn't be renamed (AV lock, read-only dir):
                # start fresh at a suffixed path instead of crashing
                self.path = Path(str(orig) + f".fresh-{ts}")
                print(f"[db] Database was corrupt and couldn't be moved aside; starting fresh at {self.path.name}")
            self.conn = self._connect()
            self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _open_reader(self) -> None:
        """Second, read-only connection for pure SELECTs outside any
        transaction. WAL readers never block the writer, so pagination and
        search stop serializing behind the indexer's batch commits."""
        try:
            r = sqlite3.connect(str(self.path), check_same_thread=False)
            r.row_factory = sqlite3.Row
            r.execute("PRAGMA busy_timeout=5000")
            r.execute("PRAGMA query_only=ON")  # a misrouted write fails loudly
            self.rconn = r
        except sqlite3.Error:
            self.rconn = None  # fall back to the single connection

    def _init_schema(self) -> None:
        with self.lock:
            self.conn.executescript(SCHEMA)
            self._migrate()
            self.conn.execute("PRAGMA journal_mode=WAL")
            # a second process on the same data dir must wait, not fail instantly
            self.conn.execute("PRAGMA busy_timeout=5000")
            self.conn.execute("PRAGMA foreign_keys=ON")
            self.conn.commit()
            self._open_reader()

    def _migrate(self) -> None:
        """Add columns introduced after the initial schema (kind, pages for documents)."""
        # table_xinfo, not table_info: VIRTUAL generated columns (sort_date) are
        # "hidden" and invisible to table_info, which made this check re-run the
        # ALTER on every boot for existing databases -> "duplicate column name"
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_xinfo(files)").fetchall()}
        jcols = {r["name"] for r in self.conn.execute("PRAGMA table_xinfo(jobs)").fetchall()}
        if "phase_args" not in jcols:
            self.conn.execute("ALTER TABLE jobs ADD COLUMN phase_args TEXT")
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
        # composite so folder+month COUNT/browse stays on the index at 100k+ rows
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_files_folder_ym ON files(folder, substr(sort_date, 1, 7))"
        )
        # path lookups are COLLATE NOCASE (Windows paths), which can't use the
        # default BINARY unique index; give NOCASE its own index
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_files_path_nocase ON files(path COLLATE NOCASE)")
        # composite (sort_date, id): ORDER BY sort_date DESC, id DESC (keyset
        # AND offset pagination) then walks the index directly instead of
        # building a temp b-tree per page at 50k+ rows
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_files_sort_id ON files(sort_date DESC, id DESC)")
        # composite month index: the per-bucket sample query in timeline_buckets
        # becomes an index seek instead of sorting the whole month bucket
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_files_ym_sort ON files(substr(sort_date, 1, 7), sort_date DESC, id DESC)"
        )
        self.conn.commit()

    def close(self):
        with self.lock:
            self.conn.close()
        with self.rlock:
            if self.rconn is not None:
                self.rconn.close()
                self.rconn = None

    def execute(self, sql: str, params: tuple = (), commit: bool = True) -> sqlite3.Cursor:
        if _TOUCHES_FILES_RE.search(sql):
            self._count_cache = None
        if not commit:
            self._pending_writes = True
        with self.lock:
            if commit and self._tx_depth > 0:
                # committing here would commit the CALLER's open transaction early
                raise RuntimeError("execute(commit=True) inside an open transaction")
            cur = self.conn.execute(sql, params)
            if commit:
                self.conn.commit()
                self._pending_writes = False
            return cur

    def executemany(self, sql: str, rows, commit: bool = True) -> None:
        if _TOUCHES_FILES_RE.search(sql):
            self._count_cache = None
        if not commit:
            self._pending_writes = True
        with self.lock:
            if commit and self._tx_depth > 0:
                raise RuntimeError("executemany(commit=True) inside an open transaction")
            self.conn.executemany(sql, rows)
            if commit:
                self.conn.commit()
                self._pending_writes = False

    @contextmanager
    def transaction(self):
        """Group many writes into one fsync'd commit (batch indexing hot path)."""
        with self.lock:
            if self._tx_depth > 0:
                raise RuntimeError("db.transaction() nested inside an open transaction")
            self._tx_depth += 1
            self.conn.execute("BEGIN")
            try:
                yield self.conn
                self.conn.commit()
                self._pending_writes = False
            except Exception:
                self.conn.rollback()
                self._pending_writes = False
                raise
            finally:
                self._tx_depth -= 1

    def _read_replica_ok(self, sql: str) -> bool:
        # only pure SELECTs with no open transaction and no uncommitted
        # writes go to the replica — inside a tx the writer connection must
        # be used so reads see their own uncommitted writes
        return (self.rconn is not None and self._tx_depth == 0
                and not self._pending_writes
                and sql.lstrip()[:6].upper() == "SELECT")

    def query(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        if self._read_replica_ok(sql):
            with self.rlock:
                if self.rconn is None:
                    pass  # closed at shutdown; fall through to the write conn
                else:
                    cur = self.rconn.execute(sql, params)
                    rows = cur.fetchall()
                    cur.close()  # release the read snapshot immediately
                    return rows
        with self.lock:
            return self.conn.execute(sql, params).fetchall()

    def query_one(self, sql: str, params: tuple = ()) -> Optional[sqlite3.Row]:
        if self._read_replica_ok(sql):
            with self.rlock:
                if self.rconn is None:
                    pass
                else:
                    cur = self.rconn.execute(sql, params)
                    row = cur.fetchone()
                    # fetchone() alone leaves the statement active, which would
                    # freeze the WAL read snapshot and serve stale rows to every
                    # later read on this connection — close to reset it
                    cur.close()
                    return row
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
        self.invalidate_count()
        return int(cur.lastrowid)

    def update_file(self, file_id: int, row: dict, commit: bool = True) -> None:
        bad = set(row) - _FILE_COLUMNS_SET
        if bad:
            raise ValueError(f"update_file: unknown columns {sorted(bad)}")
        cols = ", ".join(f"{k} = :{k}" for k in row)
        self.execute(f"UPDATE files SET {cols} WHERE id = :id", {**row, "id": file_id}, commit=commit)

    def delete_file_ids(self, ids: list[int], commit: bool = True) -> int:
        if not ids:
            return 0
        self.invalidate_count()
        removed = 0
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            marks = ",".join("?" for _ in chunk)
            cur = self.execute(f"DELETE FROM files WHERE id IN ({marks})", tuple(chunk), commit=commit)
            removed += cur.rowcount
        return removed

    def get_file(self, file_id: int) -> Optional[sqlite3.Row]:
        return self.query_one(f"SELECT {FILE_COLUMNS} FROM files WHERE id = ?", (file_id,))

    def get_file_by_path(self, path: str) -> Optional[sqlite3.Row]:
        # NOCASE: Windows paths are case-insensitive, client casing must not 404
        return self.query_one(
            f"SELECT {FILE_COLUMNS} FROM files WHERE path = ? COLLATE NOCASE", (str(path),)
        )

    def id_hash_by_path(self, path: str):
        # lite lookup for remove/trash: never materialize the 200 KB ocr_text;
        # includes the canonical stored path so trash recycles the DB spelling
        return self.query_one("SELECT id, hash, path FROM files WHERE path = ? COLLATE NOCASE", (str(path),))

    def id_hash_mtime_by_path(self, path: str):
        return self.query_one("SELECT id, hash, mtime FROM files WHERE path = ? COLLATE NOCASE", (str(path),))

    def add_removed_path(self, path: str, mtime: float, commit: bool = True) -> None:
        self.execute("INSERT OR REPLACE INTO removed_paths(path, mtime, removed_at) VALUES (?, ?, ?)",
                     (str(path), float(mtime), utcnow()), commit=commit)

    def removed_path_mtime(self, path: str) -> Optional[float]:
        r = self.query_one("SELECT mtime FROM removed_paths WHERE path = ? COLLATE NOCASE", (str(path),))
        return float(r["mtime"]) if r else None

    def removed_paths_map(self) -> dict:
        """All removed paths -> mtime in ONE query; the indexer's planning
        pass loads this once instead of one lookup per file per rescan."""
        return {r["path"]: float(r["mtime"]) for r in self.query("SELECT path, mtime FROM removed_paths")}

    def delete_removed_path(self, path: str, commit: bool = True) -> None:
        self.execute("DELETE FROM removed_paths WHERE path = ? COLLATE NOCASE", (str(path),), commit=commit)

    def clear_removed_under(self, folder: str) -> None:
        prefix = str(Path(folder).resolve()).lower()
        doomed = [r["path"] for r in self.query("SELECT path FROM removed_paths")
                  if r["path"].lower() == prefix
                  or r["path"].lower().startswith(prefix + "\\")
                  or r["path"].lower().startswith(prefix + "/")]
        if not doomed:
            return
        with self.transaction():
            for p in doomed:
                self.execute("DELETE FROM removed_paths WHERE path = ? COLLATE NOCASE", (p,), commit=False)

    def column_by_path(self, column: str, path: str):
        # for hot per-thumb endpoints: never materialize the 200 KB ocr_text
        # column just to get a path/thumb value
        if column not in _FILE_COLUMNS_LITE_SET:
            raise ValueError(f"column_by_path: unknown column {column!r}")
        return self.query_one(
            f"SELECT {column} AS v FROM files WHERE path = ? COLLATE NOCASE", (str(path),)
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

    _count_cache: tuple[float, int] | None = None

    def count_files(self) -> int:
        # /status polls this every couple of seconds; a 2 s TTL keeps the
        # COUNT(*) off the shared connection while indexing
        now = time.time()
        if self._count_cache is not None and now - self._count_cache[0] < 2.0:
            return self._count_cache[1]
        c = int(self.query_one("SELECT COUNT(*) AS c FROM files")["c"])
        self._count_cache = (now, c)
        return c

    def invalidate_count(self) -> None:
        self._count_cache = None

    def list_files(self, folder: Optional[str] = None,
                   month: Optional[str] = None, limit: int = 200, offset: int = 0,
                   cluster: Optional[str] = None, kind: Optional[str] = None,
                   include_ocr: bool = False, before: Optional[tuple] = None) -> tuple[list[sqlite3.Row], int]:
        where, params = "1=1", []
        if folder:
            # paths are stored resolved, so plain = uses idx_files_folder_sort;
            # COLLATE NOCASE forces a temp b-tree sort on every page
            where += " AND folder = ?"
            params += [folder]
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
        # total counts the FULL filter match (the UI shows "X of Y"), so the
        # cursor clause must not shrink it
        total = int(self.query_one(f"SELECT COUNT(*) AS c FROM files WHERE {where}", tuple(params))["c"])
        if before is not None:
            # keyset pagination: O(limit) via idx_files_sort — deep pages cost the
            # same as the first instead of an O(offset) scan
            where += " AND (sort_date, id) < (?, ?)"
            params += [before[0], before[1]]
        if before is not None:
            rows = self.query(
                f"SELECT {cols}, sort_date FROM files WHERE {where} "
                "ORDER BY sort_date DESC, id DESC LIMIT ?",
                tuple(params) + (limit,),
            )
        else:
            rows = self.query(
                f"SELECT {cols}, sort_date FROM files WHERE {where} "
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
        tokens = tokens[:32]  # bound the OR expression: a huge query explodes FTS5 MATCH (sec22)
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
        # the covering index idx_files_ym serves the GROUP BY without a table
        # scan; one indexed LIMIT 1 per bucket picks the sample (MIN(id) used
        # to force a full fetch of every row just to pick one id per month)
        rows = self.query(
            "SELECT substr(sort_date, 1, 7) AS ym, COUNT(*) AS c FROM files "
            "GROUP BY ym ORDER BY ym DESC"
        )
        out = []
        for r in rows:
            d = dict(r)
            if d["ym"] is None:
                s = self.query_one(
                    "SELECT id FROM files WHERE substr(sort_date, 1, 7) IS NULL "
                    "ORDER BY sort_date DESC, id DESC LIMIT 1")
            else:
                s = self.query_one(
                    "SELECT id FROM files WHERE substr(sort_date, 1, 7) = ? "
                    "ORDER BY sort_date DESC, id DESC LIMIT 1", (d["ym"],))
            d["sample_id"] = s["id"] if s else None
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
        def payload_of(r) -> dict:
            try:
                return json.loads(r["payload"])
            except (TypeError, ValueError):
                return {}
        return any(payload_of(r).get(payload_key) == payload_value for r in rows)

    def cancel_pending_jobs(self, type_: str, payload_key: str, payload_value: str) -> int:
        """Cancel pending jobs of a type whose payload matches. Used so re-adding
        a folder cancels a still-pending removal of the same folder."""
        rows = self.query(
            "SELECT id, payload FROM jobs WHERE type = ? AND status = 'pending'", (type_,)
        )
        ids = []
        for r in rows:
            try:
                p = json.loads(r["payload"])
            except (TypeError, ValueError):
                continue
            if isinstance(p, dict) and p.get(payload_key) == payload_value:
                ids.append(r["id"])
        if ids:
            marks = ",".join("?" for _ in ids)
            self.execute(
                f"UPDATE jobs SET status = 'cancelled', phase = 'cancelled', updated_at = ? "
                f"WHERE id IN ({marks}) AND status = 'pending'",
                (utcnow(), *ids),
            )
        return len(ids)

    def claim_next_job(self) -> Optional[sqlite3.Row]:
        # BEGIN IMMEDIATE takes the write lock up front, and the conditional
        # UPDATE only lands if the row is still pending, so two processes on
        # the same data dir can never claim the same job
        with self.lock:
            if not self.conn.in_transaction:
                self.conn.execute("BEGIN IMMEDIATE")
            try:
                row = self.conn.execute(
                    "SELECT * FROM jobs WHERE status = 'pending' ORDER BY id LIMIT 1"
                ).fetchone()
                if row is None:
                    self.conn.commit()
                    return None
                cur = self.conn.execute(
                    "UPDATE jobs SET status = 'running', phase = 'starting', updated_at = ? "
                    "WHERE id = ? AND status = 'pending'",
                    (utcnow(), row["id"]),
                )
                if cur.rowcount != 1:
                    self.conn.commit()
                    return None
                self.conn.commit()
                return self.conn.execute("SELECT * FROM jobs WHERE id = ?", (row["id"],)).fetchone()
            except Exception:
                self.conn.rollback()
                raise

    def update_job(self, job_id: int, **fields) -> None:
        fields["updated_at"] = utcnow()
        bad = set(fields) - _JOB_COLUMNS_SET
        if bad:
            raise ValueError(f"update_job: unknown columns {sorted(bad)}")
        cols = ", ".join(f"{k} = ?" for k in fields)
        self.execute(f"UPDATE jobs SET {cols} WHERE id = ?", tuple(fields.values()) + (job_id,))

    def finish_job(self, job_id: int, status: str, error: Optional[str] = None, phase: Optional[str] = None) -> None:
        # phase defaults to the status, but a handler may have left a richer
        # final phase (e.g. "done - 2 files skipped") that should be preserved.
        self.update_job(job_id, status=status, phase=phase if phase is not None else status, error=error)

    def finish_job_if_running(self, job_id: int, status: str, error: Optional[str] = None, phase: Optional[str] = None) -> bool:
        """finish_job, but only while the job is still 'running': a cancel that
        landed between the handler returning and this call must not be
        overwritten with 'done'/'failed'. Returns whether it finished."""
        cols = ["status = ?", "updated_at = ?"]
        vals: list = [status, utcnow()]
        if phase is not None:
            cols.append("phase = ?")
            vals.append(phase)
        if error is not None:
            cols.append("error = ?")
            vals.append(error)
        cur = self.execute(
            f"UPDATE jobs SET {', '.join(cols)} WHERE id = ? AND status = 'running'",
            (*vals, job_id),
        )
        return cur.rowcount == 1

    def list_jobs(self, limit: int = 20) -> list[dict]:
        rows = self.query("SELECT * FROM jobs ORDER BY id DESC LIMIT ?", (limit,))
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["payload"] = json.loads(d["payload"])
            except (TypeError, ValueError):
                d["payload"] = {}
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
