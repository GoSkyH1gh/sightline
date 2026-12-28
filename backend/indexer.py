"""Indexer: incremental image indexing on top of SQLite + FAISS (HNSW).

- SQLite (`db.py`) owns all metadata; FAISS only stores vectors, addressed by
  the `files.id` row id via IndexIDMap2, so deletions and moves are cheap.
- Content hashes (BLAKE2b) make re-indexing incremental and let moved or
  duplicated files reuse their OCR/embedding.
- Runs inside the persistent job queue (`jobs.py`), so indexing resumes after
  a restart and never blocks the API.
"""

import hashlib
import os
import random
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import List, Optional, Tuple, Union

import faiss
import numpy as np
from PIL import Image

# cap decoded pixels so a corrupt/huge image can't OOM the worker
Image.MAX_IMAGE_PIXELS = 60_000_000

from db import Database, utcnow, FILE_COLUMNS_LITE
from metadata_service import MetadataService
from models import EmbeddingModel
from thumbnails import ensure_thumb


class JobCancelled(Exception):
    pass


def _is_reparse_link(p: Path) -> bool:
    """True for symlinks AND NTFS junctions/mount points — Path.is_symlink()
    returns False for junctions on Python < 3.12, and a junction loop would
    otherwise recurse the scan until the OS path-length error."""
    if p.is_symlink():
        return True
    try:
        st = os.lstat(p)
    except OSError:
        return False
    return bool(getattr(st, "st_reparse_tag", 0) & 0xA0000000)  # SYMLINK | MOUNT_POINT


def _new_ocr_reader(use_dml: bool):
    """Create a RapidOCR reader on DirectML or CPU. Returns (reader, used_dml)
    so a DirectML init failure falls back to CPU and reports which ran."""
    from rapidocr_onnxruntime import RapidOCR
    if use_dml:
        try:
            return RapidOCR(det_use_dml=True, cls_use_dml=True, rec_use_dml=True), True
        except Exception:
            pass
    return RapidOCR(), False


class ImageIndexer:
    IMAGE_FORMATS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".jfif", ".tif", ".tiff"}
    DOC_FORMATS = {".pdf", ".txt", ".md", ".docx"}
    SUPPORTED_FORMATS = IMAGE_FORMATS | DOC_FORMATS
    BATCH_SIZE = 200
    HNSW_M = 32
    NEAR_DUP_THRESHOLD = 0.97
    MAX_PDF_PAGES_EMBED = 3     # pages rendered for embedding/OCR
    MAX_PDF_TEXT_PAGES = 10_000  # text-extraction cap: a crafted PDF can declare
                                # a huge page count and stall the single worker
    MAX_DOC_TEXT_CHARS = 200_000
    MAX_HASH_BYTES = 2 * 1024 ** 3  # don't stream-hash multi-GB files on the single worker

    @classmethod
    def _kind_for(cls, path: Path) -> str:
        ext = path.suffix.lower()
        if ext in cls.IMAGE_FORMATS:
            return "image"
        if ext == ".pdf":
            return "pdf"
        return "doc"

    def __init__(self, model: EmbeddingModel, db: Database, index_dir: str = "./index_data",
                 use_ocr: bool = True, queue=None, device: str = "cpu"):
        self.model = model
        self.db = db
        self.queue = queue
        # resolved runtime from the device setting: "directml" lets OCR use the
        # GPU too, "cpu" keeps it off the GPU (matching the embedding model)
        self.device = device
        # RLock: compound operations (remove_vector_ids -> compact, reset) re-enter;
        # every FAISS index access and every DB+index mutation pair happens under it
        self.lock = threading.RLock()
        # the ONNX session is not thread-safe for concurrent encode calls, and
        # the worker thread encodes while API threads encode search queries
        self._model_lock = threading.Lock()

        self.index_dir = Path(index_dir)
        self.index_dir.mkdir(exist_ok=True)
        self.thumbs_dir = self.index_dir / "thumbs"
        self.thumbs_dir.mkdir(exist_ok=True)
        self.index_path = self.index_dir / "faiss.index"

        self.use_ocr = use_ocr
        self.ocr_reader = None
        self._ocr_estimate_cache: dict[str, float] = {}  # provider key -> measured ms per image

        self.index = None  # faiss.IndexIDMap2 wrapping IndexHNSWFlat
        from collections import OrderedDict
        self._query_cache: "OrderedDict[tuple, object]" = OrderedDict()
        # HNSW cannot delete vectors, so removed ids are tombstoned here and
        # filtered out of results; compact() rebuilds the index when they pile up.
        self.tombstones: set[int] = set()
        # bumped by reset_index(); a running index_folder aborts when it changes,
        # so a reset can't interleave with a batch and leave the index inconsistent
        self.epoch = 0
        self._load_index()
        # remove temp files left behind by a killed process (index checkpoints, thumbs)
        for tmp in self.index_dir.glob(".*.tmp"):
            try:
                tmp.unlink()
            except OSError:
                pass
        for pattern in (".*.tmp", ".*.tmp.jpg"):  # thumb writers use .<hash>.<pid>-<ns>.tmp.jpg
            for tmp in self.thumbs_dir.glob(pattern):
                try:
                    tmp.unlink()
                except OSError:
                    pass

    # ------------------------------------------------------------------ utils

    @staticmethod
    def _calculate_hash(file_path: Path) -> str:
        h = hashlib.blake2b(digest_size=20)
        try:
            with open(file_path, "rb") as f:
                for chunk in iter(lambda: f.read(65536), b""):
                    h.update(chunk)
            return h.hexdigest()
        except Exception as e:
            print(f"Hash failed for {file_path}: {e}")
            try:
                size = os.path.getsize(file_path)
            except OSError:
                size = -1
            tag = hashlib.blake2b(str(file_path).encode(), digest_size=4).hexdigest()
            return f"err-{size}-{tag}"

    def _progress(self, job_id, **kw):
        if self.queue is not None and job_id is not None:
            self.queue.progress(job_id, **kw)

    def _progress_throttled(self, job_id, min_interval=0.25, **kw):
        """Progress writes are fsync'd commits on the shared connection; at 100k
        files a write per file would stall the API, so throttle to ~4 Hz."""
        now = time.monotonic()
        if now - getattr(self, "_last_progress", 0) >= min_interval:
            self._last_progress = now
            self._progress(job_id, **kw)

    def _check_cancel(self, queue, job_id):
        if queue is None:
            return
        queue.wait_if_paused(job_id)
        if queue.cancel_requested:
            raise JobCancelled()

    def _check_epoch(self, epoch: int):
        if self.epoch != epoch:
            raise JobCancelled()

    # ------------------------------------------------------------- load/save

    def _new_index(self, dim: int):
        # inner product on L2-normalized vectors == cosine similarity
        base = faiss.IndexHNSWFlat(dim, self.HNSW_M, faiss.METRIC_INNER_PRODUCT)
        base.hnsw.efConstruction = 80
        base.hnsw.efSearch = 64
        return faiss.IndexIDMap2(base)

    def _reconstruct_or_none(self, i: int):
        """FAISS reconstruct throws on missing keys (e.g. DB/FAISS diverged after
        a crash between insert and index save); treat those as absent."""
        try:
            return self.index.reconstruct(i)
        except Exception:
            return None

    def remove_vector_ids(self, ids: list[int], commit: bool = True) -> None:
        """Tombstone vectors (HNSW can't delete); compacts when they pile up."""
        with self.lock:
            ids = [i for i in ids if i not in self.tombstones]
            if not ids:
                return
            self.tombstones.update(ids)
            self.db.executemany(
                "INSERT OR IGNORE INTO vector_tombstones(id) VALUES (?)",
                [(i,) for i in ids], commit=commit,
            )
            if self.index is not None and len(self.tombstones) > max(1000, self.index.ntotal // 5):
                if not commit:
                    pass  # inside a caller's tx: enqueue would commit it early; leave for next boot
                elif self.queue is not None:
                    self.queue.enqueue("compact", {})
                else:
                    self.compact()
                # inside a caller's transaction: leave the pile-up for the compact
                # job / next boot instead of committing the caller's tx early

    def compact(self) -> None:
        """Rebuild the FAISS index without tombstoned vectors."""
        with self.lock:
            if not self.tombstones or self.index is None:
                return
            dim = self.index.d
            new_index = self._new_index(dim)
            rows = self.db.query("SELECT id FROM files")
            ids = [r["id"] for r in rows]
            chunk = 1000
            for start in range(0, len(ids), chunk):
                batch = []
                vecs = []
                for i in ids[start:start + chunk]:
                    v = self._reconstruct_or_none(i)
                    if v is not None:
                        batch.append(i)
                        vecs.append(v)
                if batch:
                    new_index.add_with_ids(np.stack(vecs).astype(np.float32), np.asarray(batch, dtype=np.int64))
            self.index = new_index
            self.tombstones.clear()
            self.db.execute("DELETE FROM vector_tombstones")
            self._save_index()
            print(f"[index] Compacted vector index: {new_index.ntotal} live vectors")

    def _load_index(self):
        # model=None means setup was skipped: no embeddings can be made, so the
        # index stays empty until a model is chosen (set_model + reset_index)
        dim = self.model.embedding_dim if self.model is not None else None
        saved_model = self.db.get_setting("model_name")
        if self.model is not None and saved_model and saved_model != self.model.model_name:
            print(f"[!] Model changed ({saved_model} -> {self.model.model_name}); wiping index")
            # tombstones must go too: without AUTOINCREMENT-history the new rows
            # would reuse ids that sit in the stale tombstone set and become
            # invisible to search
            with self.db.transaction():
                self.db.execute("DELETE FROM files", commit=False)
                self.db.execute("DELETE FROM vector_tombstones", commit=False)
                self.db.execute("DELETE FROM removed_paths", commit=False)
                self.db.set_setting("model_name", self.model.model_name, commit=False)
            self.tombstones = set()
            if self.index_path.exists():
                self.index_path.unlink()
            self.index = None

        if self.index_path.exists():
            try:
                idx = faiss.read_index(str(self.index_path))
                if dim is not None and idx.d != dim:
                    raise ValueError(f"index dim {idx.d} != model dim {dim}")
                self.index = idx
                print(f"[+] Loaded FAISS index with {idx.ntotal} vectors")
            except Exception as e:
                # quarantine the unreadable file for inspection instead of
                # leaving it to fail again on every boot; the reconcile pass
                # below drops only the rows that truly have no vector
                try:
                    quarantine = self.index_path.with_name(f"{self.index_path.name}.corrupt-{int(time.time())}")
                    os.replace(self.index_path, quarantine)
                    print(f"[!] Could not load FAISS index ({e}); moved aside as {quarantine.name}")
                except OSError:
                    print(f"[!] Could not load FAISS index ({e}); starting empty")
                self.index = None

        self.tombstones = {r["id"] for r in self.db.query("SELECT id FROM vector_tombstones")}

        if self.index is None and dim is not None:
            self.index = self._new_index(dim)
            self.db.set_setting("model_name", self.model.model_name)
            # no blanket DELETE FROM files here: rows without a vector are
            # found and removed one by one in the reconcile pass below

        # Reconcile: a crash between DB insert and FAISS save leaves rows whose
        # vector never landed. Drop those rows so the next folder scan re-indexes
        # them (an unchanged-mtime row without a vector would otherwise be kept).
        # One set difference over the id map, not a reconstruct call per row.
        rows = self.db.query("SELECT id FROM files")
        db_ids = {r["id"] for r in rows}
        if self.index is not None and hasattr(self.index, "id_map"):
            index_ids = set(faiss.vector_to_array(self.index.id_map).tolist())
        else:
            index_ids = set()
        # tombstoned ids are still physically in the id map, so they don't show
        # up in db_ids - index_ids; include them or a crash between tombstone and
        # row-delete leaves ghost rows (browseable but unsearchable) all session
        missing = sorted((db_ids - index_ids) | (db_ids & self.tombstones))
        if missing:
            print(f"[!] {len(missing)} file rows missing vectors; removing so they re-index")
            self.remove_vector_ids(missing)
            self.db.delete_file_ids(missing)
        # the opposite divergence: vectors with no file row (kill between the
        # factory-reset wipe commit and the index save, or a quarantined DB) —
        # tombstone them so a compact actually reclaims the space
        orphans = sorted(index_ids - db_ids - self.tombstones)
        if orphans:
            print(f"[!] {len(orphans)} vectors with no file row; tombstoning for compact")
            self.remove_vector_ids(orphans)
        # thumbs orphaned by a kill between ensure_thumb and the row insert are
        # unreferenced after the reconcile above — drop them at boot
        referenced = {r["thumb"] for r in self.db.query("SELECT thumb FROM files") if r["thumb"]}
        for t in self.thumbs_dir.glob("*.jpg"):
            if t.name not in referenced:
                try:
                    t.unlink()
                except OSError:
                    pass

    def _save_index(self):
        with self.lock:
            if self.index is None:
                return
            # cloning lets the (possibly multi-GB) write happen outside the
            # lock so search stays responsive while the index is saved
            clone = faiss.clone_index(self.index) if hasattr(faiss, "clone_index") else None
            # versioned so a concurrent saver can't install an older clone over
            # a newer index file after the write (which happens outside the lock)
            self._save_ver = getattr(self, "_save_ver", 0) + 1
            ver = self._save_ver
            if clone is None:
                # no clone support: write under the lock (correct, just slower)
                tmp = self._tmp_path()
                faiss.write_index(self.index, str(tmp))
                os.replace(tmp, self.index_path)
                return
        # write-then-rename outside the lock: a crash mid-write leaves the old
        # index intact instead of corrupting it. The tmp name is unique per
        # writer so two processes sharing a data dir can't clobber each other.
        tmp = self._tmp_path()
        faiss.write_index(clone, str(tmp))
        with self.lock:
            if ver != getattr(self, "_save_ver", 0):
                # a newer save superseded this one; drop the stale tmp file
                try:
                    tmp.unlink()
                except OSError:
                    pass
                return
            # rename under the lock so a stale clone can never win the race
            os.replace(tmp, self.index_path)

    def _tmp_path(self) -> Path:
        self._tmp_seq = getattr(self, "_tmp_seq", 0) + 1
        return self.index_path.parent / (
            f".{self.index_path.name}.{os.getpid()}-{threading.get_ident()}-{time.time_ns()}-{self._tmp_seq}.tmp"
        )

    # ------------------------------------------------------------- indexing

    def index_folder(self, folder_path: Union[Path, str], queue=None, job_id=None,
                     use_ocr: Optional[bool] = None) -> int:
        """Incrementally index a folder. Designed to run as a queue job.

        use_ocr=None keeps the indexer default; a per-job value overrides it so a
        huge folder can be indexed without OCR and backfilled later."""
        queue = queue or self.queue
        epoch = self.epoch
        if self.model is None:
            # setup was skipped and no model is installed yet; the folder stays
            # registered and gets indexed when a model is chosen (switch_model
            # re-enqueues every registered folder)
            raise ValueError("No search model is set yet. Choose one in Settings first.")
        if use_ocr is None:
            # fall back to the persisted ocr_default setting (env var is the boot default)
            use_ocr = bool(self.db.get_setting("ocr_default", self.use_ocr))
        ocr_enabled = use_ocr
        folder_path = Path(folder_path).resolve()
        folder_str = str(folder_path)

        with self.lock:
            # a removal queued before this job (model switch catch-up, boot
            # scan) must win: indexing would re-register the folder and its rows
            if self.db.has_pending_job("remove_folder", "folder_path", folder_str):
                print(f"[index] Skipped (folder is being removed): {folder_str}")
                return 0
            self.db.add_folder(folder_str)

        self._progress(job_id, phase="scanning", total=0, processed=0)
        print(f"[index] Scanning {folder_str} ...")

        # 1. Scan disk
        current_disk: dict[str, float] = {}
        unreadable: set[str] = set()  # on disk but stat failed (e.g. ACL denied)
        # os.walk with followlinks=False: pathlib.rglob recurses into symlinked
        # dirs on <3.13, so a cyclic symlink could hang the scan phase
        for dirpath, dirnames, filenames in os.walk(
                folder_path, followlinks=False,
                onerror=lambda e: print(f"[!] scan error under {folder_path}: {e}")):
            dirnames[:] = [d for d in dirnames if not _is_reparse_link(Path(dirpath, d))]
            for fn in filenames:
                p = Path(dirpath, fn)
                # match on the raw name: Path.suffix returns '.jpg ' / '' for
                # 'name.jpg ' / 'name.jpg.', and such names (creatable only via the
                # \?\ long-path prefix) can't be stat'ed/opened through normal Win32
                # APIs later either — so skip them explicitly instead of indexing a
                # row that would render as unreadable
                raw = p.name.lower()
                name = raw.rstrip(' .')
                if name != raw or not any(name.endswith(ext) for ext in self.SUPPORTED_FORMATS) or _is_reparse_link(p):
                    continue
                try:
                    current_disk[str(p.resolve())] = os.path.getmtime(p)
                except OSError:
                    # unreadable is not deleted: if the file still exists, its
                    # row must survive the deletion pass below
                    if p.exists():
                        unreadable.add(str(p.resolve()))
                    continue

        # 2. Existing rows owned by this folder
        owned_rows = self.db.query(
            "SELECT id, path, mtime, hash FROM files WHERE folder = ?", (folder_str,)
        )
        owned_by_path = {r["path"]: r for r in owned_rows}

        deleted_paths = (set(owned_by_path) - set(current_disk)) - unreadable
        deleted_ids = [owned_by_path[p]["id"] for p in deleted_paths]

        # 3. Plan
        keep_ids: list[int] = []          # rows that stay untouched
        clone_specs: list[tuple[str, int, str, float]] = []  # (new_path, src_row_id, hash, mtime)
        to_process: list[tuple[str, str, float]] = []        # (path, hash, mtime)
        mtime_refreshes: list[tuple[int, float]] = []        # batched into one commit below
        processed = 0
        skipped = 0
        self._progress(job_id, phase="hashing", total=len(current_disk), processed=0)

        # one query for all removed paths instead of one per file (a boot
        # rescan at 50k files spent ~14s in removed_path_mtime lookups)
        removed_map = self.db.removed_paths_map()
        for path_str, mtime in current_disk.items():
            self._check_cancel(queue, job_id)
            self._check_epoch(epoch)
            processed += 1
            if processed % 50 == 0 or processed == len(current_disk):
                self._progress_throttled(job_id, processed=processed)
            try:
                # explicitly removed from the index: keep it out while the file
                # is unchanged on disk; if it changed, allow re-adding
                removed_mtime = removed_map.get(path_str)
                if removed_mtime is not None:
                    if abs(mtime - removed_mtime) < 0.1:
                        continue
                    self.db.delete_removed_path(path_str)
                row = owned_by_path.get(path_str)
                if row is not None and abs(mtime - row["mtime"]) < 0.1:
                    keep_ids.append(row["id"])
                    continue
                try:
                    if os.path.getsize(path_str) > self.MAX_HASH_BYTES:
                        print(f"[!] {path_str} over the hash size cap; skipped")
                        skipped += 1
                        continue
                except OSError:
                    pass  # getsize failed; the hash attempt below handles it
                img_hash = self._calculate_hash(Path(path_str))
                src = self.db.find_by_hash(img_hash)
                if src is not None and src["path"] != path_str:
                    clone_specs.append((path_str, src["id"], img_hash, mtime))
                    if row is not None:
                        deleted_ids.append(row["id"])  # path now holds a copy of another file
                elif src is not None and src["path"] == path_str:
                    # same content at same path but mtime moved: just refresh mtime
                    keep_ids.append(src["id"])
                    mtime_refreshes.append((src["id"], mtime))
                else:
                    if row is not None:
                        deleted_ids.append(row["id"])  # content changed in place: drop the old row
                    to_process.append((path_str, img_hash, mtime))
            except Exception as e:
                # a file that vanished mid-scan must not fail the whole folder job;
                # the next scan's deletion pass removes any stale row
                print(f"[!] Planning failed for {path_str}: {e}")
                skipped += 1

        if mtime_refreshes:
            self.db.executemany(
                "UPDATE files SET mtime = ? WHERE id = ?",
                [(m, i) for i, m in mtime_refreshes],
            )

        self._progress(job_id, phase="embedding", total=len(to_process), processed=0)
        print(f"[index] {len(current_disk)} on disk, {len(keep_ids)} kept, "
              f"{len(clone_specs)} cloned by hash, {len(to_process)} to process, {len(deleted_ids)} deleted")

        # 4. Clone rows for moved/duplicated content first (reuse vector, OCR, thumb),
        #    because the source row may be deleted right after.
        # 5. Apply deletions
        for new_path, src_id, img_hash, mtime in clone_specs:
            self._check_cancel(queue, job_id)
            self._check_epoch(epoch)
            src = self.db.get_file(src_id)
            if src is None:
                continue
            with self.lock:
                vec = self._reconstruct_or_none(src_id)
                if vec is None:
                    continue  # source vector vanished (concurrent trash); reprocess from scratch
                row = {
                    "path": new_path, "folder": folder_str, "hash": img_hash, "mtime": mtime,
                    "size_bytes": src["size_bytes"], "width": src["width"], "height": src["height"],
                    "date_taken": src["date_taken"], "camera_model": src["camera_model"],
                    "gps_lat": src["gps_lat"], "gps_lon": src["gps_lon"],
                    "ocr_text": src["ocr_text"], "thumb": src["thumb"], "indexed_at": utcnow(),
                    "kind": src["kind"], "pages": src["pages"],
                }
                try:
                    new_id = self.db.insert_file(row)
                except Exception as e:
                    print(f"[!] Clone insert failed for {new_path}: {e}")
                    continue
                self.index.add_with_ids(np.asarray([vec], dtype=np.float32), np.asarray([new_id], dtype=np.int64))
            # Drop the source row only when it belonged to THIS folder and its path
            # vanished from disk (a move within the folder). A cross-folder duplicate
            # (same content in another folder) must keep the original row.
            if src["path"] in owned_by_path and src["path"] not in current_disk:
                # global lock order is indexer.lock -> db.lock (remove_vector_ids
                # takes self.lock): acquiring db.lock first and self.lock inside
                # deadlocks against any indexer.lock -> db.transaction() path
                with self.lock:
                    with self.db.transaction():
                        self.remove_vector_ids([src_id], commit=False)
                        self.db.delete_file_ids([src_id], commit=False)

        # unreadable files keep their rows — they still exist on disk
        for p in unreadable:
            row = owned_by_path.get(p)
            if row is not None:
                keep_ids.append(row["id"])

        # 5. Apply deletions (paths that vanished from disk)
        self._check_epoch(epoch)
        if deleted_ids:
            # tombstone + row delete in one transaction: a kill in between must
            # not leave rows whose vectors are gone (or vectors without rows)
            with self.lock:
                with self.db.transaction():
                    self.remove_vector_ids(deleted_ids, commit=False)
                    self.db.delete_file_ids(deleted_ids, commit=False)
            deleted_hashes = [owned_by_path[p]["hash"] for p in deleted_paths if p in owned_by_path]
            self._cleanup_thumbs(deleted_hashes)

        # 6. Process genuinely new/changed files in batches
        ocr_backfill: list = []  # (file_id, path) for images; OCR runs after saving
        for i in range(0, len(to_process), self.BATCH_SIZE):
            self._check_cancel(queue, job_id)
            self._check_epoch(epoch)
            batch = to_process[i:i + self.BATCH_SIZE]

            self._progress(job_id, phase="processing", total=len(to_process), processed=i)
            images: list = []        # PIL image to embed per row (None for text-only docs)
            embed_texts: list = []   # text to embed per row when there is no image
            rows = []
            batch_image_paths: list = []  # parallel to rows: path for image rows (OCR backfill)
            for j, (path_str, img_hash, mtime) in enumerate(batch):
                if j % 25 == 0:
                    self._progress(job_id, phase="processing", total=len(to_process), processed=i + j)
                try:
                    p = Path(path_str)
                    kind = self._kind_for(p)
                    if kind == "image":
                        img = Image.open(p).convert("RGB")
                        orig_size = img.size  # before any downscale: stored dimensions describe the file
                        # embedding models resize to <=336px internally; capping here
                        # keeps a 200-file batch of 4K images from holding ~1 GB of pixels
                        if max(img.size) > self.EMBED_MAX_EDGE:
                            img.thumbnail((self.EMBED_MAX_EDGE, self.EMBED_MAX_EDGE), Image.Resampling.LANCZOS)
                        # OCR is deferred to a backfill phase after the batch is saved,
                        # so images become searchable immediately instead of waiting on OCR
                        ocr_text = ""
                        # decode once: the same PIL image feeds metadata, thumbnail
                        # and the embedding instead of re-opening the file 3 times
                        meta = MetadataService.extract_metadata(p, img=img, orig_size=orig_size)
                        thumb = ensure_thumb(p, self.thumbs_dir, img_hash, img=img)
                        images.append(img)
                        embed_texts.append(None)
                        pages = 1
                    else:
                        info = self._process_document(p, img_hash, queue=queue, job_id=job_id)
                        ocr_text = info["text"]
                        if ocr_enabled and len(ocr_text.strip()) < 40 and info["page_images"]:
                            # scanned PDF: fall back to OCR on the rendered pages
                            ocr_text = (ocr_text + "\n" + self._extract_text_from_images(info["page_images"])).strip()
                        meta = {
                            "size_bytes": os.path.getsize(p),
                            "width": info["width"], "height": info["height"],
                            "date_taken": info["date_taken"], "camera_model": None,
                            "gps_lat": None, "gps_lon": None,
                        }
                        thumb = info["thumb"]
                        images.append(info["page_images"][0] if info["page_images"] else None)
                        embed_texts.append(info["embed_text"])
                        pages = info["pages"]
                    rows.append({
                        "path": path_str, "folder": folder_str, "hash": img_hash, "mtime": mtime,
                        "size_bytes": meta["size_bytes"], "width": meta["width"], "height": meta["height"],
                        "date_taken": meta["date_taken"], "camera_model": meta["camera_model"],
                        "gps_lat": meta["gps_lat"], "gps_lon": meta["gps_lon"],
                        "ocr_text": ocr_text[: self.MAX_DOC_TEXT_CHARS], "thumb": thumb,
                        "indexed_at": utcnow(), "kind": kind, "pages": pages,
                    })
                    batch_image_paths.append(path_str if kind == "image" else None)
                except Exception as e:
                    print(f"[!] Error processing {path_str}: {e}")
                    skipped += 1

            if not rows:
                continue

            self._progress(job_id, phase="embedding", total=len(to_process), processed=i + len(batch))
            # embed images as images, text-only documents as text; keep row order
            img_idx = [i for i in range(len(rows)) if i < len(images) and images[i] is not None]
            with self._model_lock:
                embeddings = np.zeros((len(rows), self.model.embedding_dim), dtype=np.float32)
                if img_idx:
                    vecs = np.asarray(self.model.encode_images([images[i] for i in img_idx]), dtype=np.float32)
                    for i, v in zip(img_idx, vecs):
                        embeddings[i] = v
                txt_idx = [i for i in range(len(rows))
                           if i < len(embed_texts) and embed_texts[i] and (i >= len(images) or images[i] is None)]
                if txt_idx:
                    vecs = np.asarray([self.model.encode_text(embed_texts[i]) for i in txt_idx], dtype=np.float32)
                    for i, v in zip(txt_idx, vecs):
                        embeddings[i] = v
            faiss.normalize_L2(embeddings)

            # zero-norm rows (empty text docs) would become NaN in the index and
            # poison every score -- drop them instead of adding them
            norms = np.linalg.norm(embeddings, axis=1)
            keep = norms > 1e-6
            if not keep.all():
                dropped = int((~keep).sum())
                print(f"[!] Skipping {dropped} file(s) with empty content (no usable vector)")
                skipped += dropped
                rows = [r for r, k in zip(rows, keep) if k]
                embeddings = embeddings[keep]
                batch_image_paths = [p for p, k in zip(batch_image_paths, keep) if k]

            # one transaction per batch, and DB+FAISS mutations happen under the
            # indexer lock together so reset/trash from the API can't interleave
            # (a commit per row would also be an fsync per row, stalling reads)
            # ids stays aligned with rows (None where the insert failed) so a
            # single failed insert can't shift ids onto the wrong vectors
            ids = []
            with self.lock:
                # a reset/switch landing during the slow encode must not commit
                # this batch after the wipe; a cancel landing here must not
                # commit it either
                self._check_epoch(epoch)
                if queue is not None and queue.cancel_requested:
                    raise JobCancelled()
                with self.db.transaction():
                    for row in rows:
                        try:
                            # a "remove from index" landing between planning and
                            # this commit must not be resurrected by the insert
                            rm = self.db.removed_path_mtime(row["path"])
                            if rm is not None and abs(float(row["mtime"]) - rm) < 0.1:
                                ids.append(None)
                                continue
                            ids.append(self.db.insert_file(row, commit=False))
                        except Exception as e:
                            print(f"[!] Insert failed for {row['path']}: {e}")
                            ids.append(None)
                valid = [i for i, fid in enumerate(ids) if fid is not None]
                if valid:
                    id_arr = np.asarray([ids[i] for i in valid], dtype=np.int64)
                    self.index.add_with_ids(embeddings[valid], id_arr)

            for row_idx, img_path in enumerate(batch_image_paths):
                if img_path is not None and row_idx < len(ids) and ids[row_idx] is not None:
                    ocr_backfill.append((ids[row_idx], img_path))

            # checkpoint the vector index at most every 5 batches / 15 s instead
            # of rewriting the whole HNSW file after every batch (O(n^2) disk I/O)
            now = time.monotonic()
            save_every = 15 if self.index.ntotal < 50_000 else 60
            if i % (self.BATCH_SIZE * 5) == 0 or now - getattr(self, "_last_index_save", 0) > save_every:
                self._last_index_save = now
                self._save_index()
                self._progress(job_id, phase="saving", total=len(to_process), processed=i + len(batch))
                print(f"[index] Checkpoint: {self.db.count_files()} files, {self.index.ntotal} vectors")

        self._check_epoch(epoch)
        self._save_index()

        # 7. OCR backfill: images are already searchable by embedding; run OCR
        #    per file here so it can be paused/cancelled and reports real progress.
        #    The FTS trigger on files.ocr_text keeps text search in sync.
        if ocr_enabled and ocr_backfill:
            self._progress(job_id, phase="ocr", total=len(ocr_backfill), processed=0)
            # OCR is slow, so extract outside any transaction: holding the DB lock
            # across _extract_text (or across a pause in _check_cancel) would freeze
            # every API read for the whole chunk. Results are applied in short
            # per-chunk transactions instead.
            for start in range(0, len(ocr_backfill), 25):
                chunk = ocr_backfill[start:start + 25]
                self._check_cancel(queue, job_id)
                self._check_epoch(epoch)
                extracted = []
                for fid, path_str in chunk:
                    try:
                        text = self._extract_text(Path(path_str))
                        if text:
                            extracted.append((fid, text[: self.MAX_DOC_TEXT_CHARS]))
                    except Exception as e:
                        print(f"[!] OCR backfill failed for {path_str}: {e}")
                if extracted:
                    with self.db.transaction():
                        for fid, text in extracted:
                            self.db.update_file(fid, {"ocr_text": text}, commit=False)
                self._progress(job_id, phase="ocr", total=len(ocr_backfill), processed=start + len(chunk))

        if skipped:
            print(f"[index] {skipped} file(s) skipped (unreadable or empty)")
            self._progress(job_id, phase="done", args={"skipped": skipped}, processed=len(to_process), total=len(to_process))
        else:
            self._progress(job_id, phase="done", processed=len(to_process), total=len(to_process))
        print(f"[index] Done. Total: {self.db.count_files()} files")
        return self.db.count_files()

    def set_model(self, model) -> None:
        """Swap the embedding model at runtime (used by the switch_model job)."""
        with self.lock:
            self.model = model
            if self.index is None and model is not None:
                self.index = self._new_index(model.embedding_dim)
        # cached query embeddings belong to the old model's embedding space
        with self._model_lock:
            self._query_cache.clear()

    def _cleanup_thumbs(self, hashes: list) -> None:
        """Delete thumbnail files whose content hash is no longer referenced."""
        if not hashes:
            return
        for h in set(hashes):
            row = self.db.query_one("SELECT COUNT(*) AS c FROM files WHERE hash = ?", (h,))
            if row and row["c"] == 0:
                for f in self.thumbs_dir.glob(f"{h}*.jpg"):
                    try:
                        f.unlink()
                    except OSError:
                        pass

    def reset_index(self) -> int:
        """Drop all indexed files, vectors and thumbnails. Folders stay registered."""
        with self.lock:
            self.epoch += 1
            removed = self.db.count_files()
            with self.db.transaction():
                self.db.execute("DELETE FROM files", commit=False)
                self.db.execute("DELETE FROM vector_tombstones", commit=False)
                self.db.execute("DELETE FROM removed_paths", commit=False)
                self.db.set_setting("model_name", self.model.model_name, commit=False)
            self.tombstones.clear()
            self.index = self._new_index(self.model.embedding_dim)
            self._save_index()
            for f in self.thumbs_dir.glob("*.jpg"):
                try:
                    f.unlink()
                except OSError:
                    pass
            print(f"[index] Reset: removed {removed} files, vector index and thumbnails cleared")
            return removed

    def remove_folder(self, folder_path: Union[Path, str], queue=None, job_id=None) -> int:
        folder_path = Path(folder_path).resolve()
        folder_str = str(folder_path)
        with self.lock:
            rows = self.db.query(
                "SELECT id, hash FROM files WHERE folder = ?", (folder_str,)
            )
            ids = [r["id"] for r in rows]
            num = len(ids)
            if ids:
                with self.db.transaction():
                    self.remove_vector_ids(ids, commit=False)
                    self.db.delete_file_ids(ids, commit=False)
                self._cleanup_thumbs([r["hash"] for r in rows])
            self.db.remove_folder_row(folder_str)
            self.db.clear_removed_under(folder_str)
            self._save_index()
        print(f"[index] Removed {num} files for {folder_str}")
        return num

    # ------------------------------------------------------------- OCR

    def set_device(self, device: str) -> None:
        """Apply a changed resolved device; the cached OCR reader is rebuilt on
        next use so it switches between DirectML and CPU with the setting."""
        if device != self.device:
            self.device = device
            self.ocr_reader = None

    def _get_ocr_reader(self):
        if self.ocr_reader is None:
            print("Loading RapidOCR ...")
            self.ocr_reader, used_dml = _new_ocr_reader(self.device == "directml")
            print(f"[+] RapidOCR loaded ({'GPU' if used_dml else 'CPU'})")
        return self.ocr_reader

    def estimate_ocr_ms(self, device: str = "directml") -> Optional[float]:
        """Time one OCR pass over a synthetic page of text so the setup screen can
        quote a per-image cost measured on this machine. Cached per provider."""
        from PIL import ImageDraw, ImageFont
        key = "dml" if device == "directml" else "cpu"
        if key in self._ocr_estimate_cache:
            return self._ocr_estimate_cache[key]
        reader, used_dml = _new_ocr_reader(key == "dml")
        if key == "dml" and not used_dml:
            key = "cpu"
            if key in self._ocr_estimate_cache:
                return self._ocr_estimate_cache[key]
        # a representative photo-sized page: long edge capped like _extract_text
        img = Image.new("RGB", (self.OCR_MAX_EDGE, self.OCR_MAX_EDGE * 9 // 16), "white")
        draw = ImageDraw.Draw(img)
        try:
            font = ImageFont.load_default(size=28)
        except TypeError:
            font = ImageFont.load_default()
        words = ("the quick brown fox jumps over the lazy dog while indexing photos "
                 "from a summer holiday in the mountains near the lake").split()
        rng = random.Random(7)  # deterministic page so measurements are comparable
        y = 24
        while y < img.height - 40:
            line = " ".join(rng.choice(words) for _ in range(9))
            draw.text((32, y), line, fill="black", font=font)
            y += 38
        arr = np.asarray(img)
        reader(arr)  # warmup: first call pays model/session init
        start = time.perf_counter()
        reader(arr)
        ms = (time.perf_counter() - start) * 1000.0
        self._ocr_estimate_cache[key] = ms
        return ms

    # OCR does not need full resolution; screens/photos are often 4K+, which
    # makes RapidOCR take seconds per image. Capping the long edge keeps text
    # readable while cutting OCR time several-fold.
    OCR_MAX_EDGE = 1600
    OCR_MAX_CHARS = 20000
    EMBED_MAX_EDGE = 512  # models resize to <=336px internally; 1024 held ~600 MB per 200-file batch

    def _extract_text(self, image_path: Path) -> str:
        try:
            reader = self._get_ocr_reader()
            with Image.open(image_path) as im:
                im = im.convert("RGB")
                if max(im.size) > self.OCR_MAX_EDGE:
                    im.thumbnail((self.OCR_MAX_EDGE, self.OCR_MAX_EDGE), Image.Resampling.LANCZOS)
                result, _ = reader(np.asarray(im))
            if not result:
                return ""
            text = "\n".join(line[1] for line in result if line and len(line) > 1 and line[1])
            return text[: self.OCR_MAX_CHARS]
        except Exception as e:
            print(f"OCR failed for {image_path}: {e}")
            return ""

    # ------------------------------------------------------------- documents

    def _extract_text_from_images(self, images: list) -> str:
        """OCR already-rendered page images (scanned PDFs)."""
        try:
            reader = self._get_ocr_reader()
            out = []
            for img in images:
                result, _ = reader(np.asarray(img))
                if result:
                    out.extend(line[1] for line in result if line and len(line) > 1 and line[1])
            return "\n".join(out)
        except Exception as e:
            print(f"OCR failed: {e}")
            return ""

    def _image_thumb(self, img: Image.Image, content_hash: str, size: int = 320) -> str:
        """Thumbnail from an in-memory image (rendered PDF page)."""
        name = f"{content_hash}.jpg"
        out = self.thumbs_dir / name
        if out.exists():
            return name
        im = img.convert("RGB")
        im.thumbnail((size, size), Image.Resampling.LANCZOS)
        tmp = self.thumbs_dir / f".{content_hash}.{os.getpid()}-{time.time_ns()}.tmp.jpg"
        im.save(tmp, format="JPEG", quality=82, progressive=True, optimize=True)
        tmp.replace(out)
        return name

    def _doc_thumb(self, path: Path, content_hash: str) -> str:
        """Generated 'document card' thumbnail for text-only docs (txt/md/docx)."""
        from PIL import ImageDraw
        name = f"{content_hash}.jpg"
        out = self.thumbs_dir / name
        if out.exists():
            return name
        ext = path.suffix.upper().lstrip(".") or "DOC"
        img = Image.new("RGB", (320, 320), (24, 26, 32))
        d = ImageDraw.Draw(img)
        d.polygon([(236, 0), (320, 84), (320, 0)], fill=(36, 39, 50))
        d.rectangle([42, 44, 278, 278], outline=(62, 66, 80), width=2)
        d.text((58, 58), ext, fill=(245, 180, 60))
        y = 100
        for w in (180, 200, 160, 190, 140, 170, 110):
            if y > 250:
                break
            d.rectangle([58, y, 58 + w, y + 9], fill=(88, 93, 108))
            y += 24
        tmp = self.thumbs_dir / f".{content_hash}.{os.getpid()}-{time.time_ns()}.tmp.jpg"
        img.save(tmp, format="JPEG", quality=85)
        tmp.replace(out)
        return name

    @staticmethod
    def _docx_text(path: Path) -> str:
        import zipfile
        with zipfile.ZipFile(path) as z:
            # read capped: a zip bomb entry could otherwise expand to gigabytes
            with z.open("word/document.xml") as f:
                xml = f.read(2_000_000).decode("utf-8", "ignore")
        xml = re.sub(r"</w:p>", "\n", xml)
        return re.sub(r"<[^>]+>", "", xml)

    def _process_pdf(self, path: Path, content_hash: str, queue=None, job_id=None) -> dict:
        import pypdfium2 as pdfium
        doc = pdfium.PdfDocument(str(path))
        try:
            pages = len(doc)
            size = doc[0].get_size() if pages else None  # (width, height) in points
            text_parts, total = [], 0
            text_pages = min(pages, self.MAX_PDF_TEXT_PAGES)
            for i in range(text_pages):
                if i % 10 == 0:
                    self._check_cancel(queue, job_id)
                tp = doc[i].get_textpage()
                try:
                    t = tp.get_text_range()
                finally:
                    tp.close()
                text_parts.append(t)
                total += len(t)
                if total > self.MAX_DOC_TEXT_CHARS:
                    break
            page_images = []
            for i in range(min(pages, self.MAX_PDF_PAGES_EMBED)):
                self._check_cancel(queue, job_id)
                pw, ph = doc[i].get_size()
                # clamp both axes so a huge page (e.g. a 20000 pt poster) can't OOM
                scale = min(2.0, 4096 / max(pw, 1), 4096 / max(ph, 1))
                page_images.append(doc[i].render(scale=scale).to_pil().convert("RGB"))
            date_taken = None
            meta = doc.get_metadata_dict() if hasattr(doc, "get_metadata_dict") else {}
            m = re.match(r"D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})",
                         meta.get("CreationDate") or "")
            if m:
                try:
                    date_taken = datetime(*(int(x) for x in m.groups())).isoformat()
                except ValueError:
                    pass
            thumb = (self._image_thumb(page_images[0], content_hash) if page_images
                     else self._doc_thumb(path, content_hash))
            return {
                "text": "\n".join(text_parts),
                "pages": pages,
                "width": int(size[0]) if size else None,
                "height": int(size[1]) if size else None,
                "date_taken": date_taken,
                "thumb": thumb,
                "page_images": page_images,
                "embed_text": None,  # PDFs embed visually (page 1) like images
            }
        finally:
            doc.close()

    def _process_document(self, path: Path, content_hash: str, queue=None, job_id=None) -> dict:
        ext = path.suffix.lower()
        if ext == ".pdf":
            return self._process_pdf(path, content_hash, queue=queue, job_id=job_id)
        if ext == ".docx":
            text = self._docx_text(path)
        else:
            # read only the first chunk; a multi-GB .txt must not stall the worker
            with open(path, "rb") as f:
                text = f.read(self.MAX_DOC_TEXT_CHARS + 1).decode("utf-8", errors="ignore")
        text = text[: self.MAX_DOC_TEXT_CHARS]
        return {
            "text": text,
            "pages": 1,
            "width": None, "height": None,
            "date_taken": None,
            "thumb": self._doc_thumb(path, content_hash),
            "page_images": [],
            "embed_text": text[:4000],
        }

    # ------------------------------------------------------------- search

    def is_indexed(self) -> bool:
        return self.db.count_files() > 0

    def num_images(self) -> int:
        return self.db.count_files()

    @property
    def indexed_folders(self) -> list[str]:
        return self.db.list_folders()

    def _resolve_filters(self, folder_filters: Optional[List[str]]) -> list[str]:
        if not folder_filters:
            return []
        return [str(Path(f).resolve()) for f in folder_filters]

    def _faiss_search(self, query_vec: np.ndarray, k: int) -> tuple[np.ndarray, np.ndarray]:
        q = np.asarray(query_vec, dtype=np.float32).reshape(1, -1)
        faiss.normalize_L2(q)
        with self.lock:
            if self.index is None:
                return np.asarray([], dtype=np.float32), np.asarray([], dtype=np.int64)
            ntotal = self.index.ntotal
            if ntotal == 0:
                return np.asarray([], dtype=np.float32), np.asarray([], dtype=np.int64)
            # over-fetch to compensate for tombstoned vectors, then filter them out
            fetch_k = max(1, min(k + len(self.tombstones), ntotal))
            # HNSW is not safe for concurrent read+write, so reads take the lock
            # too; efSearch must grow with fetch_k or recall collapses on big k
            # IndexIDMap2.index is the upcast Index; downcast to reach .hnsw
            inner = getattr(self.index, "index", self.index)
            try:
                base = faiss.downcast_index(inner)
            except Exception:
                base = inner
            hnsw = getattr(base, "hnsw", None)
            old_ef = getattr(hnsw, "efSearch", None) if hnsw is not None else None
            try:
                if hnsw is not None:
                    hnsw.efSearch = max(64, min(fetch_k, 2048))
                scores, ids = self.index.search(q, fetch_k)
            finally:
                # restore so one big-k search doesn't leave efSearch high for
                # every later search (permanent slowdown)
                if hnsw is not None and old_ef is not None:
                    try:
                        hnsw.efSearch = old_ef
                    except Exception:
                        pass
        keep_s, keep_i = [], []
        for s, i in zip(scores[0], ids[0]):
            if i == -1 or int(i) in self.tombstones:
                continue
            keep_s.append(float(s))
            keep_i.append(int(i))
            if len(keep_i) >= k:
                break
        return np.asarray(keep_s, dtype=np.float32), np.asarray(keep_i, dtype=np.int64)

    @staticmethod
    def _text_tier_score(query_lower: str, ocr_text: str) -> float:
        if not ocr_text:
            return 0.0
        # only the head of the text is worth scanning; a full-text fuzzy match
        # over 200 KB strings per candidate made searches take minutes
        ocr_lower = ocr_text[:4000].lower()
        try:
            word_pattern = re.compile(r"\b" + re.escape(query_lower) + r"\b", re.IGNORECASE)
        except re.error:
            word_pattern = None
        if word_pattern and word_pattern.search(ocr_lower):
            return 1.0
        if any(w.startswith(query_lower) for w in ocr_lower.split()):
            return 0.7
        if query_lower in ocr_lower:
            if ocr_lower.count(" ") < 3:
                return 0.9
            length_ratio = len(query_lower) / max(len(ocr_lower), 1)
            return 0.4 + 0.1 * min(length_ratio, 1.0)
        return 0.0

    @staticmethod
    def _fuse(semantic_score: float, text_score: float) -> float:
        if text_score > 0.6:
            return 0.7 * text_score + 0.3 * semantic_score
        if text_score > 0.3:
            return 0.4 * text_score + 0.6 * semantic_score
        return semantic_score

    def _row_to_result(self, row, score, semantic_score, text_score) -> dict:
        return {
            "id": row["id"],
            "image_path": row["path"],
            "score": float(score),
            "semantic_score": float(semantic_score),
            "text_score": float(text_score),
            "thumb": row["thumb"],
            "date_taken": row["date_taken"],
            "indexed_at": row["indexed_at"],
            "width": row["width"],
            "height": row["height"],
            "kind": row["kind"],
            "pages": row["pages"],
            "gps_lat": row["gps_lat"],
            "gps_lon": row["gps_lon"],
        }

    def _search_ids(self, query_vec, top_k, folder_filters, use_hybrid, query_text="") -> list[dict]:
        if self.index is None or self.index.ntotal == 0:
            return []
        resolved = self._resolve_filters(folder_filters)

        semantic_k = min(max(top_k * 5, 200), self.index.ntotal)
        sem_scores, sem_ids = self._faiss_search(query_vec, semantic_k)
        sem_map = {int(i): float(s) for i, s in zip(sem_ids, sem_scores) if i != -1}

        candidate_ids = set(sem_map)
        fts_map: dict[int, float] = {}
        if use_hybrid and query_text:
            fts_map = self.db.fts_search(query_text, limit=min(2000, max(top_k * 10, 500)))
            candidate_ids |= set(fts_map)

        # lite columns + substr(ocr_text, 1, 4000): _text_tier_score only reads the
        # 4 KB head, loading full 200 KB OCR texts for every candidate blew up memory
        rows = self.db.files_by_ids(
            list(candidate_ids),
            columns=FILE_COLUMNS_LITE + ", substr(ocr_text, 1, 4000) AS ocr_text",
        )
        query_lower = query_text.lower()
        results = []
        for fid, row in rows.items():
            if resolved and not any(
                row["folder"] == f or row["path"].startswith(f + os.sep) for f in resolved
            ):
                continue
            sem = sem_map.get(fid, 0.0)
            text = self._text_tier_score(query_lower, row["ocr_text"]) if query_lower else 0.0
            if fid in fts_map and text == 0.0:
                text = 0.35  # FTS matched a token the tier logic missed
            combined = self._fuse(sem, text) if use_hybrid else sem
            results.append(self._row_to_result(row, combined, sem, text))

        results.sort(key=lambda r: r["score"], reverse=True)
        results = results[:top_k]
        return results

    def search(self, query: str, top_k: int = 20, use_hybrid: bool = True,
               folder_filters: Optional[List[str]] = None) -> List[dict]:
        if not self.is_indexed():
            raise ValueError("Nothing is indexed yet. Add a folder to start.")
        query = query[:512]  # defense in depth: huge queries explode FTS/regex (sec22)
        # re-typing the same query (debounce, filter tweaks) would re-encode for
        # nothing; keep a small LRU of query embeddings keyed by the model too,
        # so vectors from a previous model are never reused (different
        # embedding space/dim makes FAISS raise a bare AssertionError)
        with self._model_lock:
            model = self.model
            cache = self._query_cache
            key = (model, query, use_hybrid)
            if key in cache:
                cache.move_to_end(key)
                emb = cache[key]
            else:
                emb = model.encode_text(query)
                cache[key] = emb
                if len(cache) > 64:
                    cache.popitem(last=False)
        return self._search_ids(emb, top_k, folder_filters, use_hybrid, query)

    def search_by_image(self, image: Image.Image, top_k: int = 20,
                        folder_filters: Optional[List[str]] = None) -> List[dict]:
        if not self.is_indexed():
            raise ValueError("Nothing is indexed yet. Add a folder to start.")
        with self._model_lock:
            emb = self.model.encode_images([image])
        return self._search_ids(emb[0], top_k, folder_filters, False, "")

    def search_similar(self, image_path: str, top_k: int = 20,
                       folder_filters: Optional[List[str]] = None) -> List[dict]:
        path = Path(image_path)
        if not path.exists():
            raise FileNotFoundError(f"Image not found: {image_path}")
        if path.suffix.lower() not in self.IMAGE_FORMATS:
            raise ValueError("Similar search works with photos only.")
        with Image.open(path) as img:
            return self.search_by_image(img.convert("RGB"), top_k, folder_filters)

    # ------------------------------------------------------- duplicates etc.

    def find_duplicates(self, threshold: Optional[float] = None, max_files: int = 50000) -> dict:
        """Exact duplicates by content hash + near-duplicates by embedding cosine."""
        if threshold is None:
            threshold = float(self.db.get_setting("near_dup_threshold", self.NEAR_DUP_THRESHOLD))
        total_files = self.db.count_files()
        result = {"exact": self.db.duplicate_hash_groups(), "near": [],
                  "scanned_files": min(total_files, max_files),
                  "capped": total_files > max_files}

        ids = [r["id"] for r in self.db.query(
            "SELECT id FROM files ORDER BY id LIMIT ?", (max_files,))]
        if len(ids) < 2:
            return result

        parent = {i: i for i in ids}

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        def union(a, b):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        chunk = 1000
        for start in range(0, len(ids), chunk):
            # reconstruct + search under the lock: HNSW is not safe for
            # concurrent read while the worker adds vectors
            with self.lock:
                batch_ids = []
                vec_list = []
                for i in ids[start:start + chunk]:
                    v = self._reconstruct_or_none(i)
                    if v is not None:
                        batch_ids.append(i)
                        vec_list.append(v)
                if not batch_ids:
                    continue
                vecs = np.stack(vec_list).astype(np.float32)
                faiss.normalize_L2(vecs)
                k = min(10, len(ids))
                # the dup scan only needs high-similarity neighbors, so a low
                # efSearch is enough — at 50k files the default ef makes this
                # endpoint take ~7.5s; ef=16 measured ~2.1s with same groups
                base = self.index.index if isinstance(self.index, faiss.IndexIDMap2) else self.index
                hnsw = faiss.downcast_index(base)
                if hasattr(hnsw, "hnsw"):
                    old_ef = hnsw.hnsw.efSearch
                    hnsw.hnsw.efSearch = 16
                    try:
                        scores, nn = self.index.search(vecs, k)
                    finally:
                        hnsw.hnsw.efSearch = old_ef
                else:
                    scores, nn = self.index.search(vecs, k)
            for row_i, bid in enumerate(batch_ids):
                for s, nid in zip(scores[row_i], nn[row_i]):
                    if nid == -1 or int(nid) == bid or int(nid) in self.tombstones:
                        continue
                    if float(s) >= threshold:
                        union(bid, int(nid))

        groups: dict[int, list[int]] = {}
        for i in ids:
            groups.setdefault(find(i), []).append(i)

        # one chunked hash lookup for all members instead of a full-row
        # (200 KB ocr_text each) query per member
        all_members = [m for g in groups.values() if len(g) > 1 for m in g]
        hash_by_id = {}
        for start in range(0, len(all_members), 500):  # SQLite caps bound variables (~999)
            chunk = all_members[start:start + 500]
            for r in self.db.query(
                "SELECT id, hash FROM files WHERE id IN (%s)" % ",".join("?" for _ in chunk),
                tuple(chunk),
            ):
                hash_by_id[r["id"]] = r["hash"]

        near = []
        for members in groups.values():
            if len(members) > 1:
                # skip groups that are already exact-duplicate groups; members
                # without a hash must not collapse into a single None bucket
                hashes = {hash_by_id[m] for m in members if hash_by_id.get(m) is not None}
                if hashes and len(hashes) == 1 and len(hashes) == len(members):
                    continue
                # lite columns: full ocr_text per member made this payload multi-MB
                rows = self.db.files_by_ids(members, columns=FILE_COLUMNS_LITE)
                shown = members[:50]  # cap the payload; count still reports the full group
                near.append({
                    "kind": "near",
                    "count": len(members),
                    "files": [dict(rows[m]) for m in shown if m in rows],
                })
        near.sort(key=lambda g: g["count"], reverse=True)
        result["near"] = near[:200]
        return result

    def timeline(self) -> list[dict]:
        buckets = self.db.timeline_buckets()
        sample_ids = [b["sample_id"] for b in buckets if b["sample_id"] is not None]
        rows = self.db.files_by_ids(sample_ids)
        for b in buckets:
            sid = b["sample_id"]
            b["sample_thumb"] = rows[sid]["thumb"] if sid in rows else None
        return buckets

    def browse(self, folder: Optional[str] = None,
               month: Optional[str] = None, limit: int = 200, offset: int = 0,
               cluster: Optional[str] = None, kind: Optional[str] = None,
               before: Optional[tuple] = None) -> dict:
        rows, total = self.db.list_files(folder=folder, month=month, limit=limit,
                                         offset=offset, cluster=cluster, kind=kind,
                                         before=before)
        next_cursor = None
        if rows:
            last = rows[-1]
            next_cursor = f"{last['sort_date']}|{last['id']}"
        return {
            "total": total,
            "next_cursor": next_cursor,
            "files": [{
                "id": r["id"], "image_path": r["path"], "thumb": r["thumb"],
                "date_taken": r["date_taken"], "indexed_at": r["indexed_at"],
                "width": r["width"], "height": r["height"],
                "kind": r["kind"], "pages": r["pages"],
                "gps_lat": r["gps_lat"], "gps_lon": r["gps_lon"],
            } for r in rows],
        }
