"""GPU device wiring: CLIP actually runs on DirectML when selected, falls back
to CPU cleanly, and OCR follows the same resolved device (CPU selection must
not create a DirectML OCR reader)."""
import sys
import types
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import hardware
import models
import indexer as indexer_mod
from indexer import ImageIndexer
from testing import FakeModel


def _tiny_clip(tmp_path):
    from test_clip_model import _make_tiny_clip
    cache = tmp_path / "models"
    repo = _make_tiny_clip(cache)
    return cache, repo


def _load(cache, repo, device):
    return models.CLIPModel(
        model_name="clip-ViT-B-32", device=device, hf_repo=repo,
        cache_folder=str(cache),
    )


def test_clip_runs_on_directml_gpu_when_available(tmp_path):
    if models._open_directml_device() is None:
        pytest.skip("no DirectML GPU on this machine")
    cache, repo = _tiny_clip(tmp_path)
    gpu = _load(cache, repo, "directml")
    assert gpu.device == "directml"
    # the old bug stored the requested device but never moved the model:
    # every parameter must actually live on the DirectML device now
    assert {p.device.type for p in gpu._model.parameters()} == {"privateuseone"}

    cpu = _load(cache, repo, "cpu")
    img = Image.new("RGB", (24, 24), color=(200, 10, 10))
    with_gpu_img = gpu.encode_images([img, img])
    with_cpu_img = cpu.encode_images([img, img])
    assert with_gpu_img.shape == (2, 8) and np.isfinite(with_gpu_img).all()
    cos_img = (with_gpu_img * with_cpu_img).sum(-1) / (
        np.linalg.norm(with_gpu_img, axis=-1) * np.linalg.norm(with_cpu_img, axis=-1)
    )
    assert float(cos_img.min()) > 0.999

    with_gpu_txt = gpu.encode_texts(["a red photo", "a blue dog"])
    with_cpu_txt = cpu.encode_texts(["a red photo", "a blue dog"])
    cos_txt = (with_gpu_txt * with_cpu_txt).sum(-1) / (
        np.linalg.norm(with_gpu_txt, axis=-1) * np.linalg.norm(with_cpu_txt, axis=-1)
    )
    assert float(cos_txt.min()) > 0.999


def test_clip_cpu_choice_never_uses_gpu(tmp_path):
    cache, repo = _tiny_clip(tmp_path)
    m = _load(cache, repo, "cpu")
    assert m.device == "cpu"
    assert {p.device.type for p in m._model.parameters()} == {"cpu"}


def test_clip_falls_back_to_cpu_when_directml_missing(tmp_path, monkeypatch):
    cache, repo = _tiny_clip(tmp_path)
    monkeypatch.setattr(models, "_open_directml_device", lambda: None)
    m = _load(cache, repo, "directml")
    assert m.device == "cpu"
    assert {p.device.type for p in m._model.parameters()} == {"cpu"}
    out = m.encode_texts(["a red photo"])
    assert out.shape == (1, 8) and np.isfinite(out).all()


def test_clip_gpu_encoding_error_falls_back_to_cpu(tmp_path):
    cache, repo = _tiny_clip(tmp_path)
    m = _load(cache, repo, "cpu")
    # simulate a GPU that opened at load time but fails on the next batch
    m._torch_device = "definitely-not-a-torch-device"
    m.device = "directml"
    out = m.encode_texts(["a red photo"])
    assert out.shape == (1, 8) and np.isfinite(out).all()
    assert m.device == "cpu" and m._torch_device is None


def test_ocr_follows_resolved_device(db, tmp_path, monkeypatch):
    calls = []

    def fake_reader(use_dml):
        calls.append(use_dml)
        return object(), use_dml

    monkeypatch.setattr(indexer_mod, "_new_ocr_reader", fake_reader)
    idx = ImageIndexer(FakeModel(), db, index_dir=str(tmp_path / "idx"),
                       use_ocr=True, device="cpu")
    idx._get_ocr_reader()
    assert calls == [False]

    # switching the device must rebuild the reader (not keep the old provider)
    idx.set_device("directml")
    assert idx.ocr_reader is None
    idx._get_ocr_reader()
    assert calls == [False, True]

    idx.set_device("cpu")
    assert idx.ocr_reader is None
    idx._get_ocr_reader()
    assert calls == [False, True, False]


def test_directml_requires_both_onnxruntime_and_torch_directml(monkeypatch):
    fake_ort = types.SimpleNamespace(get_available_providers=lambda: ["DmlExecutionProvider"])
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)
    monkeypatch.setitem(sys.modules, "torch_directml", None)
    assert hardware._directml_available() is False

    fake_td = types.SimpleNamespace(is_available=lambda: True)
    monkeypatch.setitem(sys.modules, "torch_directml", fake_td)
    assert hardware._directml_available() is True

    fake_ort_cpu = types.SimpleNamespace(get_available_providers=lambda: ["CPUExecutionProvider"])
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort_cpu)
    assert hardware._directml_available() is False
