from __future__ import annotations

import threading
import time
from pathlib import Path

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from modules.config import local_config
from modules.runtime.environment import EnvironmentInstaller, create_router


def test_environment_status_returns_items_and_no_store(monkeypatch):
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)
    app = FastAPI()
    app.include_router(create_router(EnvironmentInstaller()), dependencies=[Depends(local_config.local_only)])

    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 3000))
    resp = client.get("/api/environment/status")
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "no-store"
    data = resp.json()
    by_id = {item["id"]: item for item in data["items"]}
    assert {"ffmpeg", "study", "playwright", "asr_local", "alcedo", "qwen_asr"} <= set(by_id)
    assert all(item["optional"] is True for item in data["items"])
    assert by_id["alcedo"]["installable"] is True


def test_environment_blocks_remote_origin_and_public_demo(monkeypatch):
    app = FastAPI()
    app.include_router(create_router(EnvironmentInstaller()), dependencies=[Depends(local_config.local_only)])

    local = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 3000))
    remote = TestClient(app, base_url="http://localhost", client=("192.0.2.1", 3000))

    monkeypatch.delenv("PUBLIC_DEMO", raising=False)
    assert remote.get("/api/environment/status").status_code == 403
    assert local.get("/api/environment/status", headers={"origin": "https://example.org"}).status_code == 403

    monkeypatch.setenv("PUBLIC_DEMO", "1")
    assert local.get("/api/environment/status").status_code == 403
    assert local.post("/api/environment/install", json={"target": "study"}).status_code == 403


def test_environment_install_runs_allowlisted_target_and_guards_concurrency(monkeypatch):
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)

    gate = threading.Event()
    calls: list[tuple[list[str], Path]] = []

    def fake_runner(cmd: list[str], cwd: Path, on_line):
        calls.append((cmd, cwd))
        on_line("downloading package...")
        gate.wait(timeout=2)
        return 0

    installer = EnvironmentInstaller(runner=fake_runner)
    app = FastAPI()
    app.include_router(create_router(installer), dependencies=[Depends(local_config.local_only)])
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 3000))

    bad = client.post("/api/environment/install", json={"target": "arbitrary-shell"})
    assert bad.status_code == 422

    first = client.post("/api/environment/install", json={"target": "study"})
    assert first.status_code == 202
    assert first.json()["job"]["status"] == "running"
    assert first.json()["job"]["target"] == "study"

    conflict = client.post("/api/environment/install", json={"target": "playwright"})
    assert conflict.status_code == 409

    gate.set()
    for _ in range(40):
        status = client.get("/api/environment/status").json()
        if status["job"] and status["job"]["status"] != "running":
            break
        time.sleep(0.02)

    status = client.get("/api/environment/status").json()
    assert status["job"]["status"] == "complete"
    assert status["job"]["exitCode"] == 0
    assert "downloading package..." in status["job"]["log"]
    assert calls and "--extra" in calls[0][0] and "study" in calls[0][0]
