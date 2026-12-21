# Build a release with the backend EMBEDDED in the app (no sidecar process).
#
# The Tauri exe links CPython directly (PyO3), so the release bundles:
#   src-tauri/pyembed/python   python-build-standalone runtime (same CPython 3.10
#                             uv uses in dev) + the backend's pip deps installed
#                             into its Lib/site-packages; its DLLs also land
#                             next to sightline.exe so the loader finds them
#   src-tauri/backend         the backend source (main.py + modules)
# src-tauri/tauri.bundle.json maps both into the installer next to the exe.
#
# Usage:  powershell -File scripts/build-release.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$pyRoot = Join-Path $root "src-tauri/pyembed"
$pyHome = Join-Path $pyRoot "python"
$backendCopy = Join-Path $root "src-tauri/backend"

Write-Host "== 1/4 embedded Python runtime =="
# python-build-standalone (what `uv python install` manages) into pyembed/python
if (Test-Path $pyHome) { Remove-Item -Recurse -Force $pyHome }
uv python install 3.10 --install-dir (Join-Path $pyRoot "_pythons")
$pbs = Get-ChildItem (Join-Path $pyRoot "_pythons") -Directory | Select-Object -First 1
if (-not $pbs) { throw "uv python install did not produce a runtime under $pyRoot/_pythons" }
Move-Item $pbs.FullName $pyHome
Remove-Item -Recurse -Force (Join-Path $pyRoot "_pythons")

Write-Host "== 2/4 backend deps into the runtime + backend source copy =="
$reqTxt = Join-Path $env:TEMP "sightline-req.txt"
uv export --project (Join-Path $root "backend") --no-dev --no-hashes --format requirements-txt -o $reqTxt
uv pip install --python (Join-Path $pyHome "python.exe") -r $reqTxt

if (Test-Path $backendCopy) { Remove-Item -Recurse -Force $backendCopy }
robocopy (Join-Path $root "backend") $backendCopy /E /XD .venv __pycache__ .pytest_cache .pytest-tmp index_data build-pyinstaller tests /XF *.pyc *.log nul > $null
if ($LASTEXITCODE -ge 8) { throw "robocopy of backend failed with code $LASTEXITCODE" }

Write-Host "== 3/4 frontend build =="
pnpm --dir (Join-Path $root "frontend") build

Write-Host "== 4/4 tauri build =="
# tauri.bundle.json adds pyembed/ + backend/ (and the python DLLs next to the
# exe) to the installer payload
Push-Location (Join-Path $root "src-tauri")
try {
  cargo tauri build --config tauri.bundle.json
} finally {
  Pop-Location
}

Write-Host "Done. Installer is under src-tauri/target/release/bundle/."
