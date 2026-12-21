# PyInstaller spec for the Sightline sidecar (release builds).
#
# Build from the repo root with the backend venv active:
#   cd backend && uv pip install pyinstaller && uv run pyinstaller ../scripts/sightline-backend.spec
# Then copy the result to src-tauri/resources/sightline-backend.exe and add
#   "bundle": { "externalBin": ["resources/sightline-backend.exe"] }
# to src-tauri/tauri.conf.json (the shell auto-detects it at resource_dir).
#
# Hidden imports cover the ML stack's lazy imports (onnxruntime providers,
# PIL formats, pypdfium2, watchdog observers).

from PyInstaller.utils.hooks import collect_all, collect_submodules

datas = []
binaries = []
hiddenimports = []
for pkg in ("onnxruntime", "PIL", "pypdfium2", "watchdog", "fastapi", "uvicorn", "faiss"):
    try:
        d, b, h = collect_all(pkg)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception:
        pass
hiddenimports += collect_submodules("uvicorn")
hiddenimports += ["win32timezone"]  # easyocr/torch timezones on Windows

a = Analysis(
    ["../backend/main.py"],
    pathex=["../backend"],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "pandas", "scipy", "pytest", "pymupdf"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="sightline-backend",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,  # windowed sidecar; output goes to sidecar.log via the shell
    icon="../src-tauri/icons/icon.ico",
)
