#!/usr/bin/env bash
# Runtime smoke for the in-process backend: build the shell, boot headless with
# the fake model, and require EMBED_READY within the timeout. Catches Windows-only
# boot breakage (e.g. the uvicorn fd= path, which is Unix-only) that
# `cargo check` cannot see. Usage: scripts/embed_smoke.sh [timeout_seconds]
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
cargo build --no-default-features
DATA="$(mktemp -d)"
trap 'rm -rf "$DATA" 2>/dev/null || true' EXIT
SIGHTLINE_EMBED_TEST=1 SIGHTLINE_FAKE_MODEL=1 SIGHTLINE_OCR=0 \
  SIGHTLINE_DATA_DIR="$DATA" \
  timeout "${1:-90}" ./target/debug/sightline.exe > /tmp/sightline-embed-smoke.log 2>&1 &
PID=$!
for _ in $(seq 1 "${1:-90}"); do
  if grep -q EMBED_READY /tmp/sightline-embed-smoke.log 2>/dev/null; then
    grep EMBED_READY /tmp/sightline-embed-smoke.log
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    echo "embed smoke OK"
    exit 0
  fi
  if grep -q EMBED_ERROR /tmp/sightline-embed-smoke.log 2>/dev/null; then
    echo "embed smoke FAILED:" >&2
    tail -30 /tmp/sightline-embed-smoke.log >&2
    kill "$PID" 2>/dev/null || true
    exit 1
  fi
  sleep 1
done
echo "embed smoke FAILED: no EMBED_READY within ${1:-90}s" >&2
tail -30 /tmp/sightline-embed-smoke.log >&2
kill "$PID" 2>/dev/null || true
exit 1
