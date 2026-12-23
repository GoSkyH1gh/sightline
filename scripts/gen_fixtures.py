#!/usr/bin/env python3
"""Generate synthetic fixture images for UI tests (scripts/gen_fixtures.py).

Never uses personal photos: every image is drawn here, deterministically
(seed 42). Output goes to frontend/tests/fixtures/ (gitignored) together with
manifest.json, which the Playwright mock backend (frontend/tests/ui/mockApi.ts)
reads to serve /api/files, /search, /api/thumb, /image etc.

Sets:
  photos/       48 varied photos across several months (some with GPS EXIF-ish
                fields in the manifest), including exact duplicate copies
  screenshots/  24 wide screenshots with drawn text (OCR-mock candidates)
  wide/ tall/   a 6000x400 panorama and a 400x6000 tall capture
  corrupt/      garbage bytes, a truncated PNG, a text file with .jpg ext
  placeholder.jpg  one tiny image the mock serves for synthesized "huge" rows
  --huge N      additionally generate N tiny real images under huge/

Usage: python3 scripts/gen_fixtures.py [--out frontend/tests/fixtures] [--huge 3000]
"""

import argparse
import hashlib
import json
import random
import struct
import zlib
from datetime import datetime, timedelta
from pathlib import Path

try:
    from PIL import Image, ImageDraw
except ImportError:  # pragma: no cover
    raise SystemExit("Pillow is required: pip install pillow (or use the backend venv)")

SEED = 42

SCENES = [
    ("beach", (66, 133, 190), (240, 220, 150)),
    ("forest", (40, 110, 60), (120, 170, 90)),
    ("city", (70, 70, 90), (200, 200, 210)),
    ("sunset", (200, 90, 60), (250, 200, 90)),
    ("snow", (220, 225, 235), (160, 180, 200)),
    ("desert", (210, 180, 120), (170, 130, 80)),
]


def draw_photo(path: Path, w: int, h: int, seed: int, label: str) -> bytes:
    rng = random.Random(seed)
    _name, sky, ground = SCENES[rng.randrange(len(SCENES))]
    img = Image.new("RGB", (w, h))
    d = ImageDraw.Draw(img)
    horizon = int(h * rng.uniform(0.35, 0.65))
    d.rectangle([0, 0, w, horizon], fill=sky)
    d.rectangle([0, horizon, w, h], fill=ground)
    for _ in range(rng.randint(3, 10)):
        x, y = rng.randint(0, w), rng.randint(0, h)
        r = rng.randint(max(2, min(w, h) // 30), max(4, min(w, h) // 8))
        c = (rng.randint(0, 255), rng.randint(0, 255), rng.randint(0, 255))
        d.ellipse([x - r, y - r, x + r, y + r], fill=c)
    d.text((8, 8), label, fill=(255, 255, 255))
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "JPEG", quality=82)
    return path.read_bytes()


def draw_screenshot(path: Path, seed: int, label: str, text: str) -> bytes:
    rng = random.Random(seed)
    w, h = rng.choice([(1280, 800), (1440, 900), (1920, 1080), (1366, 768)])
    img = Image.new("RGB", (w, h), (245, 246, 248))
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, w, 44], fill=(60, 64, 72))
    d.rectangle([24, 70, w - 24, 70 + rng.randint(120, 300)], outline=(180, 184, 190), width=2)
    d.text((32, 16), label, fill=(255, 255, 255))
    for i, line in enumerate(text.split("\n")):
        d.text((40, 84 + i * 18), line, fill=(30, 32, 36))
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "PNG")
    return path.read_bytes()


def png_bytes(w: int, h: int, color: tuple) -> bytes:
    """Minimal valid PNG without PIL (used for the placeholder)."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    row = b"\x00" + bytes(color) * w
    raw = row * h
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "frontend" / "tests" / "fixtures"))
    ap.add_argument("--huge", type=int, default=0, help="also generate N tiny images under huge/")
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    rng = random.Random(SEED)

    manifest: list[dict] = []

    def add(rel: str, data: bytes, *, folder: str, w: int, h: int, date: str, gps=None, kind="image", corrupt=False, ocr=None):
        p = out / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        manifest.append({
            "path": f"/fixtures/{rel}",
            "file": rel,
            "folder": folder,
            "width": w,
            "height": h,
            "date_taken": date,
            "indexed_at": date,
            "gps_lat": gps[0] if gps else None,
            "gps_lon": gps[1] if gps else None,
            "kind": kind,
            "corrupt": corrupt,
            "ocr": ocr,
            "hash": hashlib.sha1(data).hexdigest(),
            "size_bytes": len(data),
            "mtime": 1760000000,
        })

    base = datetime(2025, 7, 3, 9, 15, 0)
    folders = {
        "photos": "/fixtures/photos",
        "screenshots": "/fixtures/screenshots",
        "wide": "/fixtures/wide",
        "tall": "/fixtures/tall",
        "corrupt": "/fixtures/corrupt",
    }
    gps_pool = [(52.5200, 13.4050), (48.8566, 2.3522), (40.7128, -74.0060), (35.6762, 139.6503)]

    # 48 photos, dates spread over ~6 months, varied aspect ratios
    sizes = [(800, 600), (600, 800), (1024, 768), (1200, 900), (640, 480), (900, 1200), (1440, 1080)]
    for i in range(48):
        w, h = sizes[i % len(sizes)]
        rel = f"photos/photo_{i:04d}.jpg"
        label = f"fixture photo {i}"
        data = draw_photo(out / rel, w, h, SEED + i, label)
        date = (base + timedelta(days=rng.randint(0, 180), hours=rng.randint(0, 23))).isoformat()
        gps = gps_pool[i % len(gps_pool)] if i % 4 == 0 else None
        add(rel, data, folder=folders["photos"], w=w, h=h, date=date, gps=gps)

    # 3 exact duplicates of photo_0000 (same bytes, different names)
    dup_data = (out / "photos/photo_0000.jpg").read_bytes()
    for j in range(3):
        rel = f"photos/copy_{j}.jpg"
        date = (base + timedelta(days=200 + j)).isoformat()
        add(rel, dup_data, folder=folders["photos"], w=800, h=600, date=date)

    # 24 screenshots with drawn text
    texts = [
        "Quarterly report\nRevenue up 12%\nQ3 summary",
        "meeting notes\nstandup at 9:30\nbring laptop",
        "error trace\nNullPointerException at line 42\nstack follows",
        "shopping list\nmilk, eggs, bread\nand coffee",
    ]
    for i in range(24):
        rel = f"screenshots/shot_{i:04d}.png"
        text = texts[i % len(texts)] + f"\nshot {i}"
        data = draw_screenshot(out / rel, SEED + 1000 + i, f"screenshot {i}", text)
        w, h = (1280, 800)
        # read back real size
        with Image.open(out / rel) as im:
            w, h = im.size
        date = (base + timedelta(days=rng.randint(0, 170), hours=rng.randint(0, 23))).isoformat()
        add(rel, data, folder=folders["screenshots"], w=w, h=h, date=date, ocr=text)

    # very wide and very tall
    wide_rel = "wide/panorama.jpg"
    wide_data = draw_photo(out / wide_rel, 6000, 400, SEED + 5000, "wide panorama fixture")
    add(wide_rel, wide_data, folder=folders["wide"], w=6000, h=400,
        date=(base + timedelta(days=30)).isoformat())
    tall_rel = "tall/scroll.png"
    tall = Image.new("RGB", (400, 6000), (30, 60, 120))
    td = ImageDraw.Draw(tall)
    for y in range(0, 6000, 120):
        td.rectangle([0, y, 400, y + 60], fill=(rng.randint(0, 255), rng.randint(0, 255), rng.randint(0, 255)))
    td.text((10, 10), "tall fixture", fill=(255, 255, 255))
    out.joinpath(tall_rel).parent.mkdir(parents=True, exist_ok=True)
    tall.save(out / tall_rel, "PNG")
    add(tall_rel, (out / tall_rel).read_bytes(), folder=folders["tall"], w=400, h=6000,
        date=(base + timedelta(days=45)).isoformat())

    # corrupt files
    add("corrupt/broken.jpg", bytes(rng.randrange(256) for _ in range(2048)),
        folder=folders["corrupt"], w=0, h=0, date=(base + timedelta(days=60)).isoformat(), corrupt=True)
    real_png = png_bytes(64, 48, (10, 120, 200))
    add("corrupt/truncated.png", real_png[:120],
        folder=folders["corrupt"], w=64, h=48, date=(base + timedelta(days=61)).isoformat(), corrupt=True)
    add("corrupt/not_image.jpg", b"this is plain text, not an image at all\n" * 8,
        folder=folders["corrupt"], w=0, h=0, date=(base + timedelta(days=62)).isoformat(), corrupt=True)

    # shared placeholder for synthesized huge-library rows
    (out / "placeholder.jpg").write_bytes(jpeg_placeholder())

    if args.huge:
        for i in range(args.huge):
            rel = f"huge/h{i:05d}.jpg"
            data = draw_photo(out / rel, 96, 72, SEED + 90000 + i, f"h{i}")
            add(rel, data, folder="/fixtures/huge", w=96, h=72,
                date=(base + timedelta(days=rng.randint(0, 180))).isoformat())

    (out / "manifest.json").write_text(json.dumps({"fixtures": manifest}, indent=1))
    print(f"generated {len(manifest)} fixtures in {out}")


def jpeg_placeholder() -> bytes:
    img = Image.new("RGB", (96, 72), (90, 90, 100))
    d = ImageDraw.Draw(img)
    d.rectangle([8, 8, 88, 64], outline=(200, 200, 210), width=2)
    d.text((14, 30), "fixture", fill=(230, 230, 235))
    import io
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=70)
    return buf.getvalue()


if __name__ == "__main__":
    main()
