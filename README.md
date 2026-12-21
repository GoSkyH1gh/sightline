# Sightline

Sightline is a local desktop app that indexes your photos, screenshots, and scans, and lets you search them with plain language. Everything runs on your computer: the CLIP embeddings, the OCR, and the database. No accounts, no cloud calls, no telemetry.

## What it does

- Indexes folders of images (jpg, jpeg, png, webp, bmp, gif) and documents (pdf, txt, md, docx) in the background, and keeps watching them for changes.
- Natural-language search ("that screenshot with a blue graph") via CLIP embeddings.
- Text-in-image search: OCR extracts text from screenshots, scans and documents, searchable in combination with semantics.
- Search by image: drop a file into the window, or use "find similar" on any result.
- The library grid has Relevance and Date (grouped by month) views, with folder/month/type filters.
- Duplicate detection (Settings > Library): exact copies (content hash) and near-duplicates (embedding similarity), with one-click cleanup to the recycle bin.
- Indexing jobs live in a persistent queue, so an interrupted run resumes after a restart.

## Architecture

```
src-tauri/          Tauri 2 shell (Rust): embeds the Python backend in the app
                    process via PyO3 (no sidecar), single instance, tray icon
frontend/           React 19 + Vite UI, bundled into the app
backend/            Python FastAPI app, served by uvicorn in-process on
                    127.0.0.1 (per-launch free port)
  db.py             SQLite (WAL) + FTS5: files, folders, jobs, tombstones
  jobs.py           persistent job queue with a single worker; resumes on boot
  indexer.py        incremental indexing, hybrid search, duplicates, timeline
  models.py         CLIP via ONNX (DirectML on AMD, CUDA on NVIDIA, CPU otherwise)
  thumbnails.py     JPEG thumbnails generated at index time
  watcher.py        watchdog file events enqueue indexing jobs
  main.py           API + auth
```

Storage lives in the OS local app-data dir (`%LOCALAPPDATA%\\com.sightline.app\\index_data` in the desktop app, `backend/index_data/` in dev): a SQLite database, a FAISS HNSW vector index addressed by row id, and a thumbnail cache. Indexing writes checkpoints after every batch, so a crash loses at most one batch. Uninstalling the app does not remove this folder (it can grow to many GB with models and thumbnails) — delete it manually if you want everything gone.

**Security model:** the backend binds to `127.0.0.1` only and requires a per-launch bearer token (written to `index_data/.token`, mode 0600). The Tauri shell reads the token and hands it to the frontend via an IPC command; in browser dev mode (`SIGHTLINE_DEV=1`) the token is exposed at `/dev/token` for the Vite dev server. Nothing is reachable from the network.

## Running it

Prerequisites: Rust toolchain, Node + pnpm, Python 3.10 + [uv](https://github.com/astral-sh/uv).

Desktop app (dev):

```bash
pnpm install            # root: tauri CLI
pnpm --dir frontend install
cd backend && uv sync   # installs Python deps into backend/.venv
pnpm dev                # from repo root: tauri dev
```

Browser dev (no Rust needed):

```bash
start.bat               # backend on 127.0.0.1:8000 + Vite on :5173
```

Build an installer:

```bash
powershell -File scripts/build-release.ps1
# 1. python-build-standalone runtime + backend deps -> src-tauri/pyembed/python
# 2. backend source -> src-tauri/backend (both bundled next to the exe via
#    src-tauri/tauri.bundle.json)
# 3. pnpm build (frontend) + cargo tauri build --config tauri.bundle.json
```

There is no sidecar process: the shell embeds CPython (PyO3) and runs the
FastAPI app with uvicorn on a thread inside the app itself. On every launch the
OS assigns a free 127.0.0.1 port (uvicorn binds port 0; the shell learns the port
from the server's startup log line) and generates a fresh bearer token (passed to
the backend via env, handed to the frontend only once `/status` answers with
the launch's boot id), and backend stdout/stderr is captured into `backend.log`
in the data dir plus an in-memory ring the error screen reads.

## API sketch

All endpoints except `/` require `Authorization: Bearer <token>`.

| Endpoint | Purpose |
|---|---|
| `POST /index` | enqueue an indexing job for a folder |
| `GET /progress`, `GET /api/jobs` | live progress and job history |
| `POST /search`, `/api/search-image`, `/api/search-similar` | text, image, and similar-image search |
| `GET /api/files` | browse the library (`folder`, `month`, pagination) |
| `GET /api/timeline` | month buckets for the Date view and month filter |
| `GET /api/models`, `POST /api/model`, `POST /api/models/download`, `POST /api/models/delete` | list, switch, download, delete models |
| `GET /api/settings`, `PUT /api/settings`, `GET /api/hardware` | settings and hardware info |
| `GET /api/storage`, `POST /api/reset`, `POST /api/factory-reset`, `POST /api/compact` | storage stats, wipe index, full reset, index compaction |
| `GET /api/render` | render one PDF page to JPEG |
| `GET /api/file` | full row for one file (incl. OCR text) |
| `GET /api/duplicates` | exact + near-duplicate groups |
| `GET /api/thumb`, `/image` | thumbnails and full images |
| `POST /api/trash` | move files to the recycle bin and drop them from the index |
| `POST /api/remove-folder`, `/api/stop-indexing` | manage folders and cancel |

## Tests

```bash
cd backend && uv run pytest -q                 # backend (fake embedding model, no downloads)
cd frontend && pnpm ui:check                      # Playwright UI suite against a mocked backend
bash scripts/embed_smoke.sh                       # boots the real in-process backend headless, requires EMBED_READY
cd frontend && pnpm typecheck && pnpm lint && pnpm build
cd src-tauri && cargo check --no-default-features
```

The backend tests use a deterministic fake embedding model, so they run without downloading CLIP. They cover indexing (add/modify/move/duplicate), hybrid FTS search, duplicates, corrupt/hostile data handling, the job queue (including resume after a crash and cancellation), and the HTTP API (auth, indexing flow, thumbnails, trash, model management). The UI suite uses generated fixtures only (`scripts/gen_fixtures.py`) — never personal photos.

## Limitations

- The vector index is HNSW with tombstones; removals compact automatically once 10% of vectors are dead.
- Windows-oriented for packaging and the DirectML provider, but the backend and UI are portable.
