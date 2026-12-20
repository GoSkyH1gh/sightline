"""Indexer: incremental image indexing on top of SQLite + FAISS (HNSW).

- SQLite (`db.py`) owns all metadata; FAISS only stores vectors, addressed by
  the `files.id` row id via IndexIDMap2, so deletions and moves are cheap.
- Content hashes (BLAKE2b) make re-indexing incremental and let moved or
  duplicated files reuse their OCR/tags/embedding.
- Runs inside the persistent job queue (`jobs.py`), so indexing resumes after
  a restart and never blocks the API.
"""

import hashlib
import os
import re
import threading
from difflib import SequenceMatcher
from pathlib import Path
from typing import List, Optional, Tuple, Union

import faiss
import numpy as np
from PIL import Image

from db import Database, utcnow
from metadata_service import MetadataService
from models import EmbeddingModel
from tags import TagClassifier
from thumbnails import ensure_thumb


class JobCancelled(Exception):
    pass


class ImageIndexer:
    SUPPORTED_FORMATS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"}
    BATCH_SIZE = 200
    HNSW_M = 32
    NEAR_DUP_THRESHOLD = 0.97

    def __init__(self, model: EmbeddingModel, db: Database, index_dir: str = "./index_data",
                 use_ocr: bool = True, classifier: Optional[TagClassifier] = None,
                 queue=None):
        self.model = model
        self.db = db
        self.queue = queue
        self.lock = threading.Lock()

        self.index_dir = Path(index_dir)
        self.index_dir.mkdir(exist_ok=True)
        self.thumbs_dir = self.index_dir / "thumbs"
        self.thumbs_dir.mkdir(exist_ok=True)
        self.index_path = self.index_dir / "faiss.index"

        self.use_ocr = use_ocr
        self.ocr_reader = None
        self.classifier = classifier

        self.index = None  # faiss.IndexIDMap2 wrapping IndexHNSWFlat
        # HNSW cannot delete vectors, so removed ids are tombstoned here and
        # filtered out of results; compact() rebuilds the index when they pile up.
        self.tombstones: set[int] = set()
        self._load_index()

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
            return f"err-{os.path.getmtime(file_path)}"

    def _progress(self, job_id, **kw):
        if self.queue is not None and job_id is not None:
            self.queue.progress(job_id, **kw)

    def _check_cancel(self, queue, job_id):
        if queue is None:
            return
        queue.wait_if_paused(job_id)
        if queue.cancel_requested:
            raise JobCancelled()

    # ------------------------------------------------------------- load/save

    def _new_index(self, dim: int):
        # inner product on L2-normalized vectors == cosine similarity
        base = faiss.IndexHNSWFlat(dim, self.HNSW_M, faiss.METRIC_INNER_PRODUCT)
        base.hnsw.efConstruction = 80
        base.hnsw.efSearch = 64
        return faiss.IndexIDMap2(base)

    def remove_vector_ids(self, ids: list[int]) -> None:
        """Tombstone vectors (HNSW can't delete); compacts when they pile up."""
        ids = [i for i in ids if i not in self.tombstones]
        if not ids:
            return
        self.tombstones.update(ids)
        self.db.executemany(
            "INSERT OR IGNORE INTO vector_tombstones(id) VALUES (?)",
            [(i,) for i in ids],
        )
        if len(self.tombstones) > max(1000, self.index.ntotal // 10):
            self.compact()

    def compact(self) -> None:
        """Rebuild the FAISS index without tombstoned vectors."""
        if not self.tombstones:
            return
        dim = self.index.d
        new_index = self._new_index(dim)
        rows = self.db.query("SELECT id FROM files")
        ids = [r["id"] for r in rows]
        chunk = 1000
        for start in range(0, len(ids), chunk):
            batch = ids[start:start + chunk]
            vecs = np.stack([self.index.reconstruct(i) for i in batch]).astype(np.float32)
            new_index.add_with_ids(vecs, np.asarray(batch, dtype=np.int64))
        self.index = new_index
        self.tombstones.clear()
        self.db.execute("DELETE FROM vector_tombstones")
        self._save_index()
        print(f"[index] Compacted vector index: {new_index.ntotal} live vectors")

    def _load_index(self):
        dim = self.model.embedding_dim
        saved_model = self.db.get_setting("model_name")
        if saved_model and saved_model != self.model.model_name:
            print(f"[!] Model changed ({saved_model} -> {self.model.model_name}); wiping index")
            self.db.execute("DELETE FROM files")
            self.db.execute("DELETE FROM file_tags")
            self.db.set_setting("model_name", self.model.model_name)
            if self.index_path.exists():
                self.index_path.unlink()
            self.index = None

        if self.index_path.exists():
            try:
                idx = faiss.read_index(str(self.index_path))
                if idx.d != dim:
                    raise ValueError(f"index dim {idx.d} != model dim {dim}")
                self.index = idx
                print(f"[+] Loaded FAISS index with {idx.ntotal} vectors")
            except Exception as e:
                print(f"[!] Could not load FAISS index ({e}); starting empty")
                self.index = None

        self.tombstones = {r["id"] for r in self.db.query("SELECT id FROM vector_tombstones")}

        if self.index is None:
            if self.db.count_files() > 0:
                print("[!] DB has files but no vector index; clearing metadata (will re-index)")
                self.db.execute("DELETE FROM files")
                self.db.execute("DELETE FROM file_tags")
            self.index = self._new_index(dim)
            self.db.set_setting("model_name", self.model.model_name)

    def _save_index(self):
        faiss.write_index(self.index, str(self.index_path))

    # ------------------------------------------------------------- indexing

    def index_folder(self, folder_path: Union[Path, str], queue=None, job_id=None) -> int:
        """Incrementally index a folder. Designed to run as a queue job."""
        queue = queue or self.queue
        folder_path = Path(folder_path).resolve()
        folder_str = str(folder_path)

        with self.lock:
            self.db.add_folder(folder_str)

        self._progress(job_id, phase="scanning", total=0, processed=0)
        print(f"[index] Scanning {folder_str} ...")

        # 1. Scan disk
        current_disk: dict[str, float] = {}
        for p in folder_path.rglob("*"):
            if p.is_file() and p.suffix.lower() in self.SUPPORTED_FORMATS:
                try:
                    current_disk[str(p.resolve())] = os.path.getmtime(p)
                except OSError:
                    continue

        # 2. Existing rows owned by this folder
        owned_rows = self.db.query(
            "SELECT * FROM files WHERE folder = ? OR path LIKE ?",
            (folder_str, folder_str.rstrip("\\/") + "/" + "%"),
        )
        owned_by_path = {r["path"]: r for r in owned_rows}

        deleted_paths = set(owned_by_path) - set(current_disk)
        deleted_ids = [owned_by_path[p]["id"] for p in deleted_paths]

        # 3. Plan
        keep_ids: list[int] = []          # rows that stay untouched
        clone_specs: list[tuple[str, int, str, float]] = []  # (new_path, src_row_id, hash, mtime)
        to_process: list[tuple[str, str, float]] = []        # (path, hash, mtime)
        processed = 0
        self._progress(job_id, phase="hashing", total=len(current_disk), processed=0)

        for path_str, mtime in current_disk.items():
            self._check_cancel(queue, job_id)
            processed += 1
            self._progress(job_id, processed=processed)
            row = owned_by_path.get(path_str)
            if row is not None and abs(mtime - row["mtime"]) < 0.1:
                keep_ids.append(row["id"])
                continue
            img_hash = self._calculate_hash(Path(path_str))
            src = self.db.find_by_hash(img_hash)
            if src is not None and src["path"] != path_str:
                clone_specs.append((path_str, src["id"], img_hash, mtime))
            elif src is not None and src["path"] == path_str:
                # same content at same path but mtime moved: just refresh mtime
                keep_ids.append(src["id"])
                self.db.update_file(src["id"], {"mtime": mtime})
            else:
                to_process.append((path_str, img_hash, mtime))

        self._progress(job_id, phase="embedding", total=len(to_process), processed=0)
        print(f"[index] {len(current_disk)} on disk, {len(keep_ids)} kept, "
              f"{len(clone_specs)} cloned by hash, {len(to_process)} to process, {len(deleted_ids)} deleted")

        # 4. Clone rows for moved/duplicated content first (reuse vector, OCR, tags, thumb),
        #    because the source row may be deleted right after.
        # 5. Apply deletions
        for new_path, src_id, img_hash, mtime in clone_specs:
            self._check_cancel(queue, job_id)
            src = self.db.get_file(src_id)
            if src is None:
                continue
            vec = self.index.reconstruct(src_id)
            row = {
                "path": new_path, "folder": folder_str, "hash": img_hash, "mtime": mtime,
                "size_bytes": src["size_bytes"], "width": src["width"], "height": src["height"],
                "date_taken": src["date_taken"], "camera_model": src["camera_model"],
                "gps_lat": src["gps_lat"], "gps_lon": src["gps_lon"],
                "ocr_text": src["ocr_text"], "thumb": src["thumb"], "indexed_at": utcnow(),
            }
            new_id = self.db.insert_file(row)
            self.index.add_with_ids(np.asarray([vec], dtype=np.float32), np.asarray([new_id], dtype=np.int64))
            tags = self.db.tags_for_files([src_id]).get(src_id, [])
            if tags:
                self.db.add_tags(new_id, [(t["name"], t["score"]) for t in tags])
            # if the old row's path no longer exists on disk, drop it
            if src["path"] not in current_disk:
                self.remove_vector_ids([src_id])
                self.db.delete_file_ids([src_id])

        # 5. Apply deletions (paths that vanished from disk)
        if deleted_ids:
            self.remove_vector_ids(deleted_ids)
            self.db.delete_file_ids(deleted_ids)

        # 6. Process genuinely new/changed files in batches
        for i in range(0, len(to_process), self.BATCH_SIZE):
            self._check_cancel(queue, job_id)
            batch = to_process[i:i + self.BATCH_SIZE]

            self._progress(job_id, phase="ocr", total=len(to_process), processed=i)
            images, rows, hashes = [], [], []
            for path_str, img_hash, mtime in batch:
                try:
                    p = Path(path_str)
                    img = Image.open(p).convert("RGB")
                    ocr_text = self._extract_text(p) if self.use_ocr else ""
                    meta = MetadataService.extract_metadata(p)
                    thumb = ensure_thumb(p, self.thumbs_dir, img_hash)
                    images.append(img)
                    rows.append({
                        "path": path_str, "folder": folder_str, "hash": img_hash, "mtime": mtime,
                        "size_bytes": meta["size_bytes"], "width": meta["width"], "height": meta["height"],
                        "date_taken": meta["date_taken"], "camera_model": meta["camera_model"],
                        "gps_lat": meta["gps_lat"], "gps_lon": meta["gps_lon"],
                        "ocr_text": ocr_text, "thumb": thumb, "indexed_at": utcnow(),
                    })
                    hashes.append(img_hash)
                except Exception as e:
                    print(f"[!] Error processing {path_str}: {e}")

            if not images:
                continue

            self._progress(job_id, phase="embedding", total=len(to_process), processed=i + len(batch))
            embeddings = np.asarray(self.model.encode_images(images), dtype=np.float32)
            faiss.normalize_L2(embeddings)

            ids = []
            for row in rows:
                ids.append(self.db.insert_file(row))
            id_arr = np.asarray(ids, dtype=np.int64)
            self.index.add_with_ids(embeddings, id_arr)

            if self.classifier is not None:
                tag_lists = self.classifier.classify(embeddings)
                for fid, tags in zip(ids, tag_lists):
                    if tags:
                        self.db.add_tags(fid, tags)

            self._save_index()
            self._progress(job_id, phase="saving", total=len(to_process), processed=i + len(batch))
            print(f"[index] Checkpoint: {self.db.count_files()} files, {self.index.ntotal} vectors")

        self._save_index()
        self._progress(job_id, phase="done", processed=len(to_process), total=len(to_process))
        print(f"[index] Done. Total: {self.db.count_files()} files")
        return self.db.count_files()

    def remove_folder(self, folder_path: Union[Path, str], queue=None, job_id=None) -> int:
        folder_path = Path(folder_path).resolve()
        folder_str = str(folder_path)
        with self.lock:
            rows = self.db.query(
                "SELECT id FROM files WHERE folder = ? OR path LIKE ?",
                (folder_str, folder_str.rstrip("\\/") + "/" + "%"),
            )
            ids = [r["id"] for r in rows]
            num = len(ids)
            if ids:
                self.remove_vector_ids(ids)
                self.db.delete_file_ids(ids)
            self.db.remove_folder_row(folder_str)
            self._save_index()
        print(f"[index] Removed {num} files for {folder_str}")
        return num

    # ------------------------------------------------------------- OCR

    def _get_ocr_reader(self):
        if self.ocr_reader is None:
            from rapidocr_onnxruntime import RapidOCR
            print("Loading RapidOCR ...")
            try:
                self.ocr_reader = RapidOCR(det_use_dml=True, cls_use_dml=True, rec_use_dml=True)
            except Exception:
                self.ocr_reader = RapidOCR()
            print("[+] RapidOCR loaded")
        return self.ocr_reader

    def _extract_text(self, image_path: Path) -> str:
        try:
            reader = self._get_ocr_reader()
            result, _ = reader(str(image_path))
            if not result:
                return ""
            return "\n".join(line[1] for line in result if line and len(line) > 1 and line[1])
        except Exception as e:
            print(f"OCR failed for {image_path}: {e}")
            return ""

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
        ntotal = self.index.ntotal
        if ntotal == 0:
            return np.asarray([], dtype=np.float32), np.asarray([], dtype=np.int64)
        # over-fetch to compensate for tombstoned vectors, then filter them out
        fetch_k = max(1, min(k + len(self.tombstones), ntotal))
        scores, ids = self.index.search(q, fetch_k)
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
        ocr_lower = ocr_text.lower()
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
        matcher = SequenceMatcher(None, query_lower, ocr_lower)
        return matcher.ratio() * 0.3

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
            "ocr_text": row["ocr_text"] or "",
            "thumb": row["thumb"],
            "date_taken": row["date_taken"],
            "width": row["width"],
            "height": row["height"],
        }

    def _search_ids(self, query_vec, top_k, folder_filters, use_hybrid, query_text="") -> list[dict]:
        if self.index.ntotal == 0:
            return []
        resolved = self._resolve_filters(folder_filters)

        semantic_k = min(max(top_k * 20, 1000), self.index.ntotal)
        sem_scores, sem_ids = self._faiss_search(query_vec, semantic_k)
        sem_map = {int(i): float(s) for i, s in zip(sem_ids, sem_scores) if i != -1}

        candidate_ids = set(sem_map)
        fts_map: dict[int, float] = {}
        if use_hybrid and query_text:
            fts_map = self.db.fts_search(query_text, limit=2000)
            candidate_ids |= set(fts_map)

        rows = self.db.files_by_ids(list(candidate_ids))
        query_lower = query_text.lower()
        results = []
        for fid, row in rows.items():
            if resolved and not any(row["path"].startswith(f) for f in resolved):
                continue
            sem = sem_map.get(fid, 0.0)
            text = self._text_tier_score(query_lower, row["ocr_text"]) if query_lower else 0.0
            if fid in fts_map and text == 0.0:
                text = 0.35  # FTS matched a token the tier logic missed
            combined = self._fuse(sem, text) if use_hybrid else sem
            results.append(self._row_to_result(row, combined, sem, text))

        results.sort(key=lambda r: r["score"], reverse=True)
        return results[:top_k]

    def search(self, query: str, top_k: int = 20, use_hybrid: bool = True,
               folder_filters: Optional[List[str]] = None) -> List[dict]:
        if not self.is_indexed():
            raise ValueError("No index loaded")
        emb = self.model.encode_text(query)
        return self._search_ids(emb, top_k, folder_filters, use_hybrid, query)

    def search_by_image(self, image: Image.Image, top_k: int = 20,
                        folder_filters: Optional[List[str]] = None) -> List[dict]:
        if not self.is_indexed():
            raise ValueError("No index loaded")
        emb = self.model.encode_images([image])
        return self._search_ids(emb[0], top_k, folder_filters, False, "")

    def search_similar(self, image_path: str, top_k: int = 20,
                       folder_filters: Optional[List[str]] = None) -> List[dict]:
        path = Path(image_path)
        if not path.exists():
            raise FileNotFoundError(f"Image not found: {image_path}")
        with Image.open(path) as img:
            return self.search_by_image(img.convert("RGB"), top_k, folder_filters)

    # ------------------------------------------------------- duplicates etc.

    def find_duplicates(self, threshold: Optional[float] = None, max_files: int = 50000) -> dict:
        """Exact duplicates by content hash + near-duplicates by embedding cosine."""
        threshold = self.NEAR_DUP_THRESHOLD if threshold is None else threshold
        result = {"exact": self.db.duplicate_hash_groups(), "near": []}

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
            batch_ids = ids[start:start + chunk]
            vecs = np.stack([self.index.reconstruct(i) for i in batch_ids]).astype(np.float32)
            faiss.normalize_L2(vecs)
            k = min(10, len(ids))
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

        near = []
        for members in groups.values():
            if len(members) > 1:
                # skip groups that are already exact-duplicate groups
                hashes = {self.db.get_file(m)["hash"] for m in members}
                if len(hashes) == 1:
                    continue
                rows = self.db.files_by_ids(members)
                near.append({
                    "kind": "near",
                    "count": len(members),
                    "files": [dict(rows[m]) for m in members],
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

    def locations(self) -> list[dict]:
        clusters = self.db.location_clusters()
        sample_ids = [c["sample_id"] for c in clusters if c["sample_id"] is not None]
        rows = self.db.files_by_ids(sample_ids)
        for c in clusters:
            sid = c["sample_id"]
            c["sample_thumb"] = rows[sid]["thumb"] if sid in rows else None
        return clusters

    def list_tags(self, limit: int = 60) -> list[dict]:
        return self.db.list_tags(limit)

    def browse(self, folder: Optional[str] = None, tag: Optional[str] = None,
               month: Optional[str] = None, limit: int = 200, offset: int = 0) -> dict:
        rows, total = self.db.list_files(folder=folder, tag=tag, month=month, limit=limit, offset=offset)
        return {
            "total": total,
            "files": [{
                "id": r["id"], "image_path": r["path"], "thumb": r["thumb"],
                "date_taken": r["date_taken"], "width": r["width"], "height": r["height"],
                "ocr_text": r["ocr_text"],
            } for r in rows],
        }
