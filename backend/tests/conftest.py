import sys
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from db import Database
from indexer import ImageIndexer
from jobs import JobQueue
from tags import TagClassifier
from testing import FakeModel


def make_image(path: Path, color=(200, 30, 30), text: str = "", size=(120, 90)):
    img = Image.new("RGB", size, color=color)
    if text:
        d = ImageDraw.Draw(img)
        d.text((8, 8), text, fill=(255, 255, 255))
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path)
    return path


@pytest.fixture()
def data_dir(tmp_path):
    return tmp_path / "index_data"


@pytest.fixture()
def db(data_dir):
    d = Database(data_dir / "sightline.db")
    yield d
    d.close()


@pytest.fixture()
def model():
    return FakeModel()


@pytest.fixture()
def indexer(model, db, data_dir):
    # small color-aligned vocabulary so the fake model produces confident tags
    return ImageIndexer(model, db, index_dir=str(data_dir), use_ocr=False,
                        classifier=TagClassifier(model, vocabulary=["red", "blue", "green", "screenshot"]))


@pytest.fixture()
def queue(db):
    q = JobQueue(db)
    yield q
    q.stop()


@pytest.fixture()
def photo_folder(tmp_path):
    folder = tmp_path / "photos"
    make_image(folder / "red1.jpg", color=(220, 30, 30))
    make_image(folder / "red2.jpg", color=(210, 25, 25))       # near-duplicate of red1
    make_image(folder / "blue1.png", color=(30, 30, 220))
    make_image(folder / "green.jpg", color=(30, 180, 30), text="hello world")
    return folder
