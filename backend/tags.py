"""Zero-shot auto-tagging with CLIP.

A fixed vocabulary of scenes/objects/activities is embedded once at startup;
each indexed image gets the top tags whose text embedding is close to the
image embedding. Everything runs locally.
"""

import numpy as np

TAG_VOCABULARY = [
    # scenes / settings
    "landscape", "cityscape", "beach", "mountain", "forest", "desert", "snow",
    "sunset", "sunrise", "night sky", "indoor", "street", "building", "architecture",
    "garden", "park", "office", "kitchen", "bedroom", "classroom", "concert",
    "stadium", "airport", "train station", "restaurant", "cafe", "bar",
    # subjects
    "person", "portrait", "group of people", "child", "baby", "dog", "cat",
    "bird", "wildlife", "horse", "food", "drink", "car", "bicycle", "airplane",
    "boat", "train", "computer", "phone", "book", "painting", "drawing",
    # documents / screens
    "screenshot", "document", "whiteboard", "chart", "graph", "diagram",
    "receipt", "invoice", "letter", "newspaper", "magazine", "presentation slide",
    "code on screen", "map", "menu",
    # activities / qualities
    "selfie", "travel", "vacation", "party", "wedding", "birthday", "sports",
    "hiking", "swimming", "cooking", "shopping", "working", "meeting",
    "text", "handwritten note", "close-up", "aerial view", "black and white",
    "macro", "panorama",
]

TOP_K = 5
MIN_SCORE = 0.24


class TagClassifier:
    def __init__(self, model, vocabulary: list[str] = TAG_VOCABULARY):
        self.model = model
        self.vocabulary = vocabulary
        import faiss
        embs = model.encode_texts(vocabulary)
        embs = np.asarray(embs, dtype=np.float32)
        faiss.normalize_L2(embs)
        self.tag_embs = embs

    def classify(self, image_embeddings: np.ndarray, top_k: int = TOP_K,
                 min_score: float = MIN_SCORE) -> list[list[tuple[str, float]]]:
        """image_embeddings: (n, dim) normalized. Returns per-image [(tag, score)]."""
        import faiss
        embs = np.asarray(image_embeddings, dtype=np.float32)
        faiss.normalize_L2(embs)
        sims = embs @ self.tag_embs.T  # (n, num_tags)
        out = []
        for row in sims:
            order = np.argsort(-row)[: top_k * 3]
            tags = [(self.vocabulary[i], float(row[i])) for i in order if row[i] >= min_score]
            out.append(tags[:top_k])
        return out
