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
    # a partial download (only config.json) is NOT installed
    _make_snapshot(tmp_path, "org/m", {"config.json": b"{}"})
    assert model_store.is_installed(tmp_path, "org/m") is False
    # weights make it installed
    _make_snapshot(tmp_path, "org/m", {"config.json": b"{}", "model.safetensors": b"xx"})
    assert model_store.is_installed(tmp_path, "org/m") is True
    # sharded pytorch weights or a pre-exported onnx model count too
    _make_snapshot(tmp_path, "org/n", {"pytorch_model-00001-of-00002.bin": b"xx"})
    assert model_store.is_installed(tmp_path, "org/n") is True
    _make_snapshot(tmp_path, "org/o", {"onnx/model.onnx": b"xx"})
    assert model_store.is_installed(tmp_path, "org/o") is True


def test_list_models_reports_state(tmp_path):
    options = [
        {"id": "a", "repo": "org/a", "label": "A", "size": "~1 MB", "hint": ""},
        {"id": "b", "repo": "org/b", "label": "B", "size": "~2 MB", "hint": ""},
    ]
    _make_snapshot(tmp_path, "org/a", {"model.safetensors": b"x" * 2048})
    models = model_store.list_models(tmp_path, options, active_model="a")
    assert models[0]["installed"] is True and models[0]["bytes"] == 2048 and models[0]["active"] is True
    assert models[1]["installed"] is False and models[1]["bytes"] == 0 and models[1]["active"] is False


def test_delete_model(tmp_path):
    _make_snapshot(tmp_path, "org/a", {"model.safetensors": b"x" * 100})
    freed = model_store.delete_model(tmp_path, "org/a")
    assert freed == 100
    assert not model_store.repo_dir(tmp_path, "org/a").exists()
    with pytest.raises(FileNotFoundError):
        model_store.delete_model(tmp_path, "org/a")


def test_ensure_downloaded_skips_installed(tmp_path, monkeypatch):
    _make_snapshot(tmp_path, "org/a", {"model.safetensors": b"x"})
    called = []

    def fake_hf(*a, **k):  # must not be reached
        called.append(1)

    monkeypatch.setattr(model_store, "HfApi", None, raising=False)
    # is_installed short-circuits before any network access
    out = model_store.ensure_downloaded("org/a", tmp_path)
    assert out == model_store.repo_dir(tmp_path, "org/a")
    assert not called
