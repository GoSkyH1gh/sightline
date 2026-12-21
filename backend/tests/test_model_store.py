import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import model_store


def _make_snapshot(models_dir: Path, repo: str, files: dict):
    snap = model_store.repo_dir(models_dir, repo) / "snapshots" / "abc123"
    for name, content in files.items():
        p = snap / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)
    return snap


def test_repo_dir_layout(tmp_path):
    d = model_store.repo_dir(tmp_path, "sentence-transformers/clip-ViT-B-32")
    assert d.name == "models--sentence-transformers--clip-ViT-B-32"


def test_is_installed_requires_weights(tmp_path):
    # a partial download (only config.json, or weights without config) is NOT installed
    _make_snapshot(tmp_path, "org/m", {"config.json": b"{}"})
    assert model_store.is_installed(tmp_path, "org/m") is False
    _make_snapshot(tmp_path, "org/p", {"model.safetensors": b"xx"})
    assert model_store.is_installed(tmp_path, "org/p") is False
    # weights make it installed
    _make_snapshot(tmp_path, "org/m", {"config.json": b"{}", "model.safetensors": b"xx"})
    assert model_store.is_installed(tmp_path, "org/m") is True
    # sharded pytorch weights or a pre-exported onnx model count too
    _make_snapshot(tmp_path, "org/n", {"pytorch_model-00001-of-00002.bin": b"xx", "config.json": b"{}"})
    assert model_store.is_installed(tmp_path, "org/n") is True
    _make_snapshot(tmp_path, "org/o", {"onnx/model.onnx": b"xx", "config.json": b"{}"})
    assert model_store.is_installed(tmp_path, "org/o") is True


def test_list_models_reports_state(tmp_path):
    options = [
        {"id": "a", "repo": "org/a", "label": "A", "size": "~1 MB", "hint": ""},
        {"id": "b", "repo": "org/b", "label": "B", "size": "~2 MB", "hint": ""},
    ]
    _make_snapshot(tmp_path, "org/a", {"model.safetensors": b"x" * 2048, "config.json": b"{}"})
    models = model_store.list_models(tmp_path, options, active_model="a")
    assert models[0]["installed"] is True and models[0]["bytes"] == 2050 and models[0]["active"] is True
    assert models[1]["installed"] is False and models[1]["bytes"] == 0 and models[1]["active"] is False


def test_delete_model(tmp_path):
    _make_snapshot(tmp_path, "org/a", {"model.safetensors": b"x" * 100})
    freed = model_store.delete_model(tmp_path, "org/a")
    assert freed == 100
    assert not model_store.repo_dir(tmp_path, "org/a").exists()
    with pytest.raises(FileNotFoundError):
        model_store.delete_model(tmp_path, "org/a")


def test_ensure_downloaded_skips_installed(tmp_path, monkeypatch):
    _make_snapshot(tmp_path, "org/a", {"model.safetensors": b"x", "config.json": b"{}"})
    called = []

    def fake_hf(*a, **k):  # must not be reached
        called.append(1)

    monkeypatch.setattr(model_store, "HfApi", None, raising=False)
    # is_installed short-circuits before any network access
    out = model_store.ensure_downloaded("org/a", tmp_path)
    assert out == model_store.repo_dir(tmp_path, "org/a")
    assert not called


def test_dir_size_counts_symlinked_files_once(tmp_path):
    # HF cache layout: real file in blobs/, symlink in snapshots/ — the naive
    # per-file sum used to report ~2x (or 3x with an extra copy) the real size
    root = tmp_path / "models--org--m"
    blobs = root / "blobs"
    blobs.mkdir(parents=True)
    (blobs / "aaa").write_bytes(b"x" * 1000)
    snap = root / "snapshots" / "s1"
    snap.mkdir(parents=True)
    # hardlink shares the inode like the HF symlink does (symlinks need admin
    # on Windows; hardlinks exercise the same st_ino dedupe)
    os.link(blobs / "aaa", snap / "model.safetensors")
    assert model_store.dir_size(root) == 1000


def _patch_hf(monkeypatch, files: dict):
    """Make ensure_downloaded's network calls write local files instead."""
    import huggingface_hub

    class Sibling:
        def __init__(self, name, size):
            self.rfilename = name
            self.size = size

    class Info:
        siblings = [Sibling(n, len(c)) for n, c in files.items()]

    class FakeApi:
        def model_info(self, repo, files_metadata=False):
            return Info()

    def fake_download(repo, fname, cache_dir=None):
        snap = model_store.repo_dir(Path(cache_dir), repo) / "snapshots" / "abc"
        p = snap / fname
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(files[fname])
        return str(p)

    monkeypatch.setattr(huggingface_hub, "HfApi", FakeApi)
    monkeypatch.setattr(huggingface_hub, "hf_hub_download", fake_download)


def test_ensure_downloaded_skips_pytorch_bin_when_safetensors_present(tmp_path, monkeypatch):
    files = {
        "0_CLIPModel/model.safetensors": b"s" * 5000,
        "0_CLIPModel/pytorch_model.bin": b"p" * 5000,
        "config.json": b"{}",
    }
    _patch_hf(monkeypatch, files)
    events = []
    model_store.ensure_downloaded("org/m", tmp_path, progress=lambda d, t: events.append((d, t)))
    snap = model_store.repo_dir(tmp_path, "org/m") / "snapshots" / "abc"
    assert (snap / "0_CLIPModel" / "model.safetensors").exists()
    assert not (snap / "0_CLIPModel" / "pytorch_model.bin").exists()
    # progress total excludes the skipped .bin: 5000 + 2, not 10002
    assert events[-1] == (5002, 5002)
    assert model_store.is_installed(tmp_path, "org/m") is True
    assert model_store.dir_size(model_store.repo_dir(tmp_path, "org/m")) == 5002


def test_ensure_downloaded_prunes_stale_pytorch_bin_on_existing_install(tmp_path, monkeypatch):
    _patch_hf(monkeypatch, {"model.safetensors": b"s" * 100, "pytorch_model.bin": b"p" * 100, "config.json": b"{}"})
    model_store.ensure_downloaded("org/m", tmp_path)
    assert model_store.dir_size(model_store.repo_dir(tmp_path, "org/m")) == 102
    # simulate an older install that still has the .bin next to the safetensors
    snap = model_store.repo_dir(tmp_path, "org/m") / "snapshots" / "abc"
    (snap / "pytorch_model.bin").write_bytes(b"p" * 100)
    assert model_store.dir_size(model_store.repo_dir(tmp_path, "org/m")) == 202
    model_store.ensure_downloaded("org/m", tmp_path)  # installed path prunes
    assert not (snap / "pytorch_model.bin").exists()
    assert model_store.dir_size(model_store.repo_dir(tmp_path, "org/m")) == 102
    assert model_store.is_installed(tmp_path, "org/m") is True
