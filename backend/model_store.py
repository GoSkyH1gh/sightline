"""Local model store: downloads embedding models from Hugging Face into the
app's data folder, reports byte progress, and removes them individually.

Nothing here uses pip. A "model" is just files under <data_dir>/models in the
huggingface_hub cache layout (models--org--name), loaded from disk by
sentence-transformers/optimum. Deleting a model removes that folder only.
"""

import os
import shutil
from pathlib import Path
from typing import Callable, Optional


class DownloadCancelled(Exception):
    """Raised by ensure_downloaded when the owning job was cancelled."""


def repo_dir(models_dir: Path, repo: str) -> Path:
    """Cache folder huggingface_hub uses for a repo id (org/name -> models--org--name)."""
    return Path(models_dir) / ("models--" + repo.replace("/", "--"))


def dir_size(p: Path) -> int:
    """Bytes of the tree, counting each inode once. HF caches store the real
    file under blobs/ plus a symlink per snapshot, so a naive per-file sum
    double-counts every byte and reports ~2x the real disk usage."""
    total = 0
    seen: set = set()
    if not p.exists():
        return 0
    for f in p.rglob("*"):
        if f.is_file():
            try:
                st = f.stat()  # follows symlinks -> same inode as the blob
                key = (st.st_dev, st.st_ino)
                if key in seen:
                    continue
                seen.add(key)
                total += st.st_size
            except OSError:
                pass
    return total


def is_installed(models_dir: Path, repo: str) -> bool:
    """A model counts as installed only when its weights (or a pre-exported
    ONNX model) are present -- a partial download (e.g. only config.json from
    an interrupted run) must not count, or the loader would fail on missing files."""
    snapshots = repo_dir(models_dir, repo) / "snapshots"
    if not snapshots.is_dir():
        return False
    # weights alone are not loadable: a kill after the weights blob landed but
    # before config.json arrived would pass a weights-only check and then fail
    # every load until restart, so require a minimal loadable set
    for snap in snapshots.iterdir():
        if not snap.is_dir():
            continue
        has_weights = False
        has_config = False
        for f in snap.rglob("*"):
            if not f.is_file():
                continue
            name = f.name
            if name == "model.safetensors" or name.startswith("pytorch_model") or name == "model.onnx":
                has_weights = True
            elif name == "config.json":
                has_config = True
        if has_weights and has_config:
            return True
    return False


def _seed_from_default_cache(models_dir: Path, repo: str) -> bool:
    """If the model already exists in the user's default HF cache, copy it into
    the app's models dir instead of re-downloading gigabytes on first boot."""
    try:
        from huggingface_hub.constants import HF_HUB_CACHE
        if is_installed(Path(HF_HUB_CACHE), repo):
            dst = repo_dir(models_dir, repo)
            if not dst.exists():
                src = Path(HF_HUB_CACHE) / ("models--" + repo.replace("/", "--"))
                # seed into a temp dir and rename, so an interrupted copy can't
                # leave a half-seeded model that then fails to load
                tmp = dst.with_name(dst.name + f".seeding-{os.getpid()}")
                if tmp.exists():
                    shutil.rmtree(tmp, ignore_errors=True)
                shutil.copytree(src, tmp, symlinks=False)
                os.rename(tmp, dst)
            return True
    except Exception:
        pass
    return False


def ensure_downloaded(
    repo: str,
    models_dir: Path,
    progress: Optional[Callable[[int, Optional[int]], None]] = None,
    cancel: Optional[Callable[[], bool]] = None,
) -> Path:
    """Download every file of a HF repo into models_dir, file by file, so
    progress is real bytes. Already-downloaded files are skipped, so a
    cancelled download resumes where it stopped. Raises DownloadCancelled if
    cancel() turns true between files."""
    from huggingface_hub import HfApi, hf_hub_download

    models_dir = Path(models_dir)
    models_dir.mkdir(parents=True, exist_ok=True)
    root = repo_dir(models_dir, repo)
    if is_installed(models_dir, repo):
        _prune_redundant_bin(root)
        if progress:
            progress(1, 1)
        return root
    if _seed_from_default_cache(models_dir, repo):
        _prune_redundant_bin(root)
        if progress:
            progress(1, 1)
        return root

    api = HfApi()
    info = api.model_info(repo, files_metadata=True)
    files = [(s.rfilename, s.size or 0) for s in (info.siblings or []) if s.rfilename]
    # Upstream repos ship both model.safetensors and pytorch_model.bin (~2x the
    # weights). The loader always prefers safetensors, so the .bin is dead
    # weight: skip it to keep on-disk size close to the advertised size.
    if any(f.endswith("model.safetensors") for f, _ in files):
        files = [(f, s) for f, s in files if not f.endswith("pytorch_model.bin")]
    total = sum(size for _, size in files) or None
    done = 0
    if progress:
        progress(0, total)
    for fname, size in files:
        if cancel and cancel():
            raise DownloadCancelled(f"download of {repo} cancelled")
        hf_hub_download(repo, fname, cache_dir=str(models_dir))
        done += size
        if progress:
            progress(done, total)
    _prune_redundant_bin(root)
    return root


def _prune_redundant_bin(repo_root: Path) -> None:
    """Delete pytorch_model.bin next to a model.safetensors in existing
    installs (older downloads fetched both). Never touches models that only
    have the .bin."""
    snapshots = repo_root / "snapshots"
    if not snapshots.is_dir():
        return
    for snap in snapshots.iterdir():
        if not snap.is_dir():
            continue
        for d in [snap, *snap.rglob("*")]:
            if d.is_dir() and (d / "model.safetensors").is_file():
                for binf in d.glob("pytorch_model*.bin"):
                    try:
                        binf.unlink()
                    except OSError:
                        pass


def list_models(models_dir: Path, options: list[dict], active_model: str) -> list[dict]:
    out = []
    for o in options:
        d = repo_dir(models_dir, o["repo"])
        installed = is_installed(models_dir, o["repo"])
        out.append({
            "id": o["id"],
            "repo": o["repo"],
            "label": o["label"],
            "size_hint": o.get("size", ""),
            "hint": o.get("hint", ""),
            "installed": installed,
            "bytes": dir_size(d) if installed else 0,
            "active": o["id"] == active_model,
        })
    return out


def delete_model(models_dir: Path, repo: str) -> int:
    """Remove a model's cache folder; returns freed bytes. Raises FileNotFoundError
    when the model was never downloaded."""
    d = repo_dir(models_dir, repo)
    if not d.exists():
        raise FileNotFoundError(repo)
    freed = dir_size(d)
    shutil.rmtree(d, ignore_errors=True)
    return freed
