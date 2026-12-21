# Sightline

Sightline is a local desktop app that indexes your photos, screenshots, and scans, and lets you search them with plain language. Everything runs on your computer: the CLIP embeddings, the OCR, and the database. No accounts, no cloud calls, no telemetry.

## What it does

- Indexes folders of images (jpg, jpeg, png, webp, bmp, gif) in the background, and keeps watching them for changes.
- Natural-language search ("that screenshot with a blue graph") via CLIP embeddings.
- Text-in-image search: OCR extracts text from screenshots and scans, searchable in combination with semantics.
- Search by image: drop a file into the window, or use "find similar" on any result.
- Duplicate detection: exact copies (content hash) and near-duplicates (embedding similarity), with one-click cleanup to the recycle bin.
- Library, timeline (grouped by month), and location clusters from EXIF GPS data.
- Automatic tags from a zero-shot CLIP classifier.
- Indexing jobs live in a persistent queue, so an interrupted run resumes after a restart.

## Architecture

```
src-tauri/          Tauri 2 shell (Rust): spawns the backend as a sidecar,
                    single instance, tray icon, window lifecycle
frontend/           React 19 + Vite UI, bundled into the app
backend/            Python FastAPI sidecar, bound to 127.0.0.1:8000
  db.py             SQLite (WAL) + FTS5: files, folders, tags, jobs, tombstones
  jobs.py           persistent job queue with a single worker; resumes on boot
  indexer.py        incremental indexing, hybrid search, duplicates, timeline
  models.py         CLIP via ONNX (DirectML on AMD, CUDA on NVIDIA, CPU otherwise)
  tags.py           zero-shot tag vocabulary + classifier
  thumbnails.py     JPEG thumbnails generated at index time
  watcher.py        watchdog file events enqueue indexing jobs
  main.py           API + auth
```

Storage lives in the OS app-data dir (`%APPDATA%\\com.sightline.app\\index_data` in the desktop app, `backend/index_data/` in dev): a SQLite database, a FAISS HNSW vector index addressed by row id, and a thumbnail cache. Indexing writes checkpoints after every batch, so a crash loses at most one batch.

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
# 1. PyInstaller sidecar exe -> src-tauri/resources-dist/sightline-backend.exe
# 2. pnpm build (frontend) + cargo tauri build
# To embed the sidecar in the installer payload, add it to tauri.conf.json:
#   "bundle": { "targets": "nsis", "externalBin": ["resources-dist/sightline-backend"] }
# (the file must exist at build time, which is why step 1 runs first).
# Alternatively ship sightline-backend.exe next to sightline.exe: the shell
# also looks there, no bundling needed.
```

The shell prefers the bundled `sightline-backend.exe`; without it (dev), it runs
`backend/main.py` with the project venv's Python. On every launch it picks a free
127.0.0.1 port, passes a fresh bearer token via `SIGHTLINE_TOKEN`, kills any
stale sidecar from a previous run (PID file), logs sidecar output to
`sidecar.log` in the data dir, and respawns the sidecar if it dies mid-session.

## Tests

```bash
cd backend && uv run pytest tests -q
```

The tests use a deterministic fake embedding model, so they run without downloading CLIP. They cover indexing (add/modify/move/duplicate), hybrid FTS search, duplicates, the job queue (including resume after a crash and cancellation), and the HTTP API (auth, indexing flow, thumbnails, trash).

## API sketch

All endpoints except `/` require `Authorization: Bearer <token>`.

| Endpoint | Purpose |
|---|---|
| `POST /index` | enqueue an indexing job for a folder |
| `GET /progress`, `GET /api/jobs` | live progress and job history |
| `POST /search`, `/api/search-image`, `/api/search-similar` | text, image, and similar-image search |
| `GET /api/files` | browse the library (`folder`, `tag`, `month`, pagination) |
| `GET /api/timeline`, `/api/locations`, `/api/tags` | timeline buckets, GPS clusters, tag counts |
| `GET /api/duplicates` | exact + near-duplicate groups |
| `GET /api/thumb`, `/image` | thumbnails and full images |
| `POST /api/trash` | move files to the recycle bin and drop them from the index |
| `POST /api/remove-folder`, `/api/stop-indexing` | manage folders and cancel |

## Limitations

- Images only; PDF/document indexing is planned (render pages, OCR, index as documents).
- The vector index is HNSW with tombstones; removals compact automatically once 10% of vectors are dead.
- Windows-oriented for packaging and the DirectML provider, but the backend and UI are portable.
