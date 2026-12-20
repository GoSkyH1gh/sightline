"""Thumbnail generation. Thumbnails are written next to the index as
<thumbs_dir>/<content_hash>.jpg so identical files share one thumbnail."""

from pathlib import Path

from PIL import Image, ImageOps

THUMB_SIZE = 320


def ensure_thumb(image_path: Path, thumbs_dir: Path, content_hash: str, size: int = THUMB_SIZE) -> str:
    """Create (or reuse) a JPEG thumbnail. Returns the thumbnail file name."""
    name = f"{content_hash}.jpg"
    out = thumbs_dir / name
    if out.exists():
        return name
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    tmp = thumbs_dir / f".{content_hash}.tmp.jpg"
    with Image.open(image_path) as img:
        img = ImageOps.exif_transpose(img)
        img = img.convert("RGB")
        img.thumbnail((size, size), Image.Resampling.LANCZOS)
        img.save(tmp, format="JPEG", quality=82, progressive=True, optimize=True)
    tmp.replace(out)
    return name
