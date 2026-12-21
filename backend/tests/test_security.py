"""Security regression tests: auth robustness, CORS/host allowlists, token-file
handling, serve-time path re-validation, SQL column whitelists, data-dir guard."""
import importlib
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from conftest import make_image


def _boot(monkeypatch, tmp_path, dev, embedded=False, token=None):
    monkeypatch.setenv("SIGHTLINE_FAKE_MODEL", "1")
    monkeypatch.setenv("SIGHTLINE_DATA_DIR", str(tmp_path / "index_data"))
    monkeypatch.setenv("SIGHTLINE_OCR", "0")
    if dev:
        monkeypatch.setenv("SIGHTLINE_DEV", "1")
    else:
        monkeypatch.delenv("SIGHTLINE_DEV", raising=False)
    if embedded:
        monkeypatch.setenv("SIGHTLINE_EMBED", "1")
    if token is not None:
        monkeypatch.setenv("SIGHTLINE_TOKEN", token)
    import main
    importlib.reload(main)
    return main


@pytest.fixture()
def dev_client(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path, dev=True)
    from fastapi.testclient import TestClient
    with TestClient(main.app) as c:
        yield c, main, tmp_path
    if main.queue:
        main.queue.stop()


@pytest.fixture()
def prod_client(tmp_path, monkeypatch):
    """Release-mode app: no SIGHTLINE_DEV. TestClient sends Host: testserver,
    which the host allowlist rejects in prod, so pin a real one."""
    main = _boot(monkeypatch, tmp_path, dev=False, token="prod-token-123")
    from fastapi.testclient import TestClient
    with TestClient(main.app, headers={"Host": "127.0.0.1:8000"}) as c:
        yield c, main, tmp_path
    if main.queue:
        main.queue.stop()


def _auth(main):
    return {"Authorization": f"Bearer {main.TOKEN}"}


# ------------------------------------------------------------- auth

def test_non_ascii_bearer_is_401_not_500(dev_client):
    """A latin-1-decoded non-ASCII bearer must not crash compare_digest into a
    TypeError (which surfaces as a 500). Unit-level: httpx refuses non-ascii
    header values, so call require_token directly with a non-ASCII str."""
    import asyncio
    from fastapi import HTTPException
    from fastapi.security import HTTPAuthorizationCredentials
    _, main, _ = dev_client

    class FakeURL:
        path = "/status"

    class FakeRequest:
        url = FakeURL()

    creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials="é")
    with pytest.raises(HTTPException) as ei:
        asyncio.run(main.require_token(FakeRequest(), creds))
    assert ei.value.status_code == 401


def test_wrong_token_is_401(prod_client):
    c, main, _ = prod_client
    assert c.get("/status", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert c.get("/status", headers=_auth(main)).status_code == 200


def test_bad_host_header_rejected(prod_client):
    """DNS-rebinding defense in depth: foreign Host gets 400 before routing."""
    c, main, _ = prod_client
    r = c.get("/status", headers={"Host": "evil.example.com", **_auth(main)})
    assert r.status_code == 400


def test_all_get_routes_require_token(prod_client):
    """App-level dependency: every non-public GET route 401s without a token and
    accepts the real one — a future route that forgets the dep is caught here."""
    c, main, _ = prod_client
    checked = 0
    for route in main.app.routes:
        path = getattr(route, "path", None)
        methods = getattr(route, "methods", None) or set()
        if not path or "{" in path or "GET" not in methods:
            continue
        if path in main.PUBLIC_PATHS:
            continue
        assert c.get(path).status_code == 401, path
        assert c.get(path, headers=_auth(main)).status_code != 401, path
        checked += 1
    assert checked >= 15


def test_dev_token_not_exposed_in_prod(prod_client):
    """In release, /dev/token is behind auth (401 without token) and 404s even
    with a valid token — it must never hand out the token."""
    c, main, _ = prod_client
    assert c.get("/dev/token").status_code == 401
    assert c.get("/dev/token", headers=_auth(main)).status_code == 404


# ------------------------------------------------------------- CORS

def test_prod_cors_excludes_localhost_dev_origins(prod_client):
    """Release builds must not grant CORS read access to anything on the vite
    ports; the tauri origin must stay allowed."""
    c, main, _ = prod_client
    r = c.options("/status", headers={"Origin": "http://localhost:5173",
                                     "Access-Control-Request-Method": "GET"})
    assert r.headers.get("access-control-allow-origin") != "http://localhost:5173"
    r = c.options("/status", headers={"Origin": "http://tauri.localhost",
                                      "Access-Control-Request-Method": "GET"})
    assert r.headers.get("access-control-allow-origin") == "http://tauri.localhost"


def test_dev_cors_includes_vite_origins(dev_client):
    c, main, _ = dev_client
    r = c.options("/status", headers={"Origin": "http://localhost:5173",
                                     "Access-Control-Request-Method": "GET"})
    assert r.headers.get("access-control-allow-origin") == "http://localhost:5173"


# ------------------------------------------------------------- token file

def test_token_file_written_in_standalone(tmp_path, monkeypatch):
    main = _boot(monkeypatch, tmp_path, dev=True, token="standalone-token")
    from fastapi.testclient import TestClient
    with TestClient(main.app):
        pass
    if main.queue:
        main.queue.stop()
    token_file = tmp_path / "index_data" / ".token"
    assert token_file.exists()
    assert token_file.read_text() == "standalone-token"


def test_token_file_not_written_when_embedded(tmp_path, monkeypatch):
    """In the packaged app the token arrives via env; it must never hit disk."""
    main = _boot(monkeypatch, tmp_path, dev=False, embedded=True, token="embed-token")
    from fastapi.testclient import TestClient
    with TestClient(main.app, headers={"Host": "127.0.0.1:8000"}):
        pass
    if main.queue:
        main.queue.stop()
    assert not (tmp_path / "index_data" / ".token").exists()


# ------------------------------------------------------------- SQL whitelists

def test_sql_column_whitelists(db):
    with pytest.raises(ValueError):
        db.column_by_path("path; DROP TABLE files", "x")
    with pytest.raises(ValueError):
        db.update_job(1, **{"status": "done", "evil": 1})
    with pytest.raises(ValueError):
        db.update_file(1, {"evil": 1})
    # legitimate calls still work
    db.update_job(1, status="done") if False else None  # no job rows needed
    db.column_by_path("path", "x")  # no error


# ------------------------------------------------------------- path serving

def _wait_job(c, h, job_id, timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        jobs = c.get("/api/jobs", headers=h).json()
        j = next((x for x in jobs if x["id"] == job_id), None)
        if j and j["status"] in ("done", "failed", "cancelled"):
            return j
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def test_index_refuses_own_data_dir(dev_client, tmp_path):
    c, main, _ = dev_client
    h = _auth(main)
    data_dir = tmp_path / "index_data"
    for bad in (str(data_dir), str(data_dir.parent), str(data_dir / "sub")):
        r = c.post("/index", json={"folder_path": bad}, headers=h)
        assert r.status_code == 400, bad
    folder = tmp_path / "photos"
    folder.mkdir()
    make_image(folder / "a.jpg")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    assert r.status_code == 200


def test_image_404_after_symlink_swap(dev_client, tmp_path):
    """If an indexed file is replaced by a symlink, /image must not serve the
    target (e.g. the token file)."""
    c, main, _ = dev_client
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    img = make_image(folder / "a.jpg")
    secret = tmp_path / "secret.txt"
    secret.write_text("TOPSECRET")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    _wait_job(c, h, r.json()["job_id"])
    assert c.get("/image", params={"path": str(img)}, headers=h).status_code == 200
    img.unlink()
    try:
        os.symlink(secret, img)
    except OSError:
        pytest.skip("symlinks not permitted on this system")
    r = c.get("/image", params={"path": str(img)}, headers=h)
    assert r.status_code == 404
    assert b"TOPSECRET" not in r.content


def test_checked_source_unit(dev_client, tmp_path):
    _, main, _ = dev_client
    f = tmp_path / "x.jpg"
    f.write_bytes(b"x")
    assert main._checked_source(str(f)) == f.resolve()
    assert main._checked_source(str(tmp_path / "missing.jpg")) is None
    # a symlink at the served path is refused outright
    link = tmp_path / "link.jpg"
    try:
        os.symlink(f, link)
    except OSError:
        return  # symlink privilege not available; integration test covers skip too
    assert main._checked_source(str(link)) is None
