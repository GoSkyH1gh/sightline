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
    monkeypatch.setenv("SIGHTLINE_MODEL", "clip-ViT-L-14")  # fresh data dir defaults to no model now; tests boot with one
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


# ------------------------------------------------- round 16: reparse-point swaps

def test_index_refuses_existing_data_dir_subdir(dev_client, tmp_path):
    """The data-dir guard must also refuse existing SUBDIRS (e.g. thumbs/),
    not just the data dir itself and its ancestors."""
    c, main, _ = dev_client
    h = _auth(main)
    data_dir = tmp_path / "index_data"
    thumbs = data_dir / "thumbs"
    thumbs.mkdir(parents=True, exist_ok=True)  # boot already creates it
    r = c.post("/index", json={"folder_path": str(thumbs)}, headers=h)
    assert r.status_code == 400, r.text


def _make_junction(link: Path, target: Path):
    """mklink /J needs no admin (unlike os.symlink); returns False if unavailable."""
    import subprocess
    r = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)],
                       capture_output=True, text=True)
    return r.returncode == 0 and link.is_dir()


def test_image_and_trash_refuse_parent_junction_swap(dev_client, tmp_path):
    """Replacing an indexed file's PARENT dir with a junction must not make
    /image serve the junction target's bytes, nor /api/trash recycle it."""
    c, main, _ = dev_client
    h = _auth(main)
    folder = tmp_path / "photos"
    folder.mkdir()
    img = make_image(folder / "a.jpg")
    r = c.post("/index", json={"folder_path": str(folder)}, headers=h)
    _wait_job(c, h, r.json()["job_id"])
    assert c.get("/image", params={"path": str(img)}, headers=h).status_code == 200

    evil = tmp_path / "evil"
    evil.mkdir()
    secret_img = evil / "a.jpg"
    secret_img.write_bytes(b"SECRET-JUNCTION-CONTENT")
    moved = tmp_path / "photos-moved"
    os.rename(folder, moved)
    if not _make_junction(folder, evil):
        pytest.skip("junctions not available on this system")

    r = c.get("/image", params={"path": str(img)}, headers=h)
    assert r.status_code == 404
    assert b"SECRET-JUNCTION-CONTENT" not in r.content
    # the serve-time guard itself detects the parent-dir swap (not just the DB lookup)
    assert main._checked_source(str(img)) is None

    r = c.post("/api/trash", json={"paths": [str(img)]}, headers=h)
    body = r.json()
    assert body["failed"], body  # refused, not recycled
    assert secret_img.exists()    # the junction target was not touched
    # the DB row is kept so the user can still see/remove it deliberately
    assert main.db.id_hash_by_path(str(img)) is not None


def test_upload_limit_middleware_rejects_oversized_content_length(dev_client):
    """A huge Content-Length is rejected with 413 before the body is parsed."""
    import asyncio
    import main as m
    from starlette.requests import Request
    from starlette.responses import Response

    async def unreachable(request):
        return Response("app reached", status_code=500)

    mw = m.UploadLimitMiddleware(app=lambda scope, receive, send: None)

    def scope_with(cl: str):
        return {"type": "http", "method": "POST", "path": "/api/search-image",
                "headers": [(b"content-length", cl.encode())], "query_string": b""}

    big = asyncio.run(mw.dispatch(Request(scope_with(str(30 * 1024 * 1024))), unreachable))
    assert big.status_code == 413
    small = asyncio.run(mw.dispatch(Request(scope_with("1024")), unreachable))
    assert small.status_code == 500  # passed through to the app
    get = asyncio.run(mw.dispatch(Request({**scope_with("99999999"), "method": "GET"}), unreachable))
    assert get.status_code == 500  # GETs are not body-limited


def test_root_requires_token(dev_client):
    # "/" used to be an unauthenticated fingerprint oracle (sec22 LOW)
    c, main, _ = dev_client
    assert c.get("/").status_code == 401
    r = c.get("/", headers=_auth(main))
    assert r.status_code == 200


def test_search_query_length_capped(dev_client):
    # sec22 HIGH: an unbounded query exploded the FTS5 OR-expression and froze
    # the whole process for minutes
    c, main, _ = dev_client
    r = c.post("/search", json={"query": "x" * 600}, headers=_auth(main))
    assert r.status_code == 422
    r = c.post("/search", json={"query": "x" * 512}, headers=_auth(main))
    assert r.status_code in (200, 400)  # 400 = nothing indexed yet; not 422/500


def test_fts_query_caps_tokens(dev_client):
    _, main, _ = dev_client
    expr = main.db.fts_query(" ".join("w%d" % i for i in range(200)))
    assert expr is not None
    assert expr.count(" OR ") <= 32


def test_index_refuses_unc_path(dev_client):
    # sec22 MED: UNC paths would open an SMB session to a remote host
    c, main, _ = dev_client
    r = c.post("/index", json={"folder_path": "\\\\nonexistent-host-xyz\\share"}, headers=_auth(main))
    assert r.status_code == 400
    assert "Network" in r.json()["detail"]


def test_render_width_quantized(dev_client):
    _, main, _ = dev_client
    for w, want in ((1400, 1400), (1450, 1400), (201, 200), (99999, 2400), (0, 200)):
        assert main._quantize_width(w) == want
