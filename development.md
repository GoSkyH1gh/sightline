# Sightline development guide

This guide covers the project architecture, development setup, Windows installer builds, tests, environment variables, and backend API.

## Architecture

Sightline is a Tauri desktop application with a React frontend and an embedded Python backend.

```text
src-tauri/          Tauri 2 shell (Rust)
                    Embeds CPython through PyO3, manages the
                    application window, tray icon, and single instance.

frontend/           React 19 + Vite + TypeScript

backend/            Python FastAPI application
                    Served by uvicorn inside the desktop process.
                    Binds to 127.0.0.1 using a per-launch free port.

  db.py             SQLite (WAL) + FTS5
  jobs.py           Persistent single-worker indexing queue
  indexer.py        Incremental indexing, hybrid search, duplicates, timeline
  models.py         CLIP embeddings through transformers and PyTorch
  thumbnails.py     JPEG thumbnail generation
  watcher.py        Filesystem monitoring through watchdog
  main.py           FastAPI endpoints and authentication
```

### Embedded Python runtime

There is no separate backend process in the desktop application. The Rust shell embeds CPython through PyO3 and starts FastAPI with uvicorn on a thread inside the application.

Users do not need to install Python.

On each launch, the backend binds a socket on `127.0.0.1` port 0 so the operating system assigns a free port. The shell learns the port from the embedded bootstrap's port report (falling back to uvicorn's startup log) and generates a new bearer token. The frontend receives the token after `/status` reports the boot ID for that launch.

Backend stdout and stderr are written to `backend.log` in the data directory and retained in an in-memory buffer used by the error screen.

The standalone development server works differently: it writes its token to `index_data/.token` with file permissions set to `0600`. When `SIGHTLINE_DEV=1`, it also exposes `/dev/token` for the Vite development frontend.

### Storage and indexing

The application stores its data in the following locations:

| Environment | Data directory |
|---|---|
| Desktop application | `%LOCALAPPDATA%\com.sightline.app\index_data` |
| Backend development | `backend/index_data/` |

The data directory contains:

- A SQLite database using WAL mode and FTS5 for full-text search.
- A FAISS HNSW vector index, addressed by database row ID.
- A cache of generated JPEG thumbnails.
- Downloaded search models and application logs.

Indexing jobs are stored in a persistent queue with a single worker. Checkpoints are written after every batch, so a crash requires processing at most one batch again.

Removed vectors are marked with tombstones rather than immediately removed from the FAISS index. The index is compacted automatically when dead vectors exceed the larger of 1,000 entries or 20% of the index.

## Development setup

### Prerequisites

- Rust toolchain
- Node.js and pnpm
- Python 3.10
- [uv](https://github.com/astral-sh/uv)

### Desktop application

From the repository root:

```bash
pnpm install
pnpm --dir frontend install
(cd backend && uv sync)
pnpm dev
```

This installs the Tauri CLI, frontend dependencies, and Python backend dependencies before starting the desktop application in development mode.

### Browser-only development

You can run the backend and frontend without starting the Tauri shell. Rust is not needed for this mode.

```bash
start.bat
```

This starts the backend on `127.0.0.1:8000` and the Vite development server on port `5173`.

## Building the Windows installer

Use the release script from the repository root:

```powershell
powershell -File scripts/build-release.ps1
```

The script performs four steps:

1. Stages an embedded Python runtime using `python-build-standalone` in `src-tauri/pyembed/python`.
2. Installs the backend dependencies into that runtime, prunes unused runtime files, copies the runtime DLLs to `src-tauri/pyembed/root`, and copies the backend source to `src-tauri/backend`.
3. Builds the frontend.
4. Runs `pnpm exec tauri build --config src-tauri/tauri.bundle.json`.

Do not replace this with a bare `cargo tauri build` or `pnpm build`. The executable imports `python310.dll` directly at startup, and the bundler only includes files declared in `tauri.bundle.json`. Without the staged runtime, the application fails at startup with `python310.dll was not found`.

`tauri.conf.json` runs `scripts/check-release-staging.mjs` as part of `beforeBuildCommand`, so a bare Tauri build fails fast until the embedded Python runtime and backend have been staged.

### Installer size and compression

The staging process runs `scripts/prune_pyembed.py` to remove unused runtime components. This reduces the installer from approximately 219 MB to around 160 MB and the installed size from approximately 1.16 GB to 0.8 GB, before model downloads.

NSIS compression is single-threaded. When build time matters more than installer size, change `bundle.windows.nsis.compression` to `zlib` in `src-tauri/tauri.bundle.json`. This makes packaging faster but produces a larger installer.

### Releases

The GitHub Actions workflow at `.github/workflows/release.yml` builds the installer on `windows-latest`.

There are two ways to trigger a build:

- Push a tag matching `v*` to build and publish a GitHub Release containing the installer and its SHA-256 checksum.
- Use the workflow's **Run workflow** action to build an installer artifact without publishing a release.

The workflow uses the automatic `GITHUB_TOKEN` and does not require additional secrets.

## Tests

Run the following checks from the repository root:

```bash
# Backend tests (fake embedding model; no model downloads)
(cd backend && uv run pytest tests -q)

# Playwright UI checks (mocked backend)
(cd frontend && pnpm ui:check)

# Embedded Python/FastAPI smoke test
bash scripts/embed_smoke.sh

# Frontend checks
(cd frontend && pnpm typecheck && pnpm lint && pnpm build)

# Rust checks
(cd src-tauri && cargo check --no-default-features)
```

### Test coverage

The backend tests use a deterministic fake embedding model, so they run without downloading CLIP. They cover:

- File indexing, including additions, modifications, moves, and duplicates.
- Hybrid full-text and semantic search.
- Duplicate detection and cleanup.
- Corrupt and hostile data handling.
- Job queue behavior, including crash recovery and cancellation.
- API authentication, indexing, thumbnails, and model management.

The Playwright UI suite uses generated fixtures from `scripts/gen_fixtures.py` and a mocked backend. It does not use personal photos.

The embedded-runtime smoke test boots the Python and FastAPI runtime inside the application without downloading a search model.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `SIGHTLINE_HOST` | `127.0.0.1` | Backend bind address. |
| `SIGHTLINE_PORT` | `8000` standalone; `0` embedded | Backend port. `0` lets the operating system assign a free port. |
| `SIGHTLINE_DEV` | `off` | Enables development routes such as `/dev/token` and `/docs`, and Vite development CORS origins. |
| `SIGHTLINE_EMBED` | `off` | Set by the Tauri shell for embedded mode. Keeps the token in memory instead of writing a token file. |
| `SIGHTLINE_EMBED_TEST` | `off` | Enables the headless embedded-runtime smoke-test mode. |
| `SIGHTLINE_DATA_DIR` | OS app-data directory in the app; `backend/index_data` in development | Location for the database, index, thumbnails, models, and logs. |
| `SIGHTLINE_TOKEN` | Random per launch | Bearer token supplied by the Rust shell in embedded mode. |
| `SIGHTLINE_BOOT_ID` | Random per launch | Identifies the current application boot for the readiness handshake. |
| `SIGHTLINE_MODEL` | — | Overrides the active CLIP model. |
| `SIGHTLINE_DEVICE` | — | Overrides the execution device. |
| `SIGHTLINE_ALLOWED_ORIGINS` | — | Additional CORS origins, separated by commas. |
| `SIGHTLINE_FAKE_MODEL` | `off` | Uses a deterministic fake embedding model for tests. |
| `SIGHTLINE_OCR` | `on` | Set to `0` to disable OCR. |
| `SIGHTLINE_NO_HW_CACHE` | `off` | Set to `1` to disable the hardware-detection disk cache. |

## Backend API

The backend API is served locally on `127.0.0.1`. The desktop application uses a per-launch bearer token for API authentication.

In standalone development mode, the token is written to `index_data/.token`. With `SIGHTLINE_DEV=1`, the token can also be retrieved through `/dev/token`.

### Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | Minimal status response; requires the bearer token. |
| `GET /status` | Application boot ID and readiness status. |
| `GET /dev/token` | Returns the bearer token in development mode. |
| `POST /index` | Enqueues an indexing job for a folder. |
| `GET /progress` | Current indexing progress. |
| `GET /api/jobs` | Job history. |
| `POST /api/jobs/{id}/pause` | Pause a job. |
| `POST /api/jobs/{id}/resume` | Resume a job. |
| `POST /api/jobs/{id}/cancel` | Cancel a job. |
| `POST /api/jobs/{id}/retry` | Retry a job. |
| `POST /search` | Text search. |
| `POST /api/search-image` | Search using an image. |
| `POST /api/search-similar` | Find images similar to an existing result. |
| `GET /api/files` | Browse indexed files, with folder, month, and pagination filters. |
| `GET /api/timeline` | Month buckets for the Date view and month filter. |
| `GET /api/models` | List available models. |
| `POST /api/model` | Switch the active model. |
| `POST /api/models/download` | Download a model. |
| `POST /api/models/delete` | Delete a downloaded model. |
| `GET /api/settings` | Read application settings. |
| `PUT /api/settings` | Update application settings. |
| `GET /api/hardware` | Retrieve detected hardware information. |
| `POST /api/ocr-estimate` | Measure OCR time per image on this machine for the setup screen. |
| `GET /api/storage` | Retrieve storage statistics. |
| `POST /api/reset` | Wipe the index. |
| `POST /api/factory-reset` | Reset application data. |
| `POST /api/compact` | Compact the index. |
| `GET /api/render` | Render a PDF page to JPEG. |
| `GET /api/file` | Retrieve a file record, including extracted OCR text. |
| `GET /api/duplicates` | Retrieve exact and near-duplicate groups. |
| `GET /api/thumb` | Retrieve a thumbnail. |
| `GET /image` | Retrieve a full image. |
| `POST /api/trash` | Move a file to the Recycle Bin and remove it from the index. |
| `POST /api/remove-file` | Remove a file from the index without moving it to the Recycle Bin. |
| `POST /api/remove-folder` | Remove a folder from the library. |
| `POST /api/stop-indexing` | Stop indexing. |
| `POST /api/show-in-folder` | Open a file location in Explorer. |
| `POST /api/reveal-data-dir` | Open the application data directory in Explorer. |

The development server also exposes FastAPI's `/docs` route when development mode is enabled.