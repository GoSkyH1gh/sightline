"""Thumbnail generation. Thumbnails are written next to the index as
<thumbs_dir>/<content_hash>.jpg so identical files share one thumbnail."""

import os
import time
from pathlib import Path

from PIL import Image, ImageOps

THUMB_SIZE = 320


def ensure_thumb(image_path: Path, thumbs_dir: Path, content_hash: str, size: int = THUMB_SIZE, img=None) -> str:
    """Create (or reuse) a JPEG thumbnail. Returns the thumbnail file name.

    Pass the already-decoded PIL image as `img` to avoid decoding twice."""
    name = f"{content_hash}.jpg"
    out = thumbs_dir / name
    if out.exists():
        return name
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    tmp = thumbs_dir / f".{content_hash}.{os.getpid()}-{time.time_ns()}.tmp.jpg"
    if img is None:
        with Image.open(image_path) as opened:
            img = ImageOps.exif_transpose(opened)
            img = img.convert("RGB").copy()
    else:
        img = ImageOps.exif_transpose(img).convert("RGB")
    img.thumbnail((size, size), Image.Resampling.LANCZOS)
    img.save(tmp, format="JPEG", quality=82, progressive=True, optimize=True)
    tmp.replace(out)
    return name
