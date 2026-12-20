"""Deterministic fake embedding model for tests (no model download needed).

Images are embedded as a normalized color histogram, so visually similar
images land close together. Text is embedded by hashing words into the same
space, so a query containing words associated with a color matches images
of that color.
"""

import hashlib
import re
from typing import List

import numpy as np
from PIL import Image

from models import EmbeddingModel

DIM = 64

# map color words to histogram bins so text queries can match colors
COLOR_BINS = {
    "red": 0, "green": 1, "blue": 2, "yellow": 3, "orange": 4,
    "purple": 5, "black": 6, "white": 7, "gray": 8, "grey": 8, "pink": 9,
}


def _norm(v: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(v)
    return v / n if n > 0 else v


class FakeModel(EmbeddingModel):
    def __init__(self, dim: int = DIM, name: str = "fake-color-64"):
        self._dim = dim
        self._name = name
        self._text_cache: dict[str, np.ndarray] = {}

    def _image_vector(self, img: Image.Image) -> np.ndarray:
        small = img.resize((8, 8)).convert("RGB")
        arr = np.asarray(small, dtype=np.float32) / 255.0
        vec = np.zeros(self._dim, dtype=np.float32)
        for y in range(8):
            for x in range(8):
                r, g, b = arr[y, x]
                # spread each pixel across the color bins + position bins
                for bin_idx, weight in ((0, r), (1, g), (2, b), (6, 1 - max(r, g, b)),
                                         (7, min(r, g, b))):
                    vec[bin_idx] += weight
                vec[16 + (y * 8 + x) % (self._dim - 16)] += 0.05
        return _norm(vec)

    def encode_images(self, images: List[Image.Image]) -> np.ndarray:
        return np.stack([self._image_vector(i) for i in images])

    def encode_text(self, text: str) -> np.ndarray:
        if text in self._text_cache:
            return self._text_cache[text]
        vec = np.zeros(self._dim, dtype=np.float32)
        words = re.findall(r"[a-z]+", text.lower())
        for w in words:
            if w in COLOR_BINS:
                vec[COLOR_BINS[w]] += 2.0
            h = hashlib.blake2b(w.encode(), digest_size=4).digest()
            vec[16 + int.from_bytes(h, "little") % (self._dim - 16)] += 1.0
        if not words:
            vec[0] = 0.001
        out = _norm(vec)
        self._text_cache[text] = out
        return out

    @property
    def model_name(self) -> str:
        return self._name

    @property
    def embedding_dim(self) -> int:
        return self._dim
