from abc import ABC, abstractmethod
import numpy as np
from PIL import Image
from typing import List


def _patch_transformers_clip_config() -> None:
    """transformers v5 moved CLIP's flat attributes under text_config/vision_config,
    but sentence-transformers still reads config.hidden_size right after loading an
    ONNX CLIP model (Transformer.get_word_embedding_dimension), which crashes with
    AttributeError. Expose a read-only alias when the flat attribute is gone."""
    try:
        from transformers import CLIPConfig
        if "hidden_size" not in CLIPConfig().to_dict() and not isinstance(
            getattr(CLIPConfig, "hidden_size", None), property
        ):
            CLIPConfig.hidden_size = property(lambda self: self.text_config.hidden_size)
    except Exception:
        pass


def _patch_optimum_onnxruntime_flag() -> None:
    """optimum decides "onnxruntime available" from an allowlist of *distribution*
    names, which does not include onnxruntime-directml -- even though the DirectML
    build provides the onnxruntime module. Without this patch, exporting a model
    that has no pre-exported ONNX (e.g. the laion CLIP repos) crashes in
    fix_dynamic_axes with 'onnx and onnxruntime packages are necessary'."""
    try:
        import onnxruntime  # noqa: F401
        import optimum.utils.import_utils as iu
        if not iu._onnxruntime_available:
            iu._onnxruntime_available = True
    except Exception:
        pass


def _pick_providers(preferred_device: str) -> list:
    """Intersect preferred providers with what onnxruntime actually has."""
    try:
        import onnxruntime
        available = set(onnxruntime.get_available_providers())
    except Exception:
        available = {"CPUExecutionProvider"}
    preference = {
        "cuda": ["CUDAExecutionProvider", "CPUExecutionProvider"],
        "directml": ["DmlExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"],
        "cpu": ["CPUExecutionProvider"],
    }.get(preferred_device, ["DmlExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"])
    providers = [p for p in preference if p in available]
    if not providers:
        providers = ["CPUExecutionProvider"]
    return providers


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


class CLIPModel(EmbeddingModel):
    """CLIP model using the sentence-transformers ONNX backend.

    Execution provider is chosen automatically from what onnxruntime has
    available (DirectML on Windows GPUs, CPU otherwise — the shipped wheel
    is onnxruntime-directml, so no CUDA provider is present).
    On first run the model is auto-exported to ONNX and cached locally;
    subsequent runs load from cache instantly.
    """

    def __init__(self, model_name: str = "clip-ViT-B-32", device: str = "directml",
                 hf_repo: str | None = None, cache_folder: str | None = None):
        # Imported lazily so tests and tooling can run without torch installed.
        from sentence_transformers import SentenceTransformer
        _patch_optimum_onnxruntime_flag()
        _patch_transformers_clip_config()
        self._model_name = model_name
        self.device = device
        self._dim: int | None = None

        providers = _pick_providers(device)
        print(f"Loading {model_name} (ONNX backend, providers={providers})...")
        # optimum expects a single string as `provider` and a list as `providers`;
        # passing the list as `provider` crashes the export path (it validates the
        # list object itself against available providers)
        kwargs = {"backend": "onnx", "model_kwargs": {"providers": providers}}
        # hf_repo is the Hugging Face repo id (short names resolve to the
        # sentence-transformers org); cache_folder keeps all model files inside
        # the app's data dir so they can be inspected and deleted from the app
        if cache_folder:
            kwargs["cache_folder"] = cache_folder
        self.model = SentenceTransformer(hf_repo or model_name, **kwargs)
        print(f"[+] Model loaded on {providers[0]}")

    def encode_images(self, images: List[Image.Image]) -> np.ndarray:
        embeddings = self.model.encode(
            images,
            batch_size=128,
            show_progress_bar=False,
            convert_to_numpy=True,
        )
        return embeddings

    def encode_text(self, text: str) -> np.ndarray:
        embedding = self.model.encode(
            [text],
            convert_to_numpy=True,
        )
        return embedding[0]

    def encode_texts(self, texts: List[str]) -> np.ndarray:
        return self.model.encode(texts, convert_to_numpy=True)

    @property
    def model_name(self) -> str:
        return self._model_name

    @property
    def embedding_dim(self) -> int:
        # the ONNX backend does not always expose get_sentence_embedding_dimension
        # (it returns None there), which crashed startup with int(None); probe
        # the real output shape once instead
        dim = None
        try:
            dim = self.model.get_sentence_embedding_dimension()
        except Exception:
            dim = None
        if dim:
            return int(dim)
        if self._dim is None:
            self._dim = int(self.encode_text("dimension probe").shape[-1])
        return self._dim
