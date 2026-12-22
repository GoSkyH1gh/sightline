"""User settings persisted in the DB settings table, with defaults + validation.

Backend-owned settings (indexing/search behavior) live here; pure UI prefs
(theme) stay in the frontend's localStorage. GET /api/settings returns the
merged view so the settings page has a single source of truth.
"""

from typing import Any, Optional

# The three embedding models users can pick from (see /api/hardware for the
# hardware-based recommendation). Sizes are the downloaded weights on disk.
# All options are sentence-transformers repos: they use the 0_CLIPModel/ layout
# that sentence-transformers loads reliably with the ONNX backend. Raw CLIP
# repos (e.g. laion/*) force an on-the-fly ONNX export that is broken with
# the installed transformers 5 / optimum combination, so they are not offered.
MODEL_OPTIONS: list[dict] = [
    {"id": "clip-ViT-B-32", "repo": "sentence-transformers/clip-ViT-B-32", "label": "Fast", "size": "~350 MB",
     "hint": "Good quality and quick on any machine. Best for CPU-only or older PCs."},
    {"id": "clip-ViT-B-16", "repo": "sentence-transformers/clip-ViT-B-16", "label": "Balanced", "size": "~630 MB",
     "hint": "Sharper than the fast model, still a modest download. Good middle ground for most machines."},
    {"id": "clip-ViT-L-14", "repo": "sentence-transformers/clip-ViT-L-14", "label": "Highest quality", "size": "~1.7 GB",
     "hint": "Sharpest results. Fast on a GPU; on CPU it is slow on large folders."},
]


# Persisted when the first-run setup was skipped: no embedding model is
# installed and search/index endpoints answer 409 until one is chosen.
NO_MODEL = ""


def label_for_id(model_id: str) -> str:
    """Human label for a model id (boot progress copy shows labels, not ids)."""
    if model_id == NO_MODEL:
        return "No model"
    for o in MODEL_OPTIONS:
        if o["id"] == model_id:
            return o["label"]
    return model_id


def repo_for_id(model_id: str) -> str:
    for o in MODEL_OPTIONS:
        if o["id"] == model_id:
            return o["repo"]
    raise ValueError("No model selected" if model_id == NO_MODEL else f"Unknown model: {model_id}")

DEVICE_OPTIONS = ["auto", "directml", "cpu"]

DEFAULTS: dict[str, Any] = {
    "ocr_default": True,            # run OCR over images for index jobs that don't say otherwise
    "auto_watch": True,             # automatically watch newly indexed folders for changes
    "search_hybrid_default": True,  # default for the "text match" toggle in search
    "search_top_k": 300,            # default number of search results
    "near_dup_threshold": 0.97,     # cosine threshold for near-duplicate grouping
    "batch_size": 200,              # files per index batch (memory vs. checkpoint frequency)
    "model": NO_MODEL,              # active embedding model ("" = setup skipped, nothing installed yet); switching re-indexes everything; kept stable across option reshuffles
    "device": "auto",               # auto | directml (GPU) | cpu
    "onboarded": False,             # whether the first-run setup flow was completed
}

# key -> (type, range or allowed-values list)
SPEC: dict[str, tuple[str, Any]] = {
    "ocr_default": ("bool", None),
    "auto_watch": ("bool", None),
    "search_hybrid_default": ("bool", None),
    "search_top_k": ("int", (20, 1000)),
    "near_dup_threshold": ("float", (0.5, 0.999)),
    "batch_size": ("int", (16, 1000)),
    "model": ("enum", [NO_MODEL] + [o["id"] for o in MODEL_OPTIONS]),
    "device": ("enum", DEVICE_OPTIONS),
    "onboarded": ("bool", None),
}


# UI-facing names for setting keys — validation errors surface in toasts
_LABELS = {
    "near_dup_threshold": "Near-duplicate sensitivity",
    "batch_size": "Files per batch",
    "search_top_k": "Results per search",
    "model": "Model",
    "device": "Run on",
    "onboarded": "Setup completed",
}


def validate(key: str, value: Any) -> Any:
    label = _LABELS.get(key, key)
    if key not in SPEC:
        raise ValueError(f"{label} is not a known setting")
    typ, rng = SPEC[key]
    if typ == "bool":
        if not isinstance(value, bool):
            raise ValueError(f"{label} must be true or false")
        return value
    if typ == "enum":
        if value not in rng:
            choices = ", ".join("no model" if v == NO_MODEL else str(v) for v in rng)
            raise ValueError(f"{label} must be one of: {choices}")
        return value
    if typ == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError(f"{label} must be a whole number")
    else:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{label} must be a number")
        value = float(value)
    if rng and not (rng[0] <= value <= rng[1]):
        raise ValueError(f"{label} must be between {rng[0]} and {rng[1]}")
    return int(value) if typ == "int" else value


def load_all(db) -> dict[str, Any]:
    out = dict(DEFAULTS)
    for key in DEFAULTS:
        stored = db.get_setting(key)
        if stored is not None:
            try:
                out[key] = validate(key, stored)
            except ValueError:
                pass  # ignore corrupt stored values, keep default
    return out


def save(db, patch: dict[str, Any]) -> dict[str, Any]:
    """Validate and persist a patch; returns the full merged settings."""
    clean = {}
    for key, value in patch.items():
        clean[key] = validate(key, value)
    with db.transaction():
        for key, value in clean.items():
            db.set_setting(key, value, commit=False)
    return load_all(db)
