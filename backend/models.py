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
    """CLIP image/text embeddings via transformers CLIPModel on CPU.

    The model files come from the app's local Hugging Face cache (downloaded
    and verified by model_store before loading).
    """

    BATCH_SIZE = 128

    def __init__(self, model_name: str = "clip-ViT-B-32", device: str = "cpu",
                 hf_repo: str | None = None, cache_folder: str | None = None):
        # Imported lazily so tests and tooling can run without torch installed.
        import torch
        from transformers import CLIPModel as TransformersCLIPModel, CLIPProcessor

        self._torch = torch
        self._model_name = model_name
        self.device = device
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
        print("[+] Model loaded")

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

    def encode_images(self, images: List[Image.Image]) -> np.ndarray:
        if not images:
            return np.empty((0, self.embedding_dim), dtype=np.float32)
        chunks = []
        with self._torch.inference_mode():
            for start in range(0, len(images), self.BATCH_SIZE):
                batch = images[start:start + self.BATCH_SIZE]
                inputs = self._processor.image_processor(images=batch, return_tensors="pt")
                feats = self._feature_tensor(self._model.get_image_features(**inputs))
                chunks.append(self._to_numpy(feats))
        return np.concatenate(chunks, axis=0)

    def encode_text(self, text: str) -> np.ndarray:
        return self.encode_texts([text])[0]

    def encode_texts(self, texts: List[str]) -> np.ndarray:
        if not texts:
            return np.empty((0, self.embedding_dim), dtype=np.float32)
        with self._torch.inference_mode():
            inputs = self._processor.tokenizer(
                texts, padding=True, truncation=True, return_tensors="pt"
            )
            feats = self._feature_tensor(self._model.get_text_features(**inputs))
            return self._to_numpy(feats)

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
