#!/usr/bin/env bash
# Runtime smoke for the in-process backend: build the shell, boot headless with
# the fake model, and require EMBED_READY within the timeout. Catches
# Windows-only boot breakage (e.g. uvicorn's fd= path is Unix-only) that
# `cargo check` cannot see.
#
# Usage: scripts/embed_smoke.sh [timeout_seconds] [--release]
#   --release  build target/release and smoke a CLEAN staged dir in the bundled
#              layout (sightline.exe + pyembed/ + backend/, exe copied alone
#              so build.rs's DLL copies next to target/release cannot mask a
#              broken bundle resource mapping). Exercises the release boot path.
set -euo pipefail

TIMEOUT_S="${1:-90}"
MODE="${2:-}"
cd "$(dirname "$0")/../src-tauri"

if [ "$MODE" = "--release" ]; then
  cargo build --release
  [ -f target/release/sightline.exe ] || { echo "release exe missing after build" >&2; exit 1; }
  # Stage the bundled layout exactly like the installer gets it, but built
  # from the already-installed uv runtime + backend venv (no network needed):
  # <stage>/sightline.exe (copied ALONE — no DLLs from target/release, so the
  # run proves the pyembed/ layout + explicit add_dll_directory bootstrap),
  # <stage>/pyembed/python (PBS runtime + venv site-packages),
  # <stage>/backend (top-level modules only).
  CLEANUP="$(mktemp -d)"
  # stage under a path WITH SPACES: per-user installs can land under a profile
  # dir with spaces/unicode, and PYTHONHOME/add_dll_directory must survive that
  STAGE="$CLEANUP/app dir with spaces"
  mkdir -p "$STAGE/pyembed"
  PY_SRC="$(dirname "$(uv python find 3.10)")"
  cp target/release/sightline.exe "$STAGE/sightline.exe"
  # the bundle's "." resource mapping (tauri.bundle.json): the runtime DLLs the
  # exe imports statically must sit next to it — this mirrors the installer
  # layout without reusing build.rs's copies in target/release
  for dll in python310.dll python3.dll vcruntime140.dll vcruntime140_1.dll vcruntime140_threads.dll zlib1.dll; do
    [ -f "$PY_SRC/$dll" ] && cp "$PY_SRC/$dll" "$STAGE/$dll"
  done
  cp -r "$PY_SRC" "$STAGE/pyembed/python"
  mkdir -p "$STAGE/pyembed/python/Lib/site-packages"
  cp -r ../backend/.venv/Lib/site-packages/. "$STAGE/pyembed/python/Lib/site-packages/"
  mkdir -p "$STAGE/backend"
  cp ../backend/*.py "$STAGE/backend/"
  EXE="$STAGE/sightline.exe"
else
  cargo build
  [ -f target/debug/sightline.exe ] || { echo "debug exe missing after build" >&2; exit 1; }
  EXE="./target/debug/sightline.exe"
  CLEANUP=""
fi

LOG="$(mktemp)"
DATA="$(mktemp -d)"
fail() {
  echo "embed smoke FAILED ($MODE): $1" >&2
  tail -30 "$LOG" >&2
  # the interpreter-init failure payload lives in the log ring / backend.log
  if [ -f "$DATA/backend.log" ]; then echo "--- backend.log tail ---" >&2; tail -30 "$DATA/backend.log" >&2; fi
  exit 1
}
cleanup() {
  if [ -n "${PID:-}" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -rf "$LOG" "$DATA" ${CLEANUP:+"$CLEANUP"} 2>/dev/null || true
}
trap cleanup EXIT

SIGHTLINE_EMBED_TEST=1 SIGHTLINE_FAKE_MODEL=1 SIGHTLINE_OCR=0 \
  SIGHTLINE_DATA_DIR="$DATA" \
  timeout "$TIMEOUT_S" "$EXE" > "$LOG" 2>&1 &
PID=$!

for _ in $(seq 1 "$TIMEOUT_S"); do
  if grep -q EMBED_READY "$LOG" 2>/dev/null; then
    grep EMBED_READY "$LOG"
    echo "embed smoke OK ($MODE)"
    exit 0
  fi
  if grep -q EMBED_ERROR "$LOG" 2>/dev/null; then
    fail "EMBED_ERROR reported"
  fi
  if ! kill -0 "$PID" 2>/dev/null; then
    fail "process exited before EMBED_READY"
  fi
  sleep 1
done
fail "no EMBED_READY within ${TIMEOUT_S}s"
