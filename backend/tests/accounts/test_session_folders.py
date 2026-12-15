"""Tests for custom session folders: migration, CRUD, moving sessions, and owner isolation."""
import sqlite3

import pytest
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.store import SessionStore
from modules.video_source import ResolvedVideo
from tests.accounts.test_visitors import api, session, visitor  # noqa: F401


def _job(root, job_id="s1", title="教程视频"):
    video = ResolvedVideo("bilibili", job_id, f"https://www.bilibili.com/video/{job_id}", title, 60.0, [])
    return FrameJob(job_id, video, None, root, count=1)


def test_migrates_legacy_db_without_folders(tmp_path):
    db_path = tmp_path / "legacy.sqlite3"
    conn = sqlite3.connect(db_path)
    conn.execute("""
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          created REAL NOT NULL,
          updated REAL NOT NULL,
          source TEXT NOT NULL,
          task TEXT NOT NULL DEFAULT '',
          video TEXT NOT NULL,
          slots TEXT NOT NULL
        )
    """)
    conn.commit()
    conn.close()

    store = SessionStore(db_path)
    try:
        cols = {row["name"] for row in store.db.execute("PRAGMA table_info(sessions)")}
        assert "folder_id" in cols
        assert store.list_folders() == []
        folder = store.create_folder("数学笔记")
        assert folder["name"] == "数学笔记"
        assert store.list_folders()[0]["id"] == folder["id"]
    finally:
        store.close()


def test_folder_crud_and_move_preserve_updated(tmp_path, monkeypatch):
    import app

    store = SessionStore(tmp_path / "db.sqlite3")
    j1 = _job(tmp_path / "j1", "s1", "旋转体体积")
    j2 = _job(tmp_path / "j2", "s2", "Blender 入门")
    store.create(j1, "BV1")
    store.create(j2, "BV2")
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "jobs", {"s1": j1, "s2": j2})
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)
    monkeypatch.delenv("SAMPLE_SESSIONS", raising=False)

    try:
        client = TestClient(app.app)
        created = client.post("/api/session-folders", json={"name": "  高数专题  "})
        assert created.status_code == 200
        f1 = created.json()["folder"]
        assert f1["name"] == "高数专题"

        f2 = client.post("/api/session-folders", json={"name": "3D 建模"}).json()["folder"]

        before_updated = {item["id"]: item["updated"] for item in store.list()}
        moved = client.patch("/api/sessions/s1/folder", json={"folder_id": f1["id"]})
        assert moved.status_code == 200
        assert moved.json()["folder_id"] == f1["id"]

        listed = client.get("/api/sessions").json()
        assert [f["id"] for f in listed["folders"]] == [f1["id"], f2["id"]]
        by_id = {item["id"]: item for item in listed["sessions"]}
        assert by_id["s1"]["folder_id"] == f1["id"]
        assert by_id["s2"]["folder_id"] is None
        assert by_id["s1"]["updated"] == before_updated["s1"]

        # Move to another folder, then back to uncategorized.
        assert client.patch("/api/sessions/s1/folder", json={"folder_id": f2["id"]}).status_code == 200
        assert {item["id"]: item["folder_id"] for item in store.list()}["s1"] == f2["id"]

        assert client.patch("/api/sessions/s1/folder", json={"folder_id": None}).status_code == 200
        assert {item["id"]: item["folder_id"] for item in store.list()}["s1"] is None

        # Rename folder, move session back in, then delete folder -> session remains uncategorized.
        renamed = client.patch(f"/api/session-folders/{f2['id']}", json={"name": "几何建模"})
        assert renamed.status_code == 200
        assert renamed.json()["folder"]["name"] == "几何建模"
        assert client.get("/api/session-folders").json()["folders"][1]["name"] == "几何建模"

        assert client.patch("/api/sessions/s2/folder", json={"folder_id": f2["id"]}).status_code == 200
        assert client.delete(f"/api/session-folders/{f2['id']}").status_code == 200
        remaining = {item["id"]: item for item in store.list()}
        assert "s2" in remaining
        assert remaining["s2"]["folder_id"] is None
        assert [f["id"] for f in store.list_folders()] == [f1["id"]]
    finally:
        store.close()


def test_folder_validation_and_error_cases(tmp_path, monkeypatch):
    import app

    store = SessionStore(tmp_path / "db.sqlite3")
    j1 = _job(tmp_path / "j1", "s1", "视频一")
    store.create(j1, "BV1")
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "jobs", {"s1": j1})
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)

    try:
        client = TestClient(app.app)
        assert client.post("/api/session-folders", json={"name": "   "}).status_code == 422
        assert client.post("/api/session-folders", json={"name": "x" * 41}).status_code == 422
        assert client.patch("/api/session-folders/missing", json={"name": "A"}).status_code == 404
        assert client.delete("/api/session-folders/missing").status_code == 404
        assert client.patch("/api/sessions/missing/folder", json={"folder_id": None}).status_code == 404
        assert client.patch("/api/sessions/s1/folder", json={"folder_id": "missing"}).status_code == 404
    finally:
        store.close()


def test_folder_owner_isolation_samples_and_reassign(api, monkeypatch):  # noqa: F811
    app, store = api
    alice, alice_owner = visitor(app)
    bob, bob_owner = visitor(app)
    session(app, store, "s_alice", alice_owner, monkeypatch)
    session(app, store, "s_bob", bob_owner, monkeypatch)
    monkeypatch.setenv("SAMPLE_SESSIONS", "s_alice")

    alice_folder = alice.post("/api/session-folders", json={"name": "Alice 专属"}).json()["folder"]
    assert bob.get("/api/session-folders").json()["folders"] == []
    assert bob.patch(f"/api/session-folders/{alice_folder['id']}", json={"name": "抢注"}).status_code == 404
    assert bob.delete(f"/api/session-folders/{alice_folder['id']}").status_code == 404
    assert bob.patch("/api/sessions/s_bob/folder", json={"folder_id": alice_folder["id"]}).status_code == 404
    # Bob can open sample s_alice, but cannot move it into his folder.
    bob_folder = bob.post("/api/session-folders", json={"name": "Bob 文件夹"}).json()["folder"]
    assert bob.patch("/api/sessions/s_alice/folder", json={"folder_id": bob_folder["id"]}).status_code == 403

    moved = store.reassign(alice_owner, "acct:alice")
    assert moved == 1
    assert [f["id"] for f in store.list_folders(owner="acct:alice")] == [alice_folder["id"]]
    assert store.list_folders(owner=alice_owner) == []


def test_session_list_uses_owner_and_updated_indexes(tmp_path):
    store = SessionStore(tmp_path / "idx.sqlite3")
    try:
        indexes = {row["name"] for row in store.db.execute("PRAGMA index_list(sessions)")}
        assert "sessions_owner_updated" in indexes
        assert "sessions_parent_updated" in indexes

        owner_plan = " ".join(
            str(row["detail"])
            for row in store.db.execute(
                "EXPLAIN QUERY PLAN SELECT id FROM sessions WHERE owner = ? AND parent_id IS NULL ORDER BY updated DESC LIMIT 20",
                ("alice",),
            )
        )
        assert "sessions_owner_updated" in owner_plan
        assert "USE TEMP B-TREE FOR ORDER BY" not in owner_plan

        global_plan = " ".join(
            str(row["detail"])
            for row in store.db.execute(
                "EXPLAIN QUERY PLAN SELECT id FROM sessions WHERE parent_id IS NULL ORDER BY updated DESC LIMIT 20"
            )
        )
        assert "sessions_parent_updated" in global_plan
        assert "USE TEMP B-TREE FOR ORDER BY" not in global_plan
    finally:
        store.close()
