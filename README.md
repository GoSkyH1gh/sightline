# Sightline

**Search your photos by describing what you remember.**

Sightline is a Windows desktop app that indexes photos, screenshots, scans, and documents. Type a description of what you're looking for, search for words that appear inside an image, or drop in a picture to find similar files. Sightline builds a local index and runs searches on your computer.

![Sightline preview](assets/sightline-hero-final.gif)

## Download

**Windows x64:** Download the [latest installer](https://github.com/GoSkyH1gh/sightline/releases/latest).

The installer is unsigned, so Windows SmartScreen may show a warning when you run it. To continue, click **More info**, then **Run anyway**.

On first launch, select a search model, configure OCR, and choose the folders to index. Sightline recommends a model based on your hardware. Indexing then runs in the background.

## Searching your library

- **Describe an image:** Search with phrases such as "red bicycle against a brick wall" or "screenshot with a blue graph". Sightline ranks results by visual similarity.
- **Find text in images:** OCR reads text from screenshots, scans, and photos. You can search for that text alongside visual matches.
- **Search with an image:** Drop a picture into the search window or select **Find similar** on a result.
- **Include documents:** PDF, DOCX, TXT, and Markdown files are indexed alongside images.
- **Find duplicates:** Sightline groups exact copies and visually similar images. You can review the results and move unwanted copies to the Recycle Bin.
- **Browse by date or relevance:** The library has separate views for search relevance and files grouped by month. Folder, month, and file-type filters are available.
- **Track indexing:** A persistent job queue handles indexing in the background. Interrupted jobs resume after a restart, and a folder watcher picks up changes to your files.

## Data and network use

Sightline stores its index, extracted text, and thumbnails locally. Your photos and documents stay in their original folders.

Search and indexing run on your computer. The app does not require an account or send your files to a cloud search service. It also collects no telemetry.

The app connects to download search models. Those downloads come from Hugging Face. Once a model is available locally, visual search runs on your computer, using a supported GPU through DirectML when available and the CPU otherwise.

## How search works

Sightline uses two search methods together. CLIP compares image embeddings with the embedding of your text query, while full-text search looks for words extracted from images and documents.

- **CLIP** converts images and text descriptions into embeddings for semantic search.
- **RapidOCR** extracts text from screenshots, scans, and photos.
- **SQLite FTS5** indexes extracted text and document content for full-text search.
- **FAISS HNSW** searches the image embedding index using approximate nearest-neighbour search.

The results can match either the visual content of a file or text found inside it.

### Architecture

```text
Tauri 2 shell (Rust)
├── React 19 + TypeScript UI
└── Embedded CPython (PyO3)
    └── FastAPI + uvicorn on 127.0.0.1
        ├── CLIP embeddings ── FAISS HNSW index
        ├── RapidOCR ───────── SQLite FTS5
        └── Persistent job queue + folder watcher
```

The Tauri shell embeds CPython through PyO3 and starts FastAPI inside the application. Users do not need a separate Python installation or backend process.

The indexing queue is stored persistently and resumes after a restart. Sightline saves a checkpoint after each batch, so a crash can leave at most one batch to process again.

FastAPI listens on `127.0.0.1` using a port assigned at launch. The Rust shell generates a new bearer token for each launch and keeps it in memory. The token is passed to the embedded backend, which uses it to authenticate API requests.

SQLite runs in WAL mode and stores application data and full-text search records. FAISS holds the vector index, and generated thumbnails are cached locally.

CLIP uses PyTorch on the CPU, or on a supported GPU through DirectML when one is available. OCR uses the same device setting, so it also runs on the GPU when DirectML is available and on the CPU otherwise.

## Platform and hardware

- **Operating system:** Windows x64. There are currently no macOS or Linux installers.
- **Visual search and OCR:** Use DirectML acceleration when a supported GPU is available, and fall back to the CPU otherwise. A GPU is not required.
- **Model selection:** Switching CLIP models requires indexing your library again.
- **OCR languages:** The bundled models primarily cover English and Chinese. Other scripts have not been tested.
- **Disk space:** The installer is approximately 160 MB. The installed application takes around 0.8 GB, before downloading search models.
- **Updates:** Sightline has no automatic updater. New versions are available from the GitHub Releases page.

## Run from source

You need the Rust toolchain, Node.js, pnpm, Python 3.10, and [uv](https://github.com/astral-sh/uv).

From the repository root:

```bash
pnpm install
pnpm --dir frontend install
(cd backend && uv sync)
pnpm dev
```

## Tests

The project has backend tests, Playwright UI checks, and a smoke test for the embedded Python runtime.

```bash
# Backend tests
cd backend && uv run pytest tests -q

# Playwright UI checks
cd frontend && pnpm ui:check

# Embedded Python/FastAPI smoke test
bash scripts/embed_smoke.sh

# Frontend checks
cd frontend && pnpm typecheck && pnpm lint && pnpm build

# Rust checks
cd src-tauri && cargo check --no-default-features
```

Backend tests use a deterministic fake embedding model, so they run without downloading CLIP. They cover indexing, hybrid search, duplicate detection, recovery after crashes, corrupt data, and API authentication.

The Playwright suite uses generated fixtures and a mocked backend. It checks the interface at different window sizes, along with keyboard navigation, accessibility, dialogs, and the image viewer.

The embedded-runtime test starts the actual Python and FastAPI runtime inside the application without downloading a model.

For installer packaging, environment variables, and the HTTP API, see the [development reference](development.md).