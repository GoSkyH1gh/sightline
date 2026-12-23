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
  models.py         CLIP via transformers CLIPModel (PyTorch CPU; the shipped
                    onnxruntime-directml wheel is used for OCR)
  thumbnails.py     JPEG thumbnails generated at index time
  watcher.py        watchdog file events enqueue indexing jobs
  main.py           API + auth
```

Storage lives in the OS local app-data dir (`%LOCALAPPDATA%\\com.sightline.app\\index_data` in the desktop app, `backend/index_data/` in dev): a SQLite database, a FAISS HNSW vector index addressed by row id, and a thumbnail cache. Indexing writes checkpoints after every batch, so a crash loses at most one batch. Uninstalling the app does not remove this folder (it can grow to many GB with models and thumbnails) — delete it manually if you want everything gone.

**Security model:** the backend binds to `127.0.0.1` only and requires a per-launch bearer token. In the desktop app the token is generated in the Rust shell, kept in memory, and passed to the embedded backend via env — it is never written to disk. Only the standalone dev server writes it to `index_data/.token` (mode 0600) and, with `SIGHTLINE_DEV=1`, exposes it at `/dev/token` for the Vite dev server. Nothing is reachable from the network.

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
# 1/4  embedded Python runtime (python-build-standalone) -> src-tauri/pyembed/python
# 2/4  backend deps into the runtime + backend source -> src-tauri/backend
# 3/4  pnpm build (frontend)
# 4/4  cargo tauri build --config tauri.bundle.json
# (pyembed/python, backend/ and the runtime DLLs are bundled next to the exe
#  via src-tauri/tauri.bundle.json)
```

Note: a bare `cargo tauri build` / `pnpm build` is not enough — the exe statically
links `python310.dll`, and the bundler only ships what `tauri.bundle.json` declares,
so an installer built without the staged runtime dies before `main()` with
"python310.dll was not found". `tauri.conf.json` therefore runs
`scripts/check-release-staging.mjs` first and fails the build until
`scripts/build-release.ps1` has staged `src-tauri/pyembed` + `src-tauri/backend`.

The release script is CI-friendly: every step is scripted and non-interactive
(`uv python install`, `uv pip install`, `pnpm build`, the pnpm-pinned Tauri CLI),
and `.github/workflows/release.yml` builds the installer on `windows-latest`.
Push a tag matching `v*` to publish a GitHub Release with the installer and its
SHA-256 checksum; use the workflow's manual **Run workflow** action to build
the installer artifact without cutting a release. The workflow requires no
secrets beyond the automatic `GITHUB_TOKEN`.

The installer is currently Windows-only (x64). The backend and UI are largely
portable, but the shipped runtime, DirectML OCR provider, shell embedding paths
and release script are Windows-specific; Linux and macOS would need a separate
porting pass.

The script prunes the staged runtime (`scripts/prune_pyembed.py`) before bundling,
which cuts the installer from ~219 MB to ~158 MB and the installed size from
~1.16 GB to ~0.8 GB. The backend loads CLIP directly with transformers (PyTorch
CPU), keeps onnxruntime-directml for OCR only, and excludes unused transitive
wheels (sentence-transformers, scipy, scikit-learn, optimum/onnx). makensis
compression is single-threaded (there is no parallel option); if build time
matters more than installer size, set
`bundle.windows.nsis.compression` to `zlib` in `src-tauri/tauri.bundle.json` -
faster to pack, but a larger installer.

There is no sidecar process: the shell embeds CPython (PyO3) and runs the
FastAPI app with uvicorn on a thread inside the app itself. On every launch the
OS assigns a free 127.0.0.1 port (uvicorn binds port 0; the shell learns the port
from the server's startup log line) and generates a fresh bearer token (passed to
the backend via env, handed to the frontend only once `/status` answers with
the launch's boot id), and backend stdout/stderr is captured into `backend.log`
in the data dir plus an in-memory ring the error screen reads.

## Environment variables

| Variable | Default | Used for |
|---|---|---|
| `SIGHTLINE_HOST` / `SIGHTLINE_PORT` | `127.0.0.1` / `8000` (standalone) or `0` = free port (embedded) | bind address |
| `SIGHTLINE_DEV` | off | dev server: `/dev/token`, `/docs`, vite CORS origins |
| `SIGHTLINE_EMBED` | off | set by the Tauri shell; token stays in memory (no `.token` file) |
| `SIGHTLINE_EMBED_TEST` | off | headless embed smoke test (`scripts/embed_smoke.sh`) |
| `SIGHTLINE_DATA_DIR` | OS app-data dir (app) / `backend/index_data` (dev) | database, index, thumbs, models, logs |
| `SIGHTLINE_TOKEN` | random per launch | bearer token (set by the shell in embedded mode) |
| `SIGHTLINE_BOOT_ID` | random per launch | readiness handshake with the shell |
| `SIGHTLINE_MODEL` / `SIGHTLINE_DEVICE` | — | override the active model / execution device |
| `SIGHTLINE_ALLOWED_ORIGINS` | — | extra CORS origins (comma-separated) |
| `SIGHTLINE_FAKE_MODEL` | off | tests: deterministic fake embedding model |
| `SIGHTLINE_OCR` | on | `0` disables OCR (tests) |
| `SIGHTLINE_NO_HW_CACHE` | off | `1` disables the hardware-detection disk cache |

## API sketch

All endpoints except `/` require `Authorization: Bearer <token>`.

| Endpoint | Purpose |
|---|---|
| `GET /status` | boot id + readiness (the shell waits for this) |
| `GET /dev/token` | the bearer token (dev mode only) |
| `POST /index` | enqueue an indexing job for a folder |
| `GET /progress`, `GET /api/jobs` | live progress and job history |
| `POST /api/jobs/{id}/pause`, `/resume`, `/cancel`, `/retry` | job control |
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
| `POST /api/remove-file` | drop one file from the index (context menu) |
| `POST /api/remove-folder`, `/api/stop-indexing` | manage folders and cancel |
| `POST /api/show-in-folder`, `/api/reveal-data-dir` | open locations in Explorer |

## Tests

```bash
cd backend && uv run pytest tests -q         # backend (fake embedding model, no downloads)
cd frontend && pnpm ui:check                      # Playwright UI suite against a mocked backend
bash scripts/embed_smoke.sh                       # boots the real embedded Python/uvicorn in-process headless
                                                  # (fake embedding model, no downloads), requires EMBED_READY
cd frontend && pnpm typecheck && pnpm lint && pnpm build
cd src-tauri && cargo check --no-default-features
```

The backend tests use a deterministic fake embedding model, so they run without downloading CLIP. They cover indexing (add/modify/move/duplicate), hybrid FTS search, duplicates, corrupt/hostile data handling, the job queue (including resume after a crash and cancellation), and the HTTP API (auth, indexing flow, thumbnails, trash, model management). The UI suite uses generated fixtures only (`scripts/gen_fixtures.py`) — never personal photos.

## Limitations

- The vector index is HNSW with tombstones; removals compact automatically once dead vectors exceed 20% of the index (or 1000).
- Windows-oriented for packaging and the DirectML provider, but the backend and UI are portable.
