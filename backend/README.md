# Sightline backend

Python backend for the Sightline desktop app (run in-process by the Tauri shell via PyO3;
also runnable standalone). See the [root README](../README.md) for architecture,
env vars, and usage.

Quick reference:

```bash
uv sync                          # install deps into backend/.venv
SIGHTLINE_DEV=1 uv run python main.py   # standalone server on 127.0.0.1:8000;
                                        # SIGHTLINE_DEV=1 exposes /dev/token for Vite
uv run pytest tests -q           # tests (set SIGHTLINE_FAKE_MODEL=1 via conftest;
                                 # fixtures also pin SIGHTLINE_OCR=0 and a tmp data dir)
```
