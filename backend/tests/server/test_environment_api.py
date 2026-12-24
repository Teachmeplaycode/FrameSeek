from __future__ import annotations

import subprocess
import threading
import time
from pathlib import Path

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from modules.config import local_config
from modules.runtime import environment
from modules.runtime.environment import EnvironmentInstaller, create_router
from modules.video_source import alcedo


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


def test_alcedo_old_install_advertises_upgrade_and_accepts_reinstall(monkeypatch, tmp_path):
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)
    monkeypatch.setattr(environment, "settings", lambda: {})
    monkeypatch.setattr(alcedo, "find_binary", lambda: str(tmp_path / "alcedo-0.2.0/alcedo-cli-linux-x64/bin/alcedo"))
    calls = []
    started = threading.Event()

    def runner(cmd, cwd, on_line):
        calls.append(cmd)
        started.set()
        return 0

    app = FastAPI()
    app.include_router(create_router(EnvironmentInstaller(runner=runner)), dependencies=[Depends(local_config.local_only)])
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 3000))
    items = client.get("/api/environment/status").json()["items"]
    item = next(item for item in items if item["id"] == "alcedo")
    assert item["installed"] is True and item["installable"] is True
    assert item["version"] == "0.2.0" and item["latestVersion"] == "0.5.0"
    assert item["updateAvailable"] is True
    assert "0.2.0" in item["purpose"] and "0.5.0" in item["purpose"]
    assert client.post("/api/environment/install", json={"target": "alcedo"}).status_code == 202
    assert started.wait(timeout=2)
    assert calls[0][1:] == ["-m", "modules.runtime.alcedo_installer"]


@pytest.mark.parametrize(("output", "version", "update"), [
    ("alcedo 0.2.0\n", "0.2.0", True),
    ("alcedo 0.5.0", "0.5.0", False),
    ("v0.10.0", "0.10.0", False),
    ("unexpected", None, False),
    (None, None, False),
])
def test_alcedo_external_binary_version_probe(monkeypatch, tmp_path, output, version, update):
    binary = str(tmp_path / "alcedo")
    monkeypatch.setattr(environment, "settings", lambda: {})
    monkeypatch.setattr(alcedo, "find_binary", lambda: binary)

    def probe(cmd, **kwargs):
        assert cmd == [binary, "--version"]
        assert 0 < kwargs["timeout"] <= 2
        if output is None:
            raise subprocess.TimeoutExpired(cmd, kwargs["timeout"])
        return subprocess.CompletedProcess(cmd, 0, stdout=output)

    monkeypatch.setattr(environment.subprocess, "run", probe)
    item = environment._alcedo_item()
    assert item["version"] == version and item["updateAvailable"] is update
    assert item["installed"] is True and item["installable"] is True


@pytest.mark.parametrize("remote", [True, False])
def test_alcedo_remote_or_missing_does_not_probe_version(monkeypatch, remote):
    monkeypatch.setattr(environment, "settings", lambda: {"ALCEDO_URL": "https://example.org" if remote else ""})
    monkeypatch.setattr(alcedo, "find_binary", lambda: pytest.fail("unexpected lookup") if remote else None)
    item = environment._alcedo_item()
    assert item["installed"] is remote and item["installable"] is True
    assert item["version"] is None and item["updateAvailable"] is False
