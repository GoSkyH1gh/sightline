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
  STAGE="$(mktemp -d)/app"
  mkdir -p "$STAGE"
  # copy the exe ALONE: no DLLs from target/release, so the run proves the
  # pyembed/ bundle layout + explicit add_dll_directory bootstrap work
  cp target/release/sightline.exe "$STAGE/sightline.exe"
  cp -r pyembed "$STAGE/pyembed"
  cp -r backend "$STAGE/backend"
  EXE="$STAGE/sightline.exe"
  CLEANUP="$STAGE"
else
  cargo build
  [ -f target/debug/sightline.exe ] || { echo "debug exe missing after build" >&2; exit 1; }
  EXE="./target/debug/sightline.exe"
  CLEANUP=""
fi

LOG="$(mktemp)"
DATA="$(mktemp -d)"
cleanup() {
  [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true
  [ -n "${PID:-}" ] && wait "$PID" 2>/dev/null || true
  rm -rf "$LOG" "$DATA" ${CLEANUP:+"$(dirname "$CLEANUP")"} 2>/dev/null || true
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
    echo "embed smoke FAILED ($MODE):" >&2
    tail -30 "$LOG" >&2
    exit 1
  fi
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "embed smoke FAILED ($MODE): process exited before EMBED_READY" >&2
    tail -30 "$LOG" >&2
    exit 1
  fi
  sleep 1
done
echo "embed smoke FAILED ($MODE): no EMBED_READY within ${TIMEOUT_S}s" >&2
tail -30 "$LOG" >&2
exit 1
