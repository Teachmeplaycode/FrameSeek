"""Exercise the two production Vite trees without requiring a frontend install."""
import gzip
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import time

import pytest
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[3]
JS = "index-aZ12_-34.js"
BODY = b"console.log(123);\n" * 100


@pytest.fixture
def web(tmp_path, monkeypatch, isolated_app):
    dist = tmp_path / "dist"
    for directory, prefix in ((dist, "/ZhenXun/"), (dist / "study", "./")):
        assets = directory / "assets"
        assets.mkdir(parents=True)
        (assets / JS).write_bytes(BODY)
        (assets / (JS + ".gz")).write_bytes(gzip.compress(BODY))
        (assets / (JS + ".br")).write_bytes(b"brotli fixture for HEAD")
        (directory / "index.html").write_text(
            f'<head><script type="module" src="{prefix}assets/{JS}"></script>'
            f'<link rel="modulepreload" crossorigin href="{prefix}assets/{JS}">'
            f'<link rel="stylesheet" href="{prefix}assets/main-abcd1234.css">'
            '<link rel="icon" href="./logo.svg"></head>')
    (dist / "logo.svg").write_text("<svg/>")
    monkeypatch.setenv("FRAMESEEK_FRONT_DIST", str(dist))
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.delenv("ASSET_ORIGIN", raising=False)
    monkeypatch.delenv("WEB_ASSET_HISTORY", raising=False)

    @isolated_app.app.get("/api/example-stream")
    async def stream():
        return StreamingResponse(iter([b"data: 1\n\n", b"data: 2\n\n"]), media_type="text/event-stream")

    spec = importlib.util.spec_from_file_location("static_test", ROOT / "backend/cloud_app.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, TestClient(module.app)


@pytest.mark.parametrize("directory", ["assets", "study/assets"])
def test_encoded_variants_head_revalidation_and_range(web, directory):
    mod, client = web
    url = f"/{directory}/{JS}"
    br = client.head(url, headers={"Accept-Encoding": "gzip, br"})
    assert br.status_code == 200 and br.content == b""
    assert br.headers["content-encoding"] == "br"
    assert br.headers["content-length"] == str(len(b"brotli fixture for HEAD"))
    assert "javascript" in br.headers["content-type"]
    assert "set-cookie" not in br.headers
    assert br.headers["cache-control"] == mod.IMMUTABLE
    headers = {"Accept-Encoding": "br;q=0.2, gzip;q=0.8"}
    gz = client.get(url, headers=headers)
    assert gz.content == BODY and gz.headers["content-encoding"] == "gzip"
    assert gz.headers["etag"] != br.headers["etag"]
    hit = client.get(url, headers={**headers, "If-None-Match": '"old", W/' + gz.headers["etag"]})
    assert hit.status_code == 304 and hit.content == b""
    assert hit.headers["vary"] == "Accept-Encoding" and hit.headers["etag"] == gz.headers["etag"]
    raw = client.get(url, headers={"Accept-Encoding": "br;q=0,gzip;q=0", "If-None-Match": gz.headers["etag"]})
    assert raw.status_code == 200 and "content-encoding" not in raw.headers
    assert client.head(url, headers={"Accept-Encoding": "*;q=0"}).status_code == 406
    part = client.get(url, headers={**headers, "Range": "bytes=2-9"})
    assert part.status_code == 206 and part.content == BODY[2:10]
    assert part.headers["content-range"] == f"bytes 2-9/{len(BODY)}"
    assert "content-encoding" not in part.headers
    assert client.head(url, headers={"Range": "bytes=-4"}).headers["content-length"] == "4"
    assert client.get(url, headers={"Range": "bytes=99999-"}).status_code == 416


def test_fixed_files_html_missing_and_api_isolation(web):
    mod, client = web
    for url in ("/", "/index.html", "/study/", "/study/index.html", "/some/spa/route"):
        assert "no-store" in client.get(url).headers["cache-control"]
    logo = client.get("/logo.svg")
    assert logo.headers["cache-control"] == mod.SHORT and "content-encoding" not in logo.headers
    assert client.get("/logo.svg", headers={"If-None-Match": logo.headers["etag"]}).status_code == 304
    assert client.get("/logo.svg", headers={"If-Modified-Since": logo.headers["last-modified"]}).status_code == 304
    for url in ("/assets/gone.js", "/study/assets/missing.css", "/brand/gone.webp", "/assets/" + JS + ".br"):
        missing = client.get(url)
        assert missing.status_code == 404 and "no-store" in missing.headers["cache-control"]
    stream = client.get("/api/example-stream")
    assert stream.text == "data: 1\n\ndata: 2\n\n"
    assert "text/event-stream" in stream.headers["content-type"]
    assert "content-encoding" not in stream.headers and "etag" not in stream.headers


def test_history_is_opt_in_and_only_serves_build_files(web, tmp_path, monkeypatch):
    mod, client = web
    assert mod.HISTORY is None
    monkeypatch.setenv("WEB_ASSET_HISTORY", "1")
    history = mod._history_root()
    assert history == mod.DATA_ROOT / "web-assets"
    monkeypatch.setenv("PUBLIC_DEMO", "0")
    assert mod._history_root() is None
    mod.HISTORY = history
    (mod.DIST / "assets/fixed.js").write_text("fixed")
    mod._remember(mod.DIST, history)
    assert not (history / "assets/fixed.js").exists()
    for directory in mod.ASSET_DIRS:
        path = Path(directory) / JS
        assert (history / path).read_bytes() == BODY
        assert (history / directory / (JS + ".br")).is_file()
        (mod.DIST / path).unlink()
        url = "/" + path.as_posix()
        response = client.get(url, headers={"Accept-Encoding": "gzip"})
        assert response.content == BODY and response.headers["content-encoding"] == "gzip"
        (mod.DIST / path).write_bytes(b"current")
        assert client.get(url, headers={"Accept-Encoding": "identity"}).content == b"current"


def test_retention_age_cap_and_failed_write(web, tmp_path, monkeypatch, caplog):
    mod, client = web
    history = tmp_path / "history"
    mod._remember(mod.DIST, history)
    stale = time.time() - 15 * 86400
    for f in history.rglob("*"):
        if f.is_file():
            os.utime(f, (stale, stale))
    shutil.rmtree(mod.DIST / "study/assets")
    mod._remember(mod.DIST, history)
    assert not list((history / "study/assets").iterdir())
    assert (history / "assets" / JS).stat().st_mtime > stale
    monkeypatch.setattr(mod, "MAX_BYTES", len(BODY))
    mod._prune(history, time.time())
    assert not list((history / "assets").iterdir())  # count both sidecars too

    def full(*args, **kwargs):
        raise OSError(28, "disk full")

    monkeypatch.setattr(mod.shutil, "copyfileobj", full)
    mod._remember(mod.DIST, history)
    assert not list((history / "assets").iterdir())
    assert "disk full" in caplog.text
    assert client.get("/").status_code == 200


def test_static_paths_do_not_follow_links(web, tmp_path):
    mod, client = web
    other = tmp_path / "other"
    other.mkdir()
    (other / JS).write_bytes(BODY)
    (mod.DIST / "alias").symlink_to(other, target_is_directory=True)
    (mod.DIST / "assets" / JS).unlink()
    (mod.DIST / "assets" / JS).symlink_to(other / JS)
    mod.HISTORY = tmp_path / "history"
    mod.HISTORY.mkdir()
    (mod.HISTORY / "study").symlink_to(other, target_is_directory=True)
    mod._remember(mod.DIST, mod.HISTORY)
    assert not (other / "assets").exists()
    assert not (mod.HISTORY / "assets" / JS).exists()
    for url in ("/alias/" + JS, "/assets/" + JS, "/%2e%2e/other/" + JS):
        assert client.get(url).status_code == 404


def test_cdn_rewrites_only_built_entries_and_preserves_local_urls(web):
    mod, client = web
    for page, prefix, local in (("/", "", "/ZhenXun/"), ("/study/", "study/", "./")):
        mod.ASSET_ORIGIN = ""
        assert "__frameSeekWorkerURL" not in client.get(page).text
        mod.ASSET_ORIGIN = "https://cdn.example.com/zhenxun"
        response = client.get(page)
        assert response.text.count(f"{mod.ASSET_ORIGIN}/{prefix}assets/") == 3
        assert response.text.count("crossorigin") == 3
        assert f'data-local="{local}assets/{JS}"' in response.text
        assert 'href="./logo.svg"' in response.text and "tag.replaceWith(script)" in response.text
        assert "no-store" in response.headers["cache-control"]
        assert int(client.head(page).headers["content-length"]) == len(response.content)


def test_docker_precompression(tmp_path):
    docker = (ROOT / "deploy/linyi/Dockerfile").read_text()
    assert docker.index("npm ci") < docker.index("npm run build") < docker.index("node scripts/precompress.mjs")
    assert "precompress" not in (ROOT / "front/package.json").read_text()
    if not shutil.which("node"):
        pytest.skip("Node is needed to exercise the Docker build script")
    files = tmp_path / "dist/study/assets"
    files.mkdir(parents=True)
    for ext in ("js", "css", "html", "svg", "json", "wasm", "ttf", "woff2", "png", "mp4"):
        (files / ("a." + ext)).write_bytes(BODY)
    (files / "tiny.js").write_bytes(b"x")
    subprocess.run(["node", ROOT / "front/scripts/precompress.mjs"], cwd=tmp_path, check=True)
    for ext in ("js", "css", "html", "svg", "json", "wasm", "ttf"):
        assert gzip.decompress((files / ("a." + ext + ".gz")).read_bytes()) == BODY
        assert (files / ("a." + ext + ".br")).stat().st_size < len(BODY)
    for name in ("tiny.js", "a.woff2", "a.png", "a.mp4"):
        assert not list(files.glob(name + ".*"))
