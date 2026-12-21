# Build a release: PyInstaller sidecar first, then the Tauri bundle.
# The sidecar exe is shipped NEXT TO the app binary (the shell looks there),
# so no bundle.externalBin file is required at cargo-check time.
#
#   .
#   1. cd backend && uv run pyinstaller ../scripts/sightline-backend.spec --distpath ../src-tauri/resources-dist --workpath build-pyinstaller
#   2. pnpm --dir frontend build
#   3. cargo tauri build   (copy src-tauri/resources-dist/sightline-backend.exe
#      into the installer payload next to sightline.exe, or add it to
#      bundle.resources and reference it via bundle.externalBin)
#
# Usage:  powershell -File scripts/build-release.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

Write-Host "== 1/3 PyInstaller sidecar =="
$sidecarExe = Join-Path $root "src-tauri/resources-dist/sightline-backend.exe"
Push-Location (Join-Path $root "backend")
try {
  uv run pyinstaller (Join-Path $root "scripts/sightline-backend.spec") --distpath (Join-Path $root "src-tauri/resources-dist") --workpath (Join-Path $root "backend/build-pyinstaller") --noconfirm
} finally {
  Pop-Location
}
if (-not (Test-Path $sidecarExe)) {
  throw "PyInstaller did not produce $sidecarExe; the release would install without the backend. Aborting."
}

Write-Host "== 2/3 frontend build =="
pnpm --dir (Join-Path $root "frontend") build

Write-Host "== 3/3 tauri build =="
# tauri build bundles the frontend dist automatically. To also bundle the
# sidecar into the NSIS payload, set in src-tauri/tauri.conf.json:
#   "bundle": { "externalBin": ["resources-dist/sightline-backend"] }
# (the file must exist at cargo-check time, which is why step 1 runs first
# and now fails loudly above if it is missing).
cargo tauri build

Write-Host "Done. Installer is under src-tauri/target/release/bundle/."
