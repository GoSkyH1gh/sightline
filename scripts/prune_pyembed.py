#!/usr/bin/env python3
"""Prune a staged python-build-standalone runtime (src-tauri/pyembed/python) for bundling.

Removes everything the embedded app never loads at runtime: bytecode caches,
C import libraries (*.lib), C headers and include/ dirs, package test/ and
tests/ dirs, the stdlib's test/idlelib/turtledemo/tkinter and tcl/tk payload,
the runtime's Scripts/ (pip etc.), OpenCV's ffmpeg video DLL and Haar cascade
data, Pillow's AVIF binary, and pip/setuptools/pkg_resources. Keeps:
dist-info (importlib.metadata), *.libs dirs (OpenBLAS etc.), torchgen (imported
by torch.utils._python_dispatch), all DLLs the exe and extensions import.

Usage: python.exe prune_pyembed.py <path-to-pyembed/python>
Prints a one-line summary of bytes removed. Stdlib only, ASCII only.
"""
import os
import shutil
import sys

HEADER_EXT = (".h", ".hpp", ".hxx", ".inc", ".inl")
# stdlib dirs that are never imported at runtime
STDLIB_PRUNE_DIRS = {"Lib/test", "Lib/idlelib", "Lib/turtledemo", "Lib/tkinter"}
# PBS runtime root extras that are not needed in-process
ROOT_PRUNE_DIRS = {"include", "libs", "Scripts", "tcl"}
# DLLs/ entries for tkinter/tcl - the backend never imports tkinter
DLL_PRUNE_FILES = {"_tkinter.pyd", "tcl86t.dll", "tk86t.dll"}
EXTRA_FILE_PATTERNS = ("opencv_videoio_ffmpeg",)  # cv2 video-capture DLL
# package subtrees never imported at runtime (paths relative to runtime root,
# forward slashes)
PACKAGE_PRUNE_DIRS = {
    "Lib/site-packages/cv2/data",            # Haar cascade XMLs, unused
    "Lib/site-packages/pip",
    "Lib/site-packages/setuptools",
    "Lib/site-packages/pkg_resources",
    "Lib/site-packages/_distutils_hack",
    "Lib/site-packages/onnx/backend/test",   # kept defensively if onnx is present
}
# leftovers from removing setuptools
FILE_PRUNE_RELS = {"Lib/site-packages/distutils-precedence.pth"}


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: prune_pyembed.py <pyembed/python dir>", file=sys.stderr)
        return 2
    root = os.path.abspath(sys.argv[1])
    if not os.path.isfile(os.path.join(root, "python.exe")):
        print(f"error: {root} does not look like a PBS runtime (no python.exe)", file=sys.stderr)
        return 2

    removed_bytes = 0
    removed_files = 0

    def remove_file(path: str) -> None:
        nonlocal removed_bytes, removed_files
        try:
            removed_bytes += os.path.getsize(path)
            os.remove(path)
            removed_files += 1
        except OSError:
            pass

    lib = os.path.join(root, "Lib")
    site_packages = os.path.join(lib, "site-packages")

    def should_prune_dir(dirpath: str, d: str) -> bool:
        full = os.path.join(dirpath, d)
        rel = os.path.relpath(full, root).replace(os.sep, "/")
        if d == "__pycache__" or d == "include":
            return True
        if rel in STDLIB_PRUNE_DIRS or rel in ROOT_PRUNE_DIRS or rel in PACKAGE_PRUNE_DIRS:
            return True
        # top-level test/tests dirs of a package are never imported at runtime;
        # NESTED ones can be (numpy.testing imports numpy._core.tests), so only
        # prune when the parent is a package directly under Lib or site-packages
        if d in ("test", "tests"):
            parent = dirpath
            grand = os.path.dirname(parent)
            if os.path.isfile(os.path.join(parent, "__init__.py")) and grand in (lib, site_packages):
                return True
        return False

    for dirpath, dirnames, filenames in os.walk(root, topdown=True):
        rel = os.path.relpath(dirpath, root).replace(os.sep, "/")
        # prune whole directories
        keep = []
        for d in dirnames:
            if should_prune_dir(dirpath, d):
                try:
                    full = os.path.join(dirpath, d)
                    for dp, dn, fn in os.walk(full):
                        for f in fn:
                            try:
                                removed_bytes += os.path.getsize(os.path.join(dp, f))
                            except OSError:
                                pass
                    shutil.rmtree(full, ignore_errors=True)
                    removed_files += 1
                except OSError:
                    keep.append(d)
            else:
                keep.append(d)
        dirnames[:] = keep
        for f in filenames:
            low = f.lower()
            full = os.path.join(dirpath, f)
            if rel == "DLLs" and f in DLL_PRUNE_FILES:
                remove_file(full)
            elif f"{rel}/{f}" in FILE_PRUNE_RELS:
                remove_file(full)
            elif rel == "Lib/site-packages/PIL" and low.startswith("_avif") and low.endswith((".pyd", ".dll")):
                remove_file(full)  # AVIF is not a supported import format
            elif low.endswith(".pyc"):
                remove_file(full)
            elif low.endswith(".lib"):
                remove_file(full)
            elif low.endswith(HEADER_EXT):
                remove_file(full)
            elif low.startswith(EXTRA_FILE_PATTERNS) and low.endswith(".dll"):
                remove_file(full)

    mb = removed_bytes / 1e6
    print(f"pruned {removed_files} entries, {mb:.1f} MB removed from {root}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
