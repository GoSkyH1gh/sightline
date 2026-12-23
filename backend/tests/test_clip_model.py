import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import models


def _make_tiny_clip(cache_dir: Path, nested: bool = True) -> str:
    from transformers import (
        CLIPConfig, CLIPImageProcessor, CLIPModel as HFCLIPModel,
        CLIPProcessor, CLIPTokenizer,
    )

    repo_id = "sentence-transformers/clip-ViT-B-32"
    work = cache_dir.parent / "tokenizer"
    work.mkdir(parents=True, exist_ok=True)
    vocab = {
        "<|startoftext|>": 0, "<|endoftext|>": 1, "a": 2, "cat": 3,
        "dog": 4, "photo": 5, "of": 6, "red": 7, "blue": 8,
    }
    vocab_file = work / "vocab.json"
    merges_file = work / "merges.txt"
    vocab_file.write_text(json.dumps(vocab), encoding="utf-8")
    merges_file.write_text("#version: 0.2\n", encoding="utf-8")
    tok = CLIPTokenizer(vocab_file=str(vocab_file), merges_file=str(merges_file))
    tok.model_max_length = 77
    proc = CLIPProcessor(
        image_processor=CLIPImageProcessor(
            size={"shortest_edge": 16}, crop_size={"height": 16, "width": 16}
        ),
        tokenizer=tok,
    )
    cfg = CLIPConfig(
        text_config={
            "vocab_size": len(vocab), "hidden_size": 16, "intermediate_size": 32,
            "num_hidden_layers": 1, "num_attention_heads": 2,
            "max_position_embeddings": 16, "projection_dim": 8,
        },
        vision_config={
            "hidden_size": 16, "intermediate_size": 32, "num_hidden_layers": 1,
            "num_attention_heads": 2, "image_size": 16, "patch_size": 8,
            "projection_dim": 8,
        },
        projection_dim=8,
    )
    model = HFCLIPModel(cfg)
    snap = (
        cache_dir / ("models--" + repo_id.replace("/", "--"))
        / "snapshots" / "abc123"
    )
    dest = snap / "0_CLIPModel" if nested else snap
    dest.mkdir(parents=True)
    model.save_pretrained(dest)
    proc.save_pretrained(dest)
    return repo_id


def test_clip_model_loads_nested_cache_and_encodes(tmp_path, monkeypatch):
    cache_dir = tmp_path / "models"
    repo_id = _make_tiny_clip(cache_dir)

    # local cached snapshot must be found without any hub lookup
    import huggingface_hub
    def no_network(*a, **kw):
        raise AssertionError("model loader touched the network")
    monkeypatch.setattr(huggingface_hub, "snapshot_download", no_network)

    model = models.CLIPModel(
        model_name="clip-ViT-B-32", device="cpu", hf_repo=repo_id,
        cache_folder=str(cache_dir),
    )
    assert model.model_name == "clip-ViT-B-32"
    assert model.embedding_dim == 8

    img = Image.new("RGB", (24, 24), color=(200, 10, 10))
    model.BATCH_SIZE = 2
    imgs = model.encode_images([img, img, img])
    assert imgs.shape == (3, 8) and imgs.dtype == np.float32
    assert np.isfinite(imgs).all()
    assert np.allclose(imgs[0], imgs[1])

    texts = model.encode_texts(["a red photo", "a blue dog"])
    assert texts.shape == (2, 8) and np.isfinite(texts).all()
    assert np.allclose(texts[0], model.encode_text("a red photo"))
    assert model.encode_images([]).shape == (0, 8)
    assert model.encode_texts([]).shape == (0, 8)


def test_clip_model_loads_root_layout(tmp_path):
    cache_dir = tmp_path / "models"
    repo_id = _make_tiny_clip(cache_dir, nested=False)
    model = models.CLIPModel(
        model_name="clip-ViT-B-32", device="cpu", hf_repo=repo_id,
        cache_folder=str(cache_dir),
    )
    assert model.embedding_dim == 8
