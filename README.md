# Sightline

Sightline is a local image search tool. You point it at folders of images, it builds an index on your machine, and you can then search that index with natural language, find text inside images, or find visually similar images. There are no accounts, API keys, or cloud calls; images and queries stay on your computer.

This is a personal project written for one Windows machine with an AMD GPU. The backend also runs on CPU, and the Python code itself is portable.

## What it does

- Indexes folders of images (jpg, jpeg, png, webp, bmp, gif) into a FAISS vector index stored in `backend/index_data/`.
- Text search: you type a phrase such as "sunset over the sea" and Sightline compares it against CLIP embeddings of your images.
- Text-in-image search: OCR (RapidOCR) extracts the text from each image, so screenshots, scans, and photos of documents become searchable by their contents. A hybrid mode combines OCR matches with semantic scores.
- Image search: drop an image anywhere in the window, or use the similar-images action on a result, to find visually close matches.
- Watches indexed folders and re-indexes when files are added, changed, moved, or deleted.

## How indexing works

- Incremental updates: every file is hashed with BLAKE2b and checked against its modification time, so re-indexing only embeds new or changed images. A moved or duplicated file keeps its existing embedding via the content hash.
- Embeddings: CLIP (`clip-ViT-L-14`) exported to ONNX and run through ONNX Runtime, using the DirectML provider on AMD GPUs and CPU otherwise. If the model name changes, the index is rebuilt from scratch so embeddings from different models are never mixed.
- Storage: a flat FAISS index (`IndexFlatIP`, cosine similarity) plus a `metadata.json` holding paths, OCR text, hashes, and EXIF data (dimensions, date taken, camera model). Both files live in `backend/index_data/` and are gitignored.
- Hybrid ranking: OCR matches are tiered (whole word, word prefix, substring, fuzzy) and fused with the semantic score. Strong text matches count for 70% of the final score, moderate ones for 40%, and anything weaker falls back to the semantic score alone.

## Getting started (Windows)

Prerequisites: Python 3.10, [uv](https://github.com/astral-sh/uv), and [pnpm](https://pnpm.io/).

Run `start.bat`. It opens two windows: the FastAPI backend on port 8000 and the Vite dev server on port 5173. Then open http://localhost:5173.

To start the pieces manually:

```batch
cd backend && uv sync && uv run fastapi dev
cd frontend && pnpm install && pnpm dev
```

## Usage

1. Enter a folder path in the UI and start indexing. Progress (scanning, hashing, OCR, embedding, saving) is shown live and can be aborted.
2. Search with a text query. The "Text Search" toggle switches between hybrid OCR+semantic search and semantic-only search.
3. Drag and drop an image onto the window to search by image, or use the similar-images action on any result.
4. Results can be filtered to specific indexed folders, and each result has an action to open its location in Windows Explorer.

## Project structure

- `backend/`: FastAPI app (`main.py`), the indexer (`indexer.py`), the model wrapper (`models.py`), EXIF extraction (`metadata_service.py`), and the folder watcher (`watcher.py`). Python dependencies are managed with uv.
- `frontend/`: React + Vite single-page UI.
- `backend/index_data/`: the local index and metadata, not tracked by git.

## Limitations

- Windows-oriented: `start.bat`, the DirectML execution provider, and the Explorer integration assume Windows.
- The FAISS index is flat (exact search), so very large libraries use more memory and search slower than an approximate index would.
- `backend/pyproject.toml` pins Python to `>=3.10,<3.11`, so Python 3.10 specifically is required.
- Run via `python main.py` the backend binds to `0.0.0.0:8000`. Keep that port off the network; the app is meant for local use only.
