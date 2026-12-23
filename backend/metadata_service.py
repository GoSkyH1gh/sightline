import os
from pathlib import Path
from PIL import Image
from PIL.ExifTags import TAGS, IFD
from datetime import datetime, timezone
from typing import Optional


def _gps_to_float(value, ref) -> Optional[float]:
    """Convert EXIF GPS rational triplets + reference to decimal degrees."""
    try:
        def _num(x):
            # some writers hand rationals over as (numerator, denominator)
            if isinstance(x, (tuple, list)) and len(x) == 2:
                return float(x[0]) / float(x[1])
            return float(x)
        d, m, s = [_num(x) for x in value]
        deg = d + m / 60.0 + s / 3600.0
        if ref and str(ref).upper().startswith("S") or str(ref).upper().startswith("W"):
            deg = -deg
        return deg
    except Exception:
        return None


class MetadataService:
    @staticmethod
    def extract_metadata(image_path: Path, img=None, orig_size=None) -> dict:
        """Extract file + EXIF metadata: dimensions, date taken, camera, GPS.

        Pass the already-decoded PIL image as `img` to avoid decoding the file
        a second time during indexing. Pass `orig_size` when `img` was
        downscaled for embedding — stored dimensions must describe the file,
        not the worker copy."""

        metadata = {
            "size_bytes": os.path.getsize(image_path),
            "width": None,
            "height": None,
            "date_taken": None,
            "camera_model": None,
            "gps_lat": None,
            "gps_lon": None,
        }

        opened = img is None
        try:
            if opened:
                img = Image.open(image_path)
            metadata["width"] = img.width
            metadata["height"] = img.height
            if orig_size is not None:
                metadata["width"], metadata["height"] = orig_size

            exif = img.getexif()
            for tag_id, value in exif.items():
                tag = TAGS.get(tag_id, tag_id)
                if tag == "DateTimeOriginal":
                    try:
                        dt = datetime.strptime(str(value), "%Y:%m:%d %H:%M:%S")
                        if 1971 <= dt.year <= 2100:
                            metadata["date_taken"] = dt.isoformat()
                        # else: implausible date -> mtime fallback below
                    except ValueError:
                        pass  # garbage EXIF value -> mtime fallback below
                elif tag == "Model":
                    metadata["camera_model"] = str(value)

            try:
                gps = exif.get_ifd(IFD.GPSInfo)
                if gps:
                    lat = _gps_to_float(gps.get(2), gps.get(1))
                    lon = _gps_to_float(gps.get(4), gps.get(3))
                    if lat is not None:
                        metadata["gps_lat"] = lat
                    if lon is not None:
                        metadata["gps_lon"] = lon
            except Exception:
                pass

            if not metadata["date_taken"]:
                mtime = os.path.getmtime(image_path)
                metadata["date_taken"] = datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()

        except Exception as e:
            print(f"Metadata extraction failed for {image_path}: {e}")
        finally:
            if opened and img is not None:
                try:
                    img.close()
                except Exception:
                    pass

        return metadata
