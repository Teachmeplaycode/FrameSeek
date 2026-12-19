"""Exercise the release on loopback in an isolated directory, including a process restart."""
import base64
from contextlib import contextmanager
import os
from pathlib import Path
import platform
import secrets
import socket
import subprocess
import sys
import tempfile
import time

import httpx

BACKEND = Path(__file__).resolve().parents[2] / "backend"


@contextmanager
def server(root):
    """Never register a test account on an existing service or use the deployment's data."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {
        "HOME": str(root), "PATH": os.environ["PATH"], "PUBLIC_DEMO": "1",
        "GONGJING_DATA_DIR": str(root / "data"), "GONGJING_CONFIG_DIR": str(root / "config"),
        "REVIEW_RUNTIME_ROOT": str(root / "study"), "PYTHONDONTWRITEBYTECODE": "1",
        "APP_VERSION": "smoke-" + secrets.token_hex(12),
        "PUBLIC_PLATFORMS": "local", "ASR_BACKEND": "off", "VISION_MODE": "off",
        "DECISION": "off", "BROWSER": "off", "HF_HUB_OFFLINE": "1",
    }
    if dist := os.environ.get("FRAMESEEK_FRONT_DIST"):
        env["FRAMESEEK_FRONT_DIST"] = str(Path(dist).resolve())
    command = [sys.executable, "-m", "uvicorn", "cloud_app:app", "--host", "127.0.0.1",
               "--port", str(port), "--no-access-log", "--log-level", "warning"]
    url = f"http://127.0.0.1:{port}"
    proc = subprocess.Popen(command, env=env, cwd=BACKEND)
    try:
        with httpx.Client(base_url=url, trust_env=False) as check:
            for _ in range(300):
                if proc.poll() is not None:
                    raise RuntimeError("Startup failed")
                try:
                    health = check.get("/api/health").raise_for_status().json()
                    if not health["ok"] or not health["public"] or health["version"] != env["APP_VERSION"]:
                        raise RuntimeError("Unexpected instance")
                    if health["model"] or health["vision"]:
                        raise RuntimeError("Unexpected model in isolated service")
                    break
                except httpx.ConnectError:
                    time.sleep(0.1)
            else:
                raise RuntimeError("Startup timed out")
        yield url
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise


def call(client, method, *args, status=200):
    response = client.post("/api/library/" + method, json={"args": args})
    assert response.status_code == status, (method, response.status_code)
    assert "no-store" in response.headers["Cache-Control"]
    return response.json()


def auth(client, action, credentials):
    client.post("/api/auth/" + action, json=credentials).raise_for_status()
    health = client.get("/api/health").raise_for_status().json()
    assert health["library_enabled"]
    client.headers["X-Study-Scope"] = health["study_scope"]


def verify():
    if not __debug__:
        raise RuntimeError("Run with Python assertions enabled")
    print(platform.system(), platform.machine(), platform.python_version(), flush=True)
    first = {"name": "合成甲", "password": secrets.token_urlsafe(16)}
    second = {"name": "合成乙", "password": secrets.token_urlsafe(16)}
    title = "同名.md"
    with tempfile.TemporaryDirectory(prefix="frameseek-notes-") as temp:
        root = Path(temp)
        with (server(root) as url, httpx.Client(base_url=url, trust_env=False) as a,
              httpx.Client(base_url=url, trust_env=False) as b):
            call(a, "listRoots", status=401)
            auth(a, "register", first)
            auth(b, "register", second)
            ra = call(a, "pickRoots", "笔记")[0]["id"]
            rb = call(b, "pickRoots", "笔记")[0]["id"]
            assert ra != rb
            for client, rid, text in ((a, ra, "小鸟张口"), (b, rb, "不同内容")):
                call(client, "create", rid, title)
                doc = call(client, "read", rid, title)
                guard = call(client, "list", rid)[0]["guard"]
                call(client, "save", rid, title, text, doc["revision"])
                call(client, "save", rid, title, "过期", doc["revision"], status=409)
                call(client, "trash", rid, title, guard, status=409)
                old = call(client, "readById", rid, doc["documentId"], doc["revision"])
                assert old["text"] == ""
            call(b, "read", ra, title, status=404)
            assert call(b, "search", "小鸟") == []
            print("PASS account isolation, version conflict, stale deletion, historical read")
            svg = base64.b64encode(b'<svg xmlns="http://www.w3.org/2000/svg"><circle r="7"/></svg>').decode()
            call(a, "importFile", ra, "图标.svg", svg)
            call(b, "readAsset", ra, "图标.svg", status=404)
        with server(root) as url, httpx.Client(base_url=url, trust_env=False) as a:
            auth(a, "login", first)
            assert call(a, "read", ra, title)["text"] == "小鸟张口"
            assert call(a, "readAsset", ra, "图标.svg")["base64"] == svg
            print("PASS process restart, re-login, note and attachment bytes")
    print("PASS temporary accounts and database removed")


if __name__ == "__main__":
    verify()
