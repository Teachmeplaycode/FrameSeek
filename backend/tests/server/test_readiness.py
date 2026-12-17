"""Deep health (modules/runtime/readiness.py, /api/health?deep=1) and what a restart would cut off (/api/internal/busy)."""
import os
import sqlite3

import pytest
from fastapi.testclient import TestClient

from modules.runtime import readiness

ok = lambda tool: ""  # noqa: E731 — ffmpeg / ffprobe stand-ins


def test_all_checks_pass_on_a_working_data_directory(tmp_path):
    db = tmp_path / "sessions.sqlite3"
    sqlite3.connect(db).close()
    result = readiness.check(tmp_path, db, tmp_path / "archive" if (tmp_path / "archive").mkdir() is None else None, run=ok)
    assert result["ok"] and set(result["checks"]) == {"data", "database", "archive", "ffmpeg", "ffprobe"}
    assert list(tmp_path.glob(".health-*")) == []  # the probe file is gone


@pytest.mark.skipif(os.geteuid() == 0, reason="root writes anywhere")
def test_a_read_only_data_directory_fails_without_naming_the_path(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    db = data / "sessions.sqlite3"
    sqlite3.connect(db).close()
    data.chmod(0o500)
    db.chmod(0o400)
    try:
        result = readiness.check(data, db, None, run=ok)
    finally:
        data.chmod(0o700)
        db.chmod(0o600)
    assert not result["ok"] and not result["checks"]["data"]["ok"] and not result["checks"]["database"]["ok"]
    assert str(tmp_path) not in str(result)


def test_a_dropped_archive_mount_and_a_broken_ffmpeg_fail(tmp_path):
    db = tmp_path / "s.sqlite3"
    result = readiness.check(tmp_path, db, tmp_path / "not-mounted", run=lambda tool: "exit 1" if tool == "ffmpeg" else "")
    assert result["checks"]["archive"]["ok"] is False and result["checks"]["ffmpeg"] == {"ok": False, "error": "exit 1"}
    assert result["checks"]["ffprobe"]["ok"] and not result["ok"]
    assert readiness.runs("surely-not-a-real-tool-name") == "not installed"


def test_health_reports_the_version_and_keeps_deep_checks_for_the_container_itself(tmp_path, monkeypatch):
    import app

    client = TestClient(app.app)
    plain = client.get("/api/health?deep=1").json()  # from outside: the light answer, nothing deep
    assert plain["ok"] and "version" in plain and "checks" not in plain
    monkeypatch.setattr(app, "from_inside", lambda request: True)
    monkeypatch.setattr(app.readiness, "runs", lambda tool: "not installed" if tool == "ffprobe" else "")
    deep = client.get("/api/health?deep=1")
    assert deep.status_code == 503 and deep.json()["checks"]["ffprobe"] == {"ok": False, "error": "not installed"}


def test_busy_counts_imports_answers_and_background_work_only_from_inside(tmp_path, monkeypatch):
    import app
    from tests.frames.test_replay import job_for

    client = TestClient(app.app)
    assert client.get("/api/internal/busy").status_code == 404
    monkeypatch.setattr(app, "from_inside", lambda request: True)
    assert client.get("/api/internal/busy").json() == {"busy": False, "imports": 0, "answers": 0, "background": 0}
    job = job_for(tmp_path)
    job.running = True
    monkeypatch.setitem(app.jobs, "job1", job)
    monkeypatch.setattr(app, "answering", {"run1"})
    monkeypatch.setattr(app, "steps_building", {"job2"})
    assert client.get("/api/internal/busy").json() == {"busy": True, "imports": 1, "answers": 1, "background": 1}


def test_cloud_catalog_failure_is_reported_without_secrets(tmp_path, monkeypatch):
    monkeypatch.setenv("FRAMESEEK_CATALOG", "postgres")
    monkeypatch.setenv("PGSERVICEFILE", str(tmp_path / "secret-name"))
    result = readiness.check(tmp_path, tmp_path / "db", None, run=ok)
    assert not result["ok"] and not result["checks"]["rds"]["ok"]
    assert "secret-name" not in str(result)
