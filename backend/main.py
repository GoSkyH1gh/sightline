"""Sightline API.

Local-first: binds to 127.0.0.1 by default and requires a per-launch bearer
token so nothing on the network can reach the index. The standalone server
writes the token to index_data/.token (mode 0600); the embedded desktop app
(SIGHTLINE_EMBED=1) never writes it to disk. In dev mode (SIGHTLINE_DEV=1)
the token is also exposed at /dev/token for the Vite dev server.
"""

import json
import os
import shutil
import re
import platform
import secrets
import sys
from pathlib import Path

# Fix Unicode output on Windows cp1252 terminals
if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if sys.stderr.encoding and sys.stderr.encoding.lower() != "utf-8":
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

from fastapi import FastAPI, HTTPException, Request, UploadFile, File, Depends, Query
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.middleware.base import BaseHTTPMiddleware
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field
from typing import List, Optional
import asyncio
import io
import subprocess
import time

from PIL import Image

# cap decoded pixels so a hostile/corrupt upload can't allocate gigabytes
Image.MAX_IMAGE_PIXELS = 60_000_000

from db import Database
from jobs import JobQueue
from models import EmbeddingModel, CLIPModel
from indexer import ImageIndexer
from watcher import FolderWatcher
import hardware
import settings as settings_mod
import model_store

# ---------------------------------------------------------------- config

HOST = os.environ.get("SIGHTLINE_HOST", "127.0.0.1")
PORT = int(os.environ.get("SIGHTLINE_PORT", "8000"))
DEV_MODE = os.environ.get("SIGHTLINE_DEV", "") == "1"
# set by the Tauri shell: token arrives via env and must not hit disk
EMBEDDED = os.environ.get("SIGHTLINE_EMBED", "") == "1"
DATA_DIR = Path(os.environ.get("SIGHTLINE_DATA_DIR", "./index_data")).resolve()
MODELS_DIR = DATA_DIR / "models"
ACTIVE_MODEL = os.environ.get("SIGHTLINE_MODEL", "clip-ViT-L-14")

# ---------------------------------------------------------------- app

# Token: from env (set by the desktop shell) or generated per launch.
TOKEN = os.environ.get("SIGHTLINE_TOKEN") or secrets.token_urlsafe(32)
# per-launch id echoed by /status so the desktop shell can tell its own
# embedded backend apart from a foreign process that grabbed the same port
BOOT_ID = os.environ.get("SIGHTLINE_BOOT_ID") or secrets.token_hex(8)
TOKEN_FILE = DATA_DIR / ".token"

bearer = HTTPBearer(auto_error=False)


def _norm_path(p: str) -> str:
    """Normalize a client-supplied path the same way indexed paths are stored."""
    try:
        return str(Path(p).resolve())
    except OSError:
        return str(Path(p))


def _decode_image(content: bytes):
    return Image.open(io.BytesIO(content)).convert("RGB")


def _reparse_swapped(p: Path) -> bool:
    """True if resolving p yields a different path. Indexed paths are stored
    fully resolved, so any difference means a symlink/junction was swapped
    into the chain after indexing (TOCTOU). normcase so drive-letter/case
    spelling alone never trips it."""
    try:
        return os.path.normcase(str(p.resolve())) != os.path.normcase(str(p))
    except OSError:
        return True


def _checked_source(path_str: str) -> Optional[Path]:
    """Re-validate an indexed path at serve time: refuse paths whose
    resolution changed since indexing (symlink/junction swap anywhere
    in the chain, not just the leaf)."""
    try:
        p = Path(path_str)
        if _reparse_swapped(p):
            return None
        resolved = p.resolve()
        if not resolved.is_file():
            return None
        return resolved
    except OSError:
        return None


PUBLIC_PATHS: set = set()  # "/" is token-gated too: unauthenticated it fingerprints the app (sec22)
if DEV_MODE:
    PUBLIC_PATHS |= {"/dev/token", "/docs", "/openapi.json"}


async def require_token(request: Request, creds: Optional[HTTPAuthorizationCredentials] = Depends(bearer)):
    if request.url.path in PUBLIC_PATHS:
        return
    ok = False
    if creds is not None:
        try:
            # compare as bytes: compare_digest on str raises TypeError for
            # non-ASCII credentials (latin-1 decoded header), which must 401
            ok = secrets.compare_digest(creds.credentials.encode("utf-8", "ignore"),
                                        TOKEN.encode("utf-8"))
        except Exception:
            ok = False
    if not ok:
        raise HTTPException(status_code=401, detail="Unauthorized")


TAURI_ORIGINS = ["tauri://localhost", "http://tauri.localhost"]
# localhost dev-server origins only in dev mode: a release build must not
# grant CORS read access to any local web app that happens to use those ports
DEV_ORIGINS = ["http://localhost:5173", "http://localhost:5174"] if DEV_MODE else []
# extra origins can still be injected via env (tests, custom dev servers)
EXTRA_ORIGINS = [o.strip() for o in os.environ.get("SIGHTLINE_ALLOWED_ORIGINS", "").split(",") if o.strip()]

# auth is app-level so a future route can't forget it; public paths are checked
# inside require_token
app = FastAPI(title="Sightline API", docs_url="/docs" if DEV_MODE else None,
              openapi_url="/openapi.json" if DEV_MODE else None,
              dependencies=[Depends(require_token)])
app.add_middleware(
    CORSMiddleware,
    allow_origins=DEV_ORIGINS + TAURI_ORIGINS + EXTRA_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
# Host-header allowlist: DNS-rebinding defense in depth (the bearer token is
# the real barrier). TestClient sends Host: testserver, allowed in dev only.
# the middleware strips the port before matching, so these are bare hostnames
_ALLOWED_HOSTS = ["127.0.0.1", "localhost", "tauri.localhost"]
if DEV_MODE:
    _ALLOWED_HOSTS += ["testserver"]
app.add_middleware(TrustedHostMiddleware, allowed_hosts=_ALLOWED_HOSTS)

MAX_UPLOAD_BYTES = 25 * 1024 * 1024
# bound concurrent upload decodes: a 60 MP image allocates ~180 MB, and the
# default to_thread pool has ~40 threads (~7 GB worst case)
_decode_sem = asyncio.Semaphore(4)
# bound concurrent pypdfium renders: each can take seconds and real RAM (sec22)
_render_sem = asyncio.Semaphore(2)


def _quantize_width(width: int) -> int:
    """Snap render widths to 200 px steps so the page x width cache stays bounded."""
    return 200 * max(1, min(12, round(width / 200)))


class UploadLimitMiddleware(BaseHTTPMiddleware):
    """Reject oversized bodies on Content-Length alone, before Starlette's
    multipart parser spools the whole request to a temp file."""
    async def dispatch(self, request, call_next):
        if request.method in ("POST", "PUT", "PATCH"):
            cl = request.headers.get("content-length")
            if cl is not None:
                try:
                    # +1 MB slack for multipart boundary/headers; the endpoint
                    # still enforces the exact 25 MB on the file content itself
                    if int(cl) > MAX_UPLOAD_BYTES + 1024 * 1024:
                        return JSONResponse(
                            {"detail": "Upload too large (max 25 MB)"}, status_code=413)
                except ValueError:
                    pass
        return await call_next(request)

app.add_middleware(UploadLimitMiddleware)


# Global state
db: Optional[Database] = None
queue: Optional[JobQueue] = None
indexer: Optional[ImageIndexer] = None
model: Optional[EmbeddingModel] = None
watcher: Optional[FolderWatcher] = None


# ---------------------------------------------------------------- models

class IndexRequest(BaseModel):
    folder_path: str
    # None = use the ocr_default setting; explicit false skips OCR for huge folders
    ocr: Optional[bool] = None


class SearchRequest(BaseModel):
    query: str = Field(max_length=512)  # a huge query explodes the FTS5 OR-expression (sec22 HIGH)
    top_k: int = Field(default=20, ge=1, le=1000)
    use_hybrid: bool = True
    folder_paths: Optional[List[str]] = None


class ShowInFolderRequest(BaseModel):
    path: str


class SimilarSearchRequest(BaseModel):
    image_path: str
    top_k: int = Field(default=100, ge=1, le=1000)
    folder_paths: Optional[List[str]] = None


class TrashRequest(BaseModel):
    paths: List[str]


class FactoryResetRequest(BaseModel):
    confirm: str


# ---------------------------------------------------------------- startup

# decimal units to match the frontend (format.ts) so download progress and
# advertised model sizes read the same (~350 MB card vs 366.4 MB progress)
def fmt_bytes(n: float) -> str:
    if n < 1000:
        return f"{n:.0f} B"
    for unit in ("KB", "MB", "GB"):
        n /= 1000
        if n < 1000:
            return f"{n:.1f} {unit}"
    return f"{n:.1f} TB"


def boot_progress(phase: str, pct: int, message: str) -> None:
    """Emit a boot progress line. The desktop shell captures stdout, parses
    `[progress] phase|pct|message` lines and exposes the latest one to the
    boot screen via the boot_progress command, so the UI can show real
    progress while the model downloads/loads (the HTTP API only answers after
    startup completes). pct is -1 for phases without a measurable amount."""
    print(f"[progress] {phase}|{pct}|{message}", flush=True)


_data_dir_lock = None  # file handle held for the process lifetime


def _acquire_data_dir_lock(data_dir: Path):
    """Advisory whole-file lock so a second process on the same data dir exits
    with a clear message instead of corrupting the database/index."""
    try:
        import msvcrt  # Windows
        f = open(data_dir / ".lock", "a+b")
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            f.close()
            raise SystemExit("Another Sightline process is already using this data folder.")
        return f
    except ImportError:
        import fcntl  # POSIX
        f = open(data_dir / ".lock", "a+b")
        try:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            f.close()
            raise SystemExit("Another Sightline process is already using this data folder.")
        return f


def _load_clip_model(name: str, resolved: str):
    """Load a model from the local cache; a corrupt or half-downloaded dir is
    quarantined and re-downloaded once (same recovery as boot)."""
    repo = settings_mod.repo_for_id(name)
    try:
        return CLIPModel(model_name=name, device=resolved, hf_repo=repo, cache_folder=str(MODELS_DIR))
    except Exception as load_err:
        print(f"[model] Could not load {repo} from the local cache ({load_err}); re-downloading")
        repo_path = model_store.repo_dir(MODELS_DIR, repo)
        if repo_path.exists():
            try:
                os.rename(repo_path, repo_path.with_name(repo_path.name + f".corrupt-{int(time.time())}"))
            except OSError:
                pass
        model_store.ensure_downloaded(repo, MODELS_DIR)
        return CLIPModel(model_name=name, device=resolved, hf_repo=repo, cache_folder=str(MODELS_DIR))


@app.exception_handler(RequestValidationError)
async def _request_validation_handler(request: Request, exc: RequestValidationError):
    # pydantic's raw error array is dev-speak; the UI gets a human sentence
    return JSONResponse(
        status_code=422,
        content={"detail": "Some of the request values were invalid. Check them and try again."},
    )


def _load_boot_model(db, model_name: str, resolved_device: str):
    """Load the configured model, downloading it first if needed. If that
    fails (e.g. a crash mid-switch left settings pointing at a model whose
    download never finished), fall back to any other installed model and
    persist the fallback — an offline restart must still boot. Returns
    (model, model_name)."""
    def _try(name: str):
        # download the model files first (resumable, logged), so the loader
        # never has to hit the network itself mid-startup
        repo = settings_mod.repo_for_id(name)
        label = settings_mod.label_for_id(name)
        if not model_store.is_installed(MODELS_DIR, repo):
            print(f"[model] Downloading {repo} into {MODELS_DIR} ...")
            boot_progress("download", 0, f"Downloading the model ({label})")

            def _dl_progress(done: int, total) -> None:
                pct = -1 if not total else min(100, round(done * 100 / total))
                boot_progress("download", pct, f"Downloading the model: {fmt_bytes(done)} of {fmt_bytes(total) if total else '?'}")

            model_store.ensure_downloaded(repo, MODELS_DIR, progress=_dl_progress)
        boot_progress("load-model", -1, f"Loading the model into memory ({label})")
        return _load_clip_model(name, resolved_device)

    try:
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        return _try(model_name), model_name
    except Exception as e:
        fallback = next(
            (o["id"] for o in settings_mod.MODEL_OPTIONS
             if o["id"] != model_name
             and model_store.is_installed(MODELS_DIR, settings_mod.repo_for_id(o["id"]))),
            None,
        )
        if fallback is None:
            # the raw exception (may contain absolute paths) stays in the log only
            print(f"[model] No usable model could be loaded: {e}")
            raise SystemExit(
                "Couldn't get the search model ready (download or load failed). "
                "Check your internet connection and restart Sightline."
            )
        print(f"[model] Configured model {model_name} unavailable ({e}); falling back to {fallback}")
        model = _try(fallback)
        try:
            settings_mod.save(db, {"model": fallback})
        except Exception as se:
            print(f"[model] Could not persist the fallback model choice: {se}")
        return model, fallback


@app.on_event("startup")
async def startup_event():
    global db, queue, model, indexer, watcher

    boot_progress("start", 0, "Starting up")
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        global _data_dir_lock
        _data_dir_lock = _acquire_data_dir_lock(DATA_DIR)
    except OSError as e:
        raise SystemExit(
            f"Sightline can't write to its data folder ({DATA_DIR}): {e.strerror or e}"
        )
    if not EMBEDDED:
        # standalone/dev server only: the embedded backend receives the token
        # via env, so it never needs to be on disk
        try:
            # create with 0600 from the start: write_text+chmod leaves a window
            # where the bearer token is world-readable
            # tmp + rename so a kill mid-write can't leave a zero-byte token file
            tmp_token = TOKEN_FILE.with_name(TOKEN_FILE.name + ".tmp")
            fd = os.open(tmp_token, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(TOKEN)
            os.chmod(tmp_token, 0o600)
            os.replace(tmp_token, TOKEN_FILE)
        except OSError as e:
            print(f"[startup] Could not write the token file {TOKEN_FILE}: {e}")

    # remove model-seed temp dirs left by a killed first run
    if MODELS_DIR.exists():
        for stale in MODELS_DIR.glob("models--*.seeding-*"):
            shutil.rmtree(stale, ignore_errors=True)

    boot_progress("db", -1, "Opening your library")
    db = Database(DATA_DIR / "sightline.db")

    # model/device come from persisted settings; env vars override (dev/testing)
    saved = settings_mod.load_all(db)
    env_model = os.environ.get("SIGHTLINE_MODEL")
    model_name = env_model or saved.get("model", ACTIVE_MODEL)
    if env_model and env_model != saved.get("model"):
        # keep the persisted setting in sync with the boot override, so
        # /api/models and /status agree on which model is active
        try:
            settings_mod.save(db, {"model": env_model})
        except ValueError as e:
            print(f"[model] Ignoring SIGHTLINE_MODEL override: {e}")
    device_pref = os.environ.get("SIGHTLINE_DEVICE") or saved.get("device", "auto")
    # detect() can shell out to dxdiag (tens of seconds on some machines);
    # keep it off the event loop so the API answers immediately at boot
    boot_progress("hardware", -1, "Checking this machine's hardware")
    resolved_device = await asyncio.to_thread(hardware.resolve_device, device_pref)
    if not model_name:
        # setup was skipped: boot model-less (nothing is downloaded). Search and
        # index endpoints answer 409 until a model is chosen in Settings.
        model = None
        model_name = settings_mod.NO_MODEL
    elif os.environ.get("SIGHTLINE_FAKE_MODEL") == "1":
        from testing import FakeModel
        model = FakeModel(name=model_name)
    else:
        model, model_name = _load_boot_model(db, model_name, resolved_device)

    use_ocr = os.environ.get("SIGHTLINE_OCR", "1") == "1"
    boot_progress("load-index", -1, "Loading your search index")
    queue = JobQueue(db)
    indexer = ImageIndexer(model, db, index_dir=str(DATA_DIR), use_ocr=use_ocr,
                           queue=queue, device=resolved_device)
    watcher = FolderWatcher(indexer, queue=queue)

    # Job handlers: the indexer runs inside the persistent queue
    def _index_folder_job(payload, q):
        if model is None:
            # watcher-triggered rescan while no model is installed yet; the folder
            # is re-enqueued when a model is chosen, so just skip here
            print(f"[index] Skipped (no search model set): {payload['folder_path']}")
            return
        indexer.index_folder(
            payload["folder_path"], queue=q, job_id=q.snapshot().get("job_id"),
            use_ocr=payload.get("ocr"))  # None -> indexer falls back to the ocr_default setting

    def _remove_folder_job(payload, q):
        folder_path = payload["folder_path"]
        # the API already did this, but re-check at execution time: a model
        # switch or boot catch-up could have re-armed the watch or queued an
        # index job while this removal waited in line
        if watcher:
            watcher.remove_watch(folder_path)
        db.cancel_pending_jobs("index_folder", "folder_path", folder_path)
        indexer.remove_folder(folder_path, queue=q, job_id=q.snapshot().get("job_id"))
        if watcher:
            watcher.remove_watch(folder_path)

    queue.register("index_folder", _index_folder_job)
    queue.register("remove_folder", _remove_folder_job)
    queue.register("compact", lambda payload, q: indexer.compact())

    def _ensure_model_downloaded(name: str, q) -> None:
        """Download the HF repo into MODELS_DIR with byte progress on the job,
        unless tests run with the fake model. Raises DownloadCancelled on cancel."""
        if os.environ.get("SIGHTLINE_FAKE_MODEL") == "1":
            # fake "download": create the cache markers so the UI can show installed
            snap = model_store.repo_dir(MODELS_DIR, settings_mod.repo_for_id(name)) / "snapshots" / "fake"
            snap.mkdir(parents=True, exist_ok=True)
            (snap / "config.json").write_text("{}")
            (snap / "model.safetensors").write_bytes(b"fake")
            return
        repo = settings_mod.repo_for_id(name)
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        job_id = q.snapshot().get("job_id")

        def report(done: int, total) -> None:
            q.progress(job_id, phase="downloading", args={"label": settings_mod.label_for_id(name)}, total=total or 0, processed=done)

        model_store.ensure_downloaded(repo, MODELS_DIR, progress=report, cancel=lambda: q.cancel_requested)

    def _download_model(payload, q):
        """Standalone download (Settings 'Download' button), no model switch."""
        name = payload["model"]
        try:
            _ensure_model_downloaded(name, q)
        except model_store.DownloadCancelled:
            job_id = q.snapshot().get("job_id")
            db.finish_job(job_id, "cancelled", error="cancelled")
            return
        job_id = q.snapshot().get("job_id")
        q.progress(job_id, phase="Downloaded", total=1, processed=1)
        print(f"[model] Downloaded {name}")

    def _switch_model(payload, q):
        """Swap the embedding model, wipe the index and re-enqueue every folder.

        Runs inside the single job worker, so no index job can observe a
        half-swapped model. The model_name marker is written only after the
        wipe, so a failed switch doesn't make the next boot wipe the library."""
        global model
        name = payload["model"]
        resolved = hardware.resolve_device(payload.get("device", "auto"))
        # the API handler persists the new choice before enqueueing, so the
        # pre-switch values travel in the payload for rollback (reading them
        # back from settings here would return the already-overwritten value)
        prev_model = payload.get("prev_model", ACTIVE_MODEL)
        prev_device = payload.get("prev_device", "auto")
        try:
            _ensure_model_downloaded(name, q)  # downloads first if not cached, with progress
            # loading a 1.7 GB model takes a while: say so instead of leaving
            # the phase stuck on "downloading" with processed == total
            job_id = q.snapshot().get("job_id")
            q.progress(job_id, phase="loading-model", args={"label": settings_mod.label_for_id(name)})
            if os.environ.get("SIGHTLINE_FAKE_MODEL") == "1":
                from testing import FakeModel
                new_model = FakeModel(name=name)
            else:
                new_model = _load_clip_model(name, resolved)
            indexer.set_model(new_model)
            indexer.set_device(resolved)
            model = new_model
            indexer.reset_index()
            if not q.cancel_requested:  # a factory reset may have wiped settings
                db.set_setting("model_name", name)
            folders = [
                f for f in indexer.indexed_folders
                if not db.has_pending_job("remove_folder", "folder_path", f)
            ]
            for folder in folders:
                q.enqueue("index_folder", {"folder_path": folder})
            print(f"[model] Switched to {name} on {resolved}; re-indexing {len(folders)} folder(s)")
        except Exception:
            # roll the persisted choice back so a restart doesn't try to boot
            # the model that just failed — unless a cancel/factory-reset is in
            # flight, in which case the wipe owns the settings table
            if not q.cancel_requested:
                settings_mod.save(db, {"model": prev_model, "device": prev_device})
            raise

    queue.register("download_model", _download_model)
    queue.register("switch_model", _switch_model)
    # wire the dirty-set flush before the worker starts: a resumed job that
    # finishes immediately must not slip past the hook
    queue.on_finished = watcher.flush_dirty
    queue.start()

    # catch-up scan of every registered folder at boot: files added/edited/
    # deleted while the app was closed produce no watcher events, and the
    # mtime-based incremental scan makes this cheap when nothing changed
    # (the dedup makes it a no-op if a job is already pending). Folders with a
    # removal still queued from the last session are left alone so the removal
    # is not undone by a fresh index job.
    if indexer is not None:
        folders = [
            f for f in indexer.indexed_folders
            if not db.has_pending_job("remove_folder", "folder_path", f)
        ]
        if folders and not any(
            j["type"] == "index_folder" and j["status"] in ("pending", "running")
            for j in queue.db.list_jobs(200)
        ):
            print(f"[jobs] {len(folders)} folder(s) registered; enqueuing a catch-up scan")
            for folder in folders:
                queue.enqueue("index_folder", {"folder_path": folder})

    boot_progress("watcher", -1, "Watching folders for changes")
    watcher.start()
    boot_progress("ready", 100, "Ready")

    print(f"[+] Model '{model.model_name}' loaded" if model else "[+] No search model set (setup skipped)")
    print(f"[+] {db.count_files()} files in index, {len(indexer.indexed_folders)} folders watched")
    if EMBEDDED:
        print("[+] Backend listening on an OS-assigned 127.0.0.1 port (token kept in memory)")
    else:
        print(f"[+] Listening on http://{HOST}:{PORT} (token in {TOKEN_FILE})")


@app.on_event("shutdown")
async def shutdown_event():
    if queue:
        queue.stop()
    if watcher:
        watcher.stop()


# ---------------------------------------------------------------- routes

@app.get("/")
async def root():
    return {"message": "Sightline API", "status": "running"}


@app.get("/dev/token")
async def dev_token():
    if not DEV_MODE:
        raise HTTPException(status_code=404, detail="Not found")
    return {"token": TOKEN}


@app.post("/index")
async def index_folder(request: IndexRequest):
    """Enqueue an incremental index job for a folder (resumable, non-blocking)."""
    folder = Path(request.folder_path).resolve()
    if str(folder).startswith("\\") or folder.drive.startswith("\\"):
        # UNC path: indexing it would open an SMB session to a remote host (sec22 MED)
        raise HTTPException(status_code=400, detail="Network folders aren't supported")
    if not folder.exists() or not folder.is_dir():
        raise HTTPException(status_code=400, detail="Invalid folder path")
    try:
        data_resolved = DATA_DIR.resolve()
    except OSError:
        data_resolved = DATA_DIR
    if (folder == data_resolved or data_resolved.is_relative_to(folder)
            or folder.is_relative_to(data_resolved)):
        raise HTTPException(status_code=400, detail="Sightline can't index its own data folder")
    # re-adding a folder cancels a still-pending removal of it BEFORE
    # registering/queueing: the worker could otherwise claim the index job
    # while the removal is still marked pending and skip indexing it
    db.cancel_pending_jobs("remove_folder", "folder_path", str(folder))
    # register the folder right away: remove-folder 404s on the folders table,
    # and without this an add-then-instantly-remove would 404 while the index
    # job is still queued (and the folder would then get indexed anyway)
    db.add_folder(str(folder))
    if model is None:
        # no embedding model yet (setup skipped): keep the folder registered —
        # choosing a model later re-enqueues every registered folder
        return {"status": "registered", "job_id": None}
    payload = {"folder_path": str(folder)}
    if request.ocr is not None:
        payload["ocr"] = request.ocr
    job_id, created = queue.enqueue("index_folder", payload)
    if not created:
        return {"status": "already_queued", "job_id": job_id}
    if watcher and settings_mod.load_all(db).get("auto_watch", True):
        watcher.add_watch(str(folder))
    return {"status": "accepted", "job_id": job_id}


@app.post("/api/stop-indexing")
async def stop_indexing():
    queue.request_cancel()
    queue.db.cancel_pending_or_running(None)
    return {"status": "success", "message": "Cancellation requested"}


class RemoveFileRequest(BaseModel):
    path: str


@app.post("/api/remove-file")
async def remove_file_api(request: RemoveFileRequest):
    """Drop one file from the index (tombstone + row + thumbnail) without
    touching the file on disk. Used by the photo context menu."""
    path = Path(_norm_path(request.path))
    row = db.id_hash_mtime_by_path(str(path))
    if row is None:
        raise HTTPException(status_code=404, detail="File is not in the index")
    def _remove():
        with indexer.lock:
            # tombstone + row delete atomically, so a crash between them can't
            # leave a vector without metadata (or vice versa); the removed_paths
            # marker keeps re-scans from resurrecting the file while it is
            # unchanged on disk
            with db.transaction():
                db.execute("INSERT OR IGNORE INTO vector_tombstones(id) VALUES (?)", (row["id"],), commit=False)
                db.execute("DELETE FROM files WHERE id = ?", (row["id"],), commit=False)
                db.add_removed_path(str(path), row["mtime"], commit=False)
                indexer.tombstones.add(row["id"])
            indexer._cleanup_thumbs([row["hash"]])
            indexer._save_index()
    await asyncio.to_thread(_remove)
    return {"status": "ok", "removed": 1}


@app.post("/api/remove-folder")
async def remove_folder_api(request: IndexRequest):
    folder = Path(_norm_path(request.folder_path))
    folder_str = str(folder)
    if folder_str not in set(indexer.indexed_folders) \
            and not db.has_pending_job("index_folder", "folder_path", folder_str):
        raise HTTPException(status_code=404, detail="Folder is not indexed")
    # drop the watch first so a debounce flush can't enqueue a fresh index job
    # after we queue the removal; also cancel any still-pending index job for
    # this folder, or the folder would be re-indexed right after the removal
    if watcher:
        watcher.remove_watch(request.folder_path)
    db.cancel_pending_jobs("index_folder", "folder_path", folder_str)
    # also abort a RUNNING index job for this folder: letting it finish would
    # burn minutes re-indexing a folder the user just removed
    running = db.query_one(
        "SELECT id FROM jobs WHERE type = 'index_folder' AND status = 'running' "
        "AND json_valid(payload) AND json_extract(payload, '$.folder_path') = ? ORDER BY id LIMIT 1",
        (folder_str,),
    )
    if running is not None:
        queue.request_cancel(running["id"])
    job_id, _created = queue.enqueue("remove_folder", {"folder_path": folder_str})
    return {"status": "accepted", "job_id": job_id}


def _require_model() -> None:
    """409 when setup was skipped and no embedding model is installed yet."""
    if model is None:
        raise HTTPException(status_code=409, detail="Choose a search model in Settings first.")


@app.post("/search")
async def search_images(request: SearchRequest):
    _require_model()
    if not indexer.is_indexed():
        raise HTTPException(status_code=400, detail="Nothing is indexed yet. Add a folder to start.")
    if not request.query.strip():
        raise HTTPException(status_code=400, detail="Search query is empty")
    try:
        return await asyncio.to_thread(
            indexer.search, request.query, request.top_k, request.use_hybrid, request.folder_paths
        )
    except ValueError as e:
        # domain error (e.g. index was reset between the check and the call)
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        import traceback
        print(f"[!] search failed: {type(e).__name__}: {e}\n{traceback.format_exc()}")
        raise HTTPException(status_code=500, detail="Search didn't finish. Try again.")


@app.get("/image")
async def get_image(path: str):
    image_path = Path(_norm_path(path))
    # only indexed files are served: the token must not become a read-any-file
    # primitive; serve the canonical DB path so NOCASE lookups still resolve
    row = db.column_by_path("path", str(image_path))
    if row is None:
        raise HTTPException(status_code=404, detail="Not an indexed file")
    serve = _checked_source(row["v"])
    if serve is None:
        raise HTTPException(status_code=404, detail="Image not found")
    return FileResponse(serve)


@app.get("/api/thumb")
async def get_thumb(path: str):
    """Serve the pre-generated thumbnail for an indexed image."""
    row = db.column_by_path("thumb", _norm_path(path))
    if row is None or not row["v"]:
        raise HTTPException(status_code=404, detail="No thumbnail")
    thumb_path = DATA_DIR / "thumbs" / row["v"]
    try:
        healthy = thumb_path.exists() and thumb_path.stat().st_size > 0
    except OSError:
        healthy = False
    if not healthy:
        # corrupt/zero-byte thumb (external corruption): regenerate from source
        full = db.query_one("SELECT path, hash FROM files WHERE path = ? COLLATE NOCASE", (_norm_path(path),))
        if full is None:
            raise HTTPException(status_code=404, detail="Thumbnail missing")
        src = _checked_source(full["path"])
        if src is None:
            raise HTTPException(status_code=404, detail="Thumbnail missing")
        try:
            from thumbnails import ensure_thumb
            name = await asyncio.to_thread(ensure_thumb, src, DATA_DIR / "thumbs", full["hash"])
            thumb_path = DATA_DIR / "thumbs" / name
        except Exception:
            raise HTTPException(status_code=404, detail="Thumbnail missing")
    return FileResponse(thumb_path, media_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=86400, immutable"})


def _status_sync() -> dict:
    hw = hardware.detect_cached()
    saved = settings_mod.load_all(db)
    resolved = hardware.resolve_device(saved.get("device", "auto"), hw)
    return {
        "model_loaded": model is not None,
        "indexed": indexer.is_indexed() if indexer else False,
        "num_images": indexer.num_images() if indexer else 0,
        "model_name": model.model_name if model else None,
        "device": resolved,
        "device_label": hardware.device_label(resolved, hw),
        "gpu": hw.get("gpu"),
        "cpu_cores": hw.get("cpu_cores"),
        "ram_gb": hw.get("ram_gb"),
        "indexed_folders": indexer.indexed_folders if indexer else [],
        "dev_mode": DEV_MODE,
        "boot_id": BOOT_ID,
        "python_version": platform.python_version(),
    }


@app.get("/status")
async def get_status():
    # off the event loop: these read the shared write conn, which blocks while
    # a write transaction holds db.lock — polling must never freeze the API
    return await asyncio.to_thread(_status_sync)


@app.get("/api/hardware")
async def get_hardware(refresh: bool = False):
    hw = await asyncio.to_thread(hardware.detect_cached, refresh)
    saved = await asyncio.to_thread(settings_mod.load_all, db)
    return {
        **hw,
        "recommended": hardware.recommend(hw),
        "model_options": settings_mod.MODEL_OPTIONS,
        "device_options": settings_mod.DEVICE_OPTIONS,
        "current": {"model": saved["model"], "device": saved["device"]},
        "resolved_device": hardware.resolve_device(saved["device"], hw),
    }


@app.post("/api/ocr-estimate")
async def ocr_estimate(device: Optional[str] = None):
    """Measure one OCR pass on a synthetic page on this machine, so the setup
    screen can quote a real per-image cost. Null when it can't be measured."""
    if os.environ.get("SIGHTLINE_FAKE_MODEL") == "1":
        return {"ms_per_image": None, "provider": None}
    saved = await asyncio.to_thread(settings_mod.load_all, db)
    pref = device or saved.get("device", "auto")
    hw = await asyncio.to_thread(hardware.detect_cached)
    resolved = hardware.resolve_device(pref, hw)
    try:
        ms = await asyncio.to_thread(indexer.estimate_ocr_ms, resolved)
    except Exception as e:
        print(f"[!] ocr estimate failed: {e}")
        ms = None
    return {"ms_per_image": ms, "provider": resolved}


class ModelPatch(BaseModel):
    model: str
    device: Optional[str] = None


@app.post("/api/model")
async def switch_model(request: ModelPatch):
    """Persist a model/device choice and queue a switch: the index is wiped and
    every registered folder is re-indexed with the new model."""
    patch: dict = {"model": request.model}
    if request.device is not None:
        patch["device"] = request.device
    prev = settings_mod.load_all(db)
    try:
        merged = settings_mod.save(db, patch)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    job_id, _created = queue.enqueue("switch_model", {
        "model": merged["model"], "device": merged["device"],
        "prev_model": prev.get("model", ACTIVE_MODEL), "prev_device": prev.get("device", "auto"),
    })
    return {"status": "accepted", "job_id": job_id, "settings": merged}


def _active_model_job(model_id: str, include_failed: bool = True) -> Optional[dict]:
    """The pending/running download or switch job for a model, or (unless
    include_failed=False) the most recent failed one so the UI can offer Retry."""
    best_failed: Optional[dict] = None
    for j in db.list_jobs(50):
        if (j["type"] in ("download_model", "switch_model")
                and j["payload"].get("model") == model_id):
            if j["status"] in ("pending", "running"):
                return {"id": j["id"], "type": j["type"], "status": j["status"],
                        "phase": j["phase"], "total": j["total"], "processed": j["processed"],
                        "error": j.get("error")}
            if include_failed and j["status"] == "failed" and (best_failed is None or j["id"] > best_failed["id"]):
                best_failed = {"id": j["id"], "type": j["type"], "status": "failed",
                               "phase": j["phase"], "total": j["total"], "processed": j["processed"],
                               "error": j.get("error")}
    return best_failed


@app.get("/api/models")
async def list_models_api():
    """All selectable models with install state, on-disk size and any running
    download/switch job (for progress). Files live in <data_dir>/models."""
    active = settings_mod.load_all(db).get("model", ACTIVE_MODEL)
    models = await asyncio.to_thread(model_store.list_models, MODELS_DIR, settings_mod.MODEL_OPTIONS, active)
    for m in models:
        m["job"] = _active_model_job(m["id"])
    return {"models": models, "models_dir": str(MODELS_DIR), "active": active}


@app.post("/api/models/download")
async def download_model_api(request: ModelPatch):
    """Queue a background download of a model into the app's data folder."""
    try:
        repo = settings_mod.repo_for_id(request.model)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if (os.environ.get("SIGHTLINE_FAKE_MODEL") != "1"
            and model_store.is_installed(MODELS_DIR, repo)):
        return {"status": "already_installed"}
    job_id, created = queue.enqueue("download_model", {"model": request.model})
    return {"status": "accepted" if created else "already_queued", "job_id": job_id}


@app.post("/api/models/delete")
async def delete_model_api(request: ModelPatch):
    """Delete a downloaded model's files. The active model and models with a
    running download/switch are refused."""
    try:
        repo = settings_mod.repo_for_id(request.model)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    active = settings_mod.load_all(db).get("model", ACTIVE_MODEL)
    if request.model == active:
        raise HTTPException(status_code=409,
                            detail="The active model cannot be deleted; switch to another model first")
    if _active_model_job(request.model, include_failed=False) is not None:
        raise HTTPException(status_code=409,
                            detail="A download or model switch for this model is in progress")
    try:
        freed = await asyncio.to_thread(model_store.delete_model, MODELS_DIR, repo)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Model is not downloaded")
    return {"status": "ok", "freed_bytes": freed}


@app.get("/progress")
async def get_progress():
    return await asyncio.to_thread(lambda: {**queue.snapshot(), "num_images": indexer.num_images()})


@app.get("/api/jobs")
async def get_jobs():
    return await asyncio.to_thread(queue.db.list_jobs, 50)


@app.post("/api/jobs/{job_id}/pause")
async def pause_job(job_id: int):
    if not queue.db.pause_job(job_id):
        raise HTTPException(status_code=409, detail="Job is not running")
    return {"status": "paused", "job_id": job_id}


@app.post("/api/jobs/{job_id}/resume")
async def resume_job(job_id: int):
    if not queue.db.resume_job(job_id):
        raise HTTPException(status_code=409, detail="Job is not paused")
    queue._wake.set()
    queue._resume.set()
    return {"status": "resumed", "job_id": job_id}


@app.post("/api/jobs/{job_id}/cancel")
async def cancel_job(job_id: int):
    queue.request_cancel(job_id)
    return {"status": "success", "job_id": job_id}


@app.post("/api/jobs/{job_id}/retry")
async def retry_job(job_id: int):
    """Re-enqueue a failed/cancelled job with its original payload."""
    row = queue.db.query_one("SELECT type, payload, status FROM jobs WHERE id = ?", (job_id,))
    if row is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if row["status"] in ("pending", "running"):
        raise HTTPException(status_code=400, detail="Job is already queued or running")
    try:
        payload = json.loads(row["payload"])
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="That job's saved data is unreadable, so it can't be retried.")
    new_id, _created = queue.enqueue(row["type"], payload)
    return {"status": "accepted", "job_id": new_id}


def _open_in_file_manager(args: list) -> None:
    import subprocess as sp
    # explorer exits non-zero for some successful launches; a timeout guards
    # against a hung file manager freezing the caller
    sp.run(args, timeout=15, check=False)


@app.post("/api/reveal-data-dir")
async def reveal_data_dir():
    """Open the app's own data directory in the OS file manager."""
    if os.name == "nt":
        args = ["explorer.exe", str(DATA_DIR)]
    elif sys.platform == "darwin":
        args = ["open", str(DATA_DIR)]
    else:
        args = ["xdg-open", str(DATA_DIR)]
    try:
        # subprocess.run blocks; keep it off the event loop
        await asyncio.to_thread(_open_in_file_manager, args)
        return {"status": "success"}
    except Exception as e:
        print(f"[!] open data folder failed: {e}")
        raise HTTPException(status_code=500, detail="Couldn't open the data folder. You can find it in your file manager.")


@app.post("/api/show-in-folder")
async def show_in_folder(request: ShowInFolderRequest):
    # only indexed files can be revealed: the token must not become a
    # file-existence oracle for arbitrary paths
    row = db.get_file_by_path(_norm_path(request.path))
    if row is None:
        raise HTTPException(status_code=404, detail="Not an indexed file")
    path = Path(row["path"])
    if not path.exists():
        raise HTTPException(status_code=404, detail="File not found")
    try:
        # explorer exits non-zero for some successful /select launches, so
        # don't treat a non-zero exit as failure; run off the event loop
        await asyncio.to_thread(_open_in_file_manager, ["explorer.exe", "/select,", str(path.absolute())])
        return {"status": "success"}
    except Exception as e:
        print(f"[!] reveal-in-folder failed: {e}")
        raise HTTPException(status_code=500, detail="Couldn't open the file's folder.")


@app.post("/api/search-image")
async def search_by_image(file: UploadFile = File(...), top_k: int = Query(100, ge=1, le=1000),
                          folder_paths: Optional[List[str]] = None):
    _require_model()
    if not indexer.is_indexed():
        raise HTTPException(status_code=400, detail="Nothing is indexed yet. Add a folder to start.")
    # take the decode slot BEFORE buffering the body: N simultaneous uploads
    # must not each buffer up to 25 MB while waiting for the semaphore
    async with _decode_sem:
        content = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image too large (max 25 MB)")
    if not content:
        raise HTTPException(status_code=400, detail="The file was empty.")
    try:
        # decode off the event loop: a 60 MP image allocates ~180 MB and would
        # freeze every other API call for seconds
        image = await asyncio.to_thread(_decode_image, content)
    except Exception:
        raise HTTPException(status_code=400, detail="That file is not a readable image")
    try:
        return await asyncio.to_thread(indexer.search_by_image, image, top_k, folder_paths)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        import traceback
        print(f"[!] image search failed: {type(e).__name__}: {e}\n{traceback.format_exc()}")
        raise HTTPException(status_code=500, detail="Search didn't finish. Try again.")


@app.post("/api/search-similar")
async def search_similar(request: SimilarSearchRequest):
    _require_model()
    if not indexer.is_indexed():
        raise HTTPException(status_code=400, detail="Nothing is indexed yet. Add a folder to start.")
    # only indexed files: no embedding arbitrary files from disk
    row = db.get_file_by_path(_norm_path(request.image_path))
    if row is None:
        raise HTTPException(status_code=404, detail="Not an indexed file")
    if _checked_source(row["path"]) is None:
        raise HTTPException(status_code=404, detail="File is no longer on disk")
    try:
        return await asyncio.to_thread(
            indexer.search_similar, row["path"], request.top_k, request.folder_paths
        )
    except FileNotFoundError as e:
        print(f"[!] search-similar source missing: {e}")
        raise HTTPException(status_code=404, detail="File is no longer on disk")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        import traceback
        print(f"[!] search-similar failed: {type(e).__name__}: {e}\n{traceback.format_exc()}")
        raise HTTPException(status_code=500, detail="Couldn't find similar images right now")


# ------------------------------------------------------- library browsing

@app.get("/api/files")
async def list_files(folder: Optional[str] = None,
                     month: Optional[str] = None, limit: int = 200, offset: int = 0,
                     cluster: Optional[str] = None, kind: Optional[str] = None,
                     before: Optional[str] = None):
    limit = max(1, min(limit, 1000))
    offset = max(0, offset)
    if kind is not None and kind not in ("image", "doc"):
        raise HTTPException(status_code=400, detail="Pick a file type from the Type filter.")
    if month is not None and not re.match(r"^\d{4}-(0[1-9]|1[0-2])$", month):
        raise HTTPException(status_code=400, detail="Choose a month from the Month filter.")
    if folder:
        folder = _norm_path(folder)
    if cluster is not None:
        try:
            lat_s, lon_s = cluster.split(",")
            float(lat_s); float(lon_s)
        except (ValueError, AttributeError):
            raise HTTPException(status_code=400, detail="That link isn't valid.")
    before_pair = None
    if before is not None:
        # rsplit: a '|' inside the date part must not break the cursor
        parts = before.rsplit("|", 1)
        if len(parts) != 2:
            raise HTTPException(status_code=400, detail="Couldn't load that page of results. Try again.")
        try:
            before_pair = (parts[0], int(parts[1]))
        except ValueError:
            raise HTTPException(status_code=400, detail="Couldn't load that page of results. Try again.")
    return await asyncio.to_thread(indexer.browse, folder, month, limit, offset, cluster, kind, before_pair)


@app.get("/api/file")
async def get_file(path: str):
    """Full row for one file, including OCR text (list/search payloads omit it)."""
    row = db.get_file_by_path(_norm_path(path))
    if row is None:
        raise HTTPException(status_code=404, detail="File not indexed")
    d = dict(row)
    d["image_path"] = d.pop("path")
    return d


@app.get("/api/render")
async def render_page(path: str, page: int = 1, width: int = 1200):
    """Render one page of an indexed PDF to JPEG (cached under the thumbs dir)."""
    row = db.get_file_by_path(_norm_path(path))
    if row is None or row["kind"] != "pdf":
        raise HTTPException(status_code=404, detail="Not an indexed PDF")
    src = _checked_source(row["path"])
    if src is None:
        raise HTTPException(status_code=404, detail="Source file no longer exists")
    page = max(1, min(page, row["pages"] or 1))
    width = _quantize_width(width)
    cache = DATA_DIR / "thumbs" / f"{row['hash']}_p{page}_{width}.jpg"
    if not cache.exists():
        try:
            # render in a worker thread: a large page can take seconds and must
            # not freeze every other API call; the semaphore bounds how many
            # renders run at once
            async with _render_sem:
                await asyncio.to_thread(_render_pdf_page, str(src), page, width, cache)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Source file no longer exists")
        except Exception as e:
            import pypdfium2 as pdfium
            if isinstance(e, pdfium.PdfiumError):
                # the file exists but can't be decoded (corrupt/truncated PDF)
                raise HTTPException(status_code=404, detail="That page could not be rendered from this file")
            print(f"[!] render failed for {row['path']} page {page}: {e}")
            raise HTTPException(status_code=500, detail="Could not render page")
    return FileResponse(cache, media_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=3600"})


def _render_pdf_page(path: str, page: int, width: int, cache: Path) -> None:
    import pypdfium2 as pdfium
    doc = pdfium.PdfDocument(path)
    try:
        p = doc[page - 1]
        w, h = p.get_size()
        # clamp both axes so a huge page (e.g. 20000 pt tall) can't OOM
        zoom = min(width / max(w, 1), 4096 / max(h, 1), 4096 / max(w, 1))
        img = p.render(scale=zoom).to_pil().convert("RGB")
        tmp = cache.with_name(f".{cache.name}.{os.getpid()}-{time.time_ns()}.tmp")
        img.save(tmp, format="JPEG", quality=85)
        tmp.replace(cache)
    finally:
        doc.close()


@app.get("/api/timeline")
async def timeline():
    return await asyncio.to_thread(indexer.timeline)



@app.get("/api/duplicates")
async def duplicates(threshold: Optional[float] = None):
    if threshold is not None and not (0.5 <= threshold <= 0.999):
        raise HTTPException(status_code=400, detail="Pick a similarity threshold between 0.5 and 0.999.")
    return await asyncio.to_thread(indexer.find_duplicates, threshold)


# ---------------------------------------------------------------- settings

class SettingsPatch(BaseModel):
    settings: dict


def _get_settings_sync() -> dict:
    # model/device options are static config; include them so the onboarding
    # screen can render even if /api/hardware (dxdiag etc.) is slow or fails
    return {**settings_mod.load_all(db),
            "model_options": settings_mod.MODEL_OPTIONS,
            "device_options": settings_mod.DEVICE_OPTIONS}


@app.get("/api/settings")
async def get_settings():
    # off the event loop: load_all does one SELECT per key on the shared conn
    return await asyncio.to_thread(_get_settings_sync)


@app.put("/api/settings")
async def put_settings(request: SettingsPatch):
    if "model" in request.settings or "device" in request.settings:
        raise HTTPException(status_code=400,
                            detail="Switch the model from Settings, under Search quality.")
    try:
        merged = settings_mod.save(db, request.settings)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    # apply runtime side effects
    if indexer is not None and "batch_size" in request.settings:
        indexer.BATCH_SIZE = merged["batch_size"]
    if watcher is not None and "auto_watch" in request.settings:
        if merged["auto_watch"]:
            watcher.resume_all()
        else:
            watcher.pause_all()
    return merged


@app.get("/api/storage")
async def get_storage():
    def dir_size(p: Path) -> int:
        total = 0
        for f in p.rglob("*"):
            if f.is_file():
                try:
                    total += f.stat().st_size
                except OSError:
                    pass
        return total

    def collect():
        thumbs = DATA_DIR / "thumbs"
        models = DATA_DIR / "models"
        db_bytes = sum((DATA_DIR / n).stat().st_size for n in ("sightline.db", "sightline.db-wal", "sightline.db-shm") if (DATA_DIR / n).exists())
        faiss_bytes = (DATA_DIR / "faiss.index").stat().st_size if (DATA_DIR / "faiss.index").exists() else 0
        thumbs_bytes = dir_size(thumbs) if thumbs.exists() else 0
        models_bytes = dir_size(models) if models.exists() else 0
        return db_bytes, faiss_bytes, thumbs_bytes, models_bytes
    db_bytes, faiss_bytes, thumbs_bytes, models_bytes = await asyncio.to_thread(collect)
    return {
        "data_dir": str(DATA_DIR),
        "db_bytes": db_bytes,
        "vector_bytes": faiss_bytes,
        "thumbs_bytes": thumbs_bytes,
        "models_bytes": models_bytes,
        "total_bytes": db_bytes + faiss_bytes + thumbs_bytes + models_bytes,
        "num_files": db.count_files(),
        "num_folders": len(db.list_folders()),
        "num_tombstones": len(indexer.tombstones) if indexer else 0,
        "vector_count": indexer.index.ntotal if indexer else 0,
    }


@app.post("/api/reset")
async def reset_index():
    """Wipe all indexed files/vectors. Indexed folders stay registered and
    watched, so the next index job rebuilds incrementally."""
    if indexer is None:
        raise HTTPException(status_code=503, detail="Sightline is still starting. Try again in a moment.")
    # reset rewrites the whole FAISS file under the indexer lock; keep that off
    # the event loop so a running job can't freeze every API call
    removed = await asyncio.to_thread(indexer.reset_index)
    return {"status": "ok", "removed_files": removed}


def _factory_reset_sync() -> dict:
    """Wipe jobs, folders, files, vectors, thumbnails and settings. Runs under
    the indexer lock (off the event loop) so a running index job can't interleave
    writes mid-wipe; the cancel flag was set beforehand, so that job aborts at
    its next checkpoint."""
    with indexer.lock:
        # bump the epoch like reset_index() does: a running batch that passed
        # its last epoch check must not commit rows/vectors after the wipe
        indexer.epoch += 1
        with db.transaction():
            db.execute("DELETE FROM jobs", commit=False)
            db.execute("DELETE FROM files", commit=False)  # FTS triggers clean ocr_fts
            db.execute("DELETE FROM vector_tombstones", commit=False)
            db.execute("DELETE FROM removed_paths", commit=False)
            db.execute("DELETE FROM folders", commit=False)
            db.execute("DELETE FROM settings", commit=False)
            # keep the model marker consistent with the now-empty index
            db.set_setting("model_name", indexer.model.model_name, commit=False)
        indexer.tombstones.clear()
        indexer.index = indexer._new_index(indexer.model.embedding_dim)
        indexer._save_index()
        for f in indexer.thumbs_dir.glob("*.jpg"):
            try:
                f.unlink()
            except OSError:
                pass
        print("[index] Factory reset: wiped files, vectors, thumbnails, folders, jobs and settings")
        return settings_mod.load_all(db)


@app.post("/api/factory-reset")
async def factory_reset(request: FactoryResetRequest):
    """Reset everything: index, thumbnails, job history, registered folders and
    all settings (back to defaults, so the first-run setup shows again).
    Original files on disk are never touched."""
    if request.confirm != "reset everything":
        raise HTTPException(status_code=400, detail="Type the confirmation phrase to continue.")
    if indexer is None or queue is None:
        raise HTTPException(status_code=503, detail="Sightline is still starting. Try again in a moment.")
    # flag the running job and mark all pending ones cancelled BEFORE wiping, so
    # the worker stops at its next checkpoint instead of re-adding rows; the
    # flag is cleared by the worker itself when it claims the next job
    queue.request_cancel(None)
    if watcher is not None:
        watcher.pause_all()  # unschedules all watches; re-added on the next /index
    settings = await asyncio.to_thread(_factory_reset_sync)
    return {"status": "ok", "settings": settings}


@app.post("/api/compact")
async def compact_index():
    """Rebuild the vector index without tombstoned entries (frees memory/disk)."""
    job_id, _created = queue.enqueue("compact", {})
    return {"status": "accepted", "job_id": job_id}


@app.post("/api/trash")
async def trash_files(request: TrashRequest):
    """Move files to the OS recycle bin (fallback: delete)."""
    # recycling + the FAISS save can block on the indexer lock; keep both off
    # the event loop so a running index job can't freeze the whole API
    return await asyncio.to_thread(_trash_files_sync, request.paths)


def _trash_files_sync(paths: list) -> dict:
    removed, deleted, failed = [], [], []
    rows = []
    for p in paths:
        path = Path(_norm_path(p))
        # only indexed files can be trashed: the token must not become a
        # delete-any-file primitive, so the DB row is checked BEFORE recycling
        row = db.id_hash_by_path(str(path))
        if row is None:
            failed.append({"path": str(path), "error": "Not an indexed file"})
            continue
        try:
            # recycle the canonical DB path, not the client-supplied spelling;
            # refuse if a symlink/junction swap changed what that path resolves to
            canonical = Path(row["path"])
            if _reparse_swapped(canonical):
                raise RuntimeError("path changed on disk since indexing")
            outcome = _recycle_or_delete(canonical)
            rows.append(row)
            removed.append(str(path))
            if outcome == "deleted":
                deleted.append(str(path))
        except Exception as e:
            print(f"[!] trash failed for {path}: {e}")
            failed.append({"path": str(path), "error": "Couldn't move this file to the recycle bin"})
    if rows:
        with indexer.lock:
            ids = [r["id"] for r in rows]
            with db.transaction():
                indexer.remove_vector_ids(ids, commit=False)
                db.delete_file_ids(ids, commit=False)
            indexer._cleanup_thumbs([r["hash"] for r in rows])
            indexer._save_index()
    return {"trashed": removed, "deleted": deleted, "failed": failed}


def _recycle_or_delete(path: Path) -> str:
    """Move to the OS recycle bin; fall back to a permanent delete. Returns
    'recycled' or 'deleted' so the API can report what actually happened."""
    if os.name == "nt":
        try:
            import ctypes
            # SHFileOperationW with FO_DELETE moves to the recycle bin (FO_ALLOWUNDO)
            class SHFILEOPSTRUCT(ctypes.Structure):
                _fields_ = [("hwnd", ctypes.c_void_p), ("wFunc", ctypes.c_uint),
                            ("pFrom", ctypes.c_wchar_p), ("pTo", ctypes.c_wchar_p),
                            ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", ctypes.c_int),
                            ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", ctypes.c_wchar_p)]
            FO_DELETE = 0x3
            FOF_ALLOWUNDO = 0x40
            FOF_NOCONFIRMATION = 0x10
            FOF_SILENT = 0x4
            op = SHFILEOPSTRUCT()
            op.wFunc = FO_DELETE
            op.pFrom = str(path.resolve()) + "\0\0"
            op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT
            result = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
            if result == 0:
                return "recycled"
        except Exception as e:
            print(f"Recycle bin failed for {path}: {e}; deleting instead")
    path.unlink(missing_ok=True)
    return "deleted"


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=HOST, port=PORT)
