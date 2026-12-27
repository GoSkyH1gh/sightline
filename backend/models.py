from abc import ABC, abstractmethod
from pathlib import Path
import numpy as np
from PIL import Image
from typing import List


class EmbeddingModel(ABC):
    """Abstract base class for embedding models - easy to swap implementations"""

    @abstractmethod
    def encode_images(self, images: List[Image.Image]) -> np.ndarray:
        """Encode images to embeddings"""
        pass

    @abstractmethod
    def encode_text(self, text: str) -> np.ndarray:
        """Encode text to embeddings"""
        pass

    def encode_texts(self, texts: List[str]) -> np.ndarray:
        """Encode a batch of texts (default: one by one)."""
        return np.stack([self.encode_text(t) for t in texts])

    @property
    @abstractmethod
    def model_name(self) -> str:
        """Return model name"""
        pass

    @property
    @abstractmethod
    def embedding_dim(self) -> int:
        """Dimensionality of the embeddings this model produces."""
        pass


def _open_directml_device():
    """Return the DirectML torch device, or None when no GPU can be used.

    torch-directml drives any DirectX 12 GPU on Windows (AMD, NVIDIA, Intel),
    so the same path works for both AMD and NVIDIA cards. It lives in
    torch-directml (not base torch) and is optional outside Windows.
    """
    try:
        import torch_directml
        if not torch_directml.is_available():
            return None
        return torch_directml.device()
    except Exception as e:
        print(f"[model] GPU unavailable ({e}); using CPU")
        return None


def _clip_dir(path: Path) -> Path:
    """CLIP payload inside a sentence-transformers repo snapshot, if nested."""
    inner = path / "0_CLIPModel"
    return inner if inner.is_dir() else path


def _find_snapshot(models_dir: Path, repo: str) -> Path | None:
    snapshots = models_dir / ("models--" + repo.replace("/", "--")) / "snapshots"
    if not snapshots.is_dir():
        return None
    cands = [s for s in snapshots.iterdir() if s.is_dir()]
    cands.sort(key=lambda s: s.stat().st_mtime, reverse=True)
    for snap in cands:
        inner = snap / "0_CLIPModel"
        if (inner / "config.json").is_file() or (snap / "config.json").is_file():
            return _clip_dir(snap)
    return None


def _resolve_model_dir(source: str, cache_folder: str | None) -> str:
    """Resolve the local snapshot directory for a model repo.

    Official repos keep the transformers CLIP payload under 0_CLIPModel/; a
    plain local directory or raw CLIP repo keeps it at the root. Loading from
    this directory with local_files_only=True keeps app startup offline: the
    model_store downloads files explicitly before loading.
    """
    p = Path(source)
    if p.is_dir():
        return str(_clip_dir(p))
    if cache_folder:
        local = _find_snapshot(Path(cache_folder), source)
        if local is not None:
            return str(local)
    from huggingface_hub import snapshot_download
    snap = snapshot_download(
        source,
        cache_dir=cache_folder,
        local_files_only=bool(cache_folder),
    )
    return str(_clip_dir(Path(snap)))


class CLIPModel(EmbeddingModel):
    """CLIP image/text embeddings via transformers CLIPModel on CPU or GPU.

    The model files come from the app's local Hugging Face cache (downloaded
    and verified by model_store before loading).
    """

    BATCH_SIZE = 128
    # Smaller batches on GPU: DirectML tiles activations in VRAM, so 128-image
    # batches of ViT-L/14 can exhaust a modest card even when the weights fit.
    GPU_BATCH_SIZE = 16

    def __init__(self, model_name: str = "clip-ViT-B-32", device: str = "cpu",
                 hf_repo: str | None = None, cache_folder: str | None = None):
        # Imported lazily so tests and tooling can run without torch installed.
        import torch
        from transformers import CLIPModel as TransformersCLIPModel, CLIPProcessor

        self._torch = torch
        self._model_name = model_name
        # device is the resolved runtime ("cpu" or "directml"); fall back to CPU
        # when the GPU device cannot be opened so the app still works.
        self._torch_device = _open_directml_device() if device == "directml" else None
        self.device = "directml" if self._torch_device is not None else "cpu"
        self._dim: int | None = None

        source = hf_repo
        if not source:
            p = Path(model_name)
            source = model_name if p.is_dir() or "/" in model_name else f"sentence-transformers/{model_name}"
        print(f"Loading {model_name}...")
        local_dir = _resolve_model_dir(source, cache_folder)
        self._processor = CLIPProcessor.from_pretrained(local_dir, local_files_only=True)
        self._model = TransformersCLIPModel.from_pretrained(local_dir, local_files_only=True)
        self._model.eval()
        if self._torch_device is not None:
            try:
                self._model.to(self._torch_device)
            except Exception as e:
                print(f"[model] Moving model to GPU failed ({e}); using CPU")
                self._fallback_to_cpu()
        print("[+] Model loaded on GPU" if self._torch_device is not None else "[+] Model loaded")

    @staticmethod
    def _feature_tensor(out):
        # transformers 4.x returns a tensor; tolerate structured outputs too.
        if hasattr(out, "pooler_output"):
            return out.pooler_output
        if hasattr(out, "image_embeds"):
            return out.image_embeds
        if hasattr(out, "text_embeds"):
            return out.text_embeds
        return out

    def _to_numpy(self, tensor) -> np.ndarray:
        return tensor.detach().cpu().numpy().astype(np.float32, copy=False)

    def _forward(self, fn, **inputs) -> np.ndarray:
        if self._torch_device is not None:
            try:
                return self._forward_on(self._torch_device, fn, **inputs)
            except Exception as e:
                # a driver/VRAM/op failure must not break search or indexing:
                # move back to CPU and retry this call there
                print(f"[model] GPU encoding failed ({e}); falling back to CPU")
                self._fallback_to_cpu()
        return self._forward_on(None, fn, **inputs)

    def _forward_on(self, device, fn, **inputs) -> np.ndarray:
        if device is not None:
            inputs = {k: v.to(device) for k, v in inputs.items()}
        # no_grad (not inference_mode): torch-directml cannot run inference_mode
        # graphs ("Cannot set version_counter for inference tensor").
        with self._torch.no_grad():
            return self._to_numpy(fn(**inputs))

    def _fallback_to_cpu(self) -> None:
        try:
            self._model.to("cpu")
        except Exception as e:
            print(f"[model] Could not move model back to CPU ({e})")
        self._torch_device = None
        self.device = "cpu"

    def encode_images(self, images: List[Image.Image]) -> np.ndarray:
        if not images:
            return np.empty((0, self.embedding_dim), dtype=np.float32)
        batch_size = self.BATCH_SIZE
        if self._torch_device is not None:
            batch_size = min(batch_size, self.GPU_BATCH_SIZE)
        chunks = []
        for start in range(0, len(images), batch_size):
            batch = images[start:start + batch_size]
            inputs = self._processor.image_processor(images=batch, return_tensors="pt")
            chunks.append(self._forward(
                lambda **kw: self._feature_tensor(self._model.get_image_features(**kw)),
                **inputs,
            ))
        return np.concatenate(chunks, axis=0)

    def encode_text(self, text: str) -> np.ndarray:
        return self.encode_texts([text])[0]

    def encode_texts(self, texts: List[str]) -> np.ndarray:
        if not texts:
            return np.empty((0, self.embedding_dim), dtype=np.float32)
        inputs = self._processor.tokenizer(
            texts, padding=True, truncation=True, return_tensors="pt"
        )
        return self._forward(
            lambda **kw: self._feature_tensor(self._model.get_text_features(**kw)),
            **inputs,
        )

    @property
    def model_name(self) -> str:
        return self._model_name

    @property
    def embedding_dim(self) -> int:
        dim = getattr(getattr(self._model, "config", None), "projection_dim", None)
        if dim:
            return int(dim)
        if self._dim is None:
            self._dim = int(self.encode_text("dimension probe").shape[-1])
        return self._dim
