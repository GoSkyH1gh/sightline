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
# $ErrorActionPreference alone does NOT stop on native-command (uv/pnpm/cargo)
# nonzero exits; PS >= 7.3 can with this flag, and we also check $LASTEXITCODE
# explicitly via Assert-NativeExit below.
if ($PSVersionTable.PSVersion -ge [version]"7.3") { $PSNativeCommandUseErrorActionPreference = $true }
function Assert-NativeExit([scriptblock]$s) {
  & $s
  if ($LASTEXITCODE -ne 0) { throw "native command failed (exit $LASTEXITCODE): $s" }
}
$root = Split-Path -Parent $PSScriptRoot
$pyRoot = Join-Path $root "src-tauri/pyembed"
$pyHome = Join-Path $pyRoot "python"
$backendCopy = Join-Path $root "src-tauri/backend"

Write-Host "== 1/4 embedded Python runtime =="
# python-build-standalone (what `uv python install` manages) into pyembed/python
if (Test-Path $pyHome) { Remove-Item -Recurse -Force $pyHome }
# remove a stale _pythons too, or a failed earlier install can be picked up
if (Test-Path (Join-Path $pyRoot "_pythons")) { Remove-Item -Recurse -Force (Join-Path $pyRoot "_pythons") }
Assert-NativeExit { uv python install 3.10 --install-dir (Join-Path $pyRoot "_pythons") }
# uv also drops dot-dirs (.temp etc.) into _pythons, and those sort before the
# runtime dir; pick the entry that actually contains python.exe instead of the first
$pbs = Get-ChildItem (Join-Path $pyRoot "_pythons") -Directory -Force |
  Where-Object { -not $_.Name.StartsWith(".") -and (Test-Path (Join-Path $_.FullName "python.exe")) } |
  Select-Object -First 1
if (-not $pbs) { throw "uv python install did not produce a runtime under $pyRoot/_pythons" }
Move-Item $pbs.FullName $pyHome
Remove-Item -Recurse -Force (Join-Path $pyRoot "_pythons")

Write-Host "== 2/4 backend deps into the runtime + backend source copy =="
$reqTxt = Join-Path $env:TEMP "sightline-req.txt"
Assert-NativeExit { uv export --project (Join-Path $root "backend") --no-dev --no-hashes --format requirements-txt -o $reqTxt }
# --break-system-packages: uv marks its own python-build-standalone runtimes as
# externally managed; we deliberately install into the runtime's site-packages
# (that site-packages IS the bundled payload), so the guard must be bypassed.
# --no-deps: the export is already the complete closure; without it uv re-resolves
# rapidocr's metadata and installs plain onnxruntime + non-headless opencv-python
# over the excluded wheels (clobbering onnxruntime-directml's provider files).
Assert-NativeExit { uv pip install --python (Join-Path $pyHome "python.exe") --break-system-packages --no-deps -r $reqTxt }
# strip everything the embedded app never loads at runtime (bytecode caches,
# C import libs, headers, test dirs, tkinter/tcl, OpenCV's video DLL, ...) so
# the installer payload stays small; runs with the staged runtime's own python
Assert-NativeExit { & (Join-Path $pyHome "python.exe") (Join-Path $root "scripts\prune_pyembed.py") $pyHome }

# The exe statically imports python310.dll, so the runtime DLLs must sit next to
# sightline.exe at the install root as well as inside pyembed/python/. Stage
# separate copies: the bundler keys resources by source path, so mapping
# pyembed/python/<dll> both as part of the directory and to a bare root name
# makes it drop four of the five root DLLs (installed exe then dies with
# "python310.dll was not found"). tauri.bundle.json maps these copies to root.
$rootDllDir = Join-Path $pyRoot "root"
if (Test-Path $rootDllDir) { Remove-Item -Recurse -Force $rootDllDir }
New-Item -ItemType Directory -Path $rootDllDir | Out-Null
foreach ($dll in @("python310.dll", "python3.dll", "vcruntime140.dll", "vcruntime140_1.dll", "vcruntime140_threads.dll")) {
  Copy-Item (Join-Path $pyHome $dll) (Join-Path $rootDllDir $dll)
}

if (Test-Path $backendCopy) { Remove-Item -Recurse -Force $backendCopy }
robocopy (Join-Path $root "backend") $backendCopy /E /XD .venv __pycache__ .pytest_cache .pytest-tmp index_data build-pyinstaller tests /XF *.pyc *.log nul > $null
if ($LASTEXITCODE -ge 8) { throw "robocopy of backend failed with code $LASTEXITCODE" }

Write-Host "== 3/4 frontend build =="
Assert-NativeExit { pnpm --dir (Join-Path $root "frontend") build }

Write-Host "== 4/4 tauri build =="
# PyO3 links against CPython 3.10. Point cargo at the staged runtime so CI does
# not need backend/.venv and the build uses the exact Python that gets bundled.
$env:PYO3_PYTHON = Join-Path $pyHome "python.exe"
# tauri.bundle.json adds pyembed/ + backend/ (and the python DLLs next to the
# exe) to the installer payload. Use the repo-pinned @tauri-apps/cli through
# pnpm so CI runners do not need a globally installed cargo-tauri.
Push-Location $root
try {
  Assert-NativeExit { pnpm exec tauri build --config src-tauri/tauri.bundle.json }
} finally {
  Pop-Location
}

# post-build verification: the installer must exist, and the payload size is
# reported (NSIS has a practical ~2 GB ceiling as the ML deps grow)
$bundleDir = Join-Path $root "src-tauri/target/release/bundle"
$installer = Get-ChildItem (Join-Path $bundleDir "nsis") -Filter *.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $installer) { throw "no NSIS installer under $bundleDir/nsis - tauri build produced nothing" }
$mb = [math]::Round($installer.Length / 1MB, 1)
Write-Host ("Installer: {0} ({1} MB)" -f $installer.FullName, $mb)
if ($installer.Length -gt 1.5GB) { Write-Warning "payload ${mb} MB is approaching the ~2 GB NSIS installer ceiling" }
Write-Host "Done. Installer is under src-tauri/target/release/bundle/."
