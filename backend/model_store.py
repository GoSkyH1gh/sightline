"""Local model store: downloads embedding models from Hugging Face into the
app's data folder, reports byte progress, and removes them individually.

Nothing here uses pip. A "model" is just files under <data_dir>/models in the
huggingface_hub cache layout (models--org--name), loaded from disk by
sentence-transformers/optimum. Deleting a model removes that folder only.
"""

import shutil
from pathlib import Path
from typing import Callable, Optional


class DownloadCancelled(Exception):
    """Raised by ensure_downloaded when the owning job was cancelled."""


def repo_dir(models_dir: Path, repo: str) -> Path:
    """Cache folder huggingface_hub uses for a repo id (org/name -> models--org--name)."""
    return Path(models_dir) / ("models--" + repo.replace("/", "--"))


def dir_size(p: Path) -> int:
    total = 0
    if not p.exists():
        return 0
    for f in p.rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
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
    for snap in snapshots.iterdir():
        if not snap.is_dir():
            continue
        for f in snap.rglob("*"):
            if not f.is_file():
                continue
            name = f.name
            if name == "model.safetensors" or name.startswith("pytorch_model") or name == "model.onnx":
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
                shutil.copytree(Path(HF_HUB_CACHE) / ("models--" + repo.replace("/", "--")),
                                dst, symlinks=False)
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
    if is_installed(models_dir, repo):
        if progress:
            progress(1, 1)
        return repo_dir(models_dir, repo)
    if _seed_from_default_cache(models_dir, repo):
        if progress:
            progress(1, 1)
        return repo_dir(models_dir, repo)

    api = HfApi()
    info = api.model_info(repo, files_metadata=True)
    files = [(s.rfilename, s.size or 0) for s in (info.siblings or []) if s.rfilename]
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
    return repo_dir(models_dir, repo)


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
