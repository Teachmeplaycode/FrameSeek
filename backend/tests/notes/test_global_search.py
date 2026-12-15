"""Tests for global full-text search (SQLite FTS5 messages + saved notes + owner isolation)."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.store import search
from modules.accounts import visitors
from modules.routes import session_routes
from modules.frames import FrameJob
from modules.store.sessions import SessionStore
from modules.video_source import ResolvedVideo


def _make_job(root: Path, session_id: str, title: str) -> FrameJob:
    video = ResolvedVideo(
        platform="bilibili",
        video_id=f"BV{session_id}",
        canonical_url=f"https://www.bilibili.com/video/BV{session_id}",
        title=title,
        duration=180.0,
        streams=[],
        author="主讲老师",
    )
    return FrameJob(session_id, video, None, root, count=0)


def test_fts_search_supports_cjk_short_long_multitoken_special_chars_and_cascade_delete(tmp_path):
    db_path = tmp_path / "sessions.sqlite"
    store = SessionStore(db_path)
    try:
        job_a = _make_job(tmp_path, "sess_a", "操作系统：死锁与调度")
        job_b = _make_job(tmp_path, "sess_b", "药理科普：柚子与药物")
        store.create(job_a, "https://example.test/a")
        store.create(job_b, "https://example.test/b")

        store.add_message("sess_a", "user", "银行家算法如何避免死锁？")
        store.add_message("sess_a", "assistant", "在 [01:15] 讲到银行家算法通过安全性检测避免系统进入不安全状态。")
        store.add_message("sess_a", "assistant", "失败的临时回答包含银行家算法", status="error")
        store.add_message("sess_b", "assistant", "视频在 [00:30] 提到西柚汁会抑制 CYP3A4 酶活性。")

        # 3+ char CJK (FTS5 trigram path)
        hits = search.search_messages(store, "银行家算法")
        assert len(hits) == 2
        assert all(hit["session_id"] == "sess_a" for hit in hits)
        assert any(hit["time"] == 75.0 for hit in hits)

        # 2-char CJK (short token substring path)
        short_hits = search.search_messages(store, "死锁")
        assert len(short_hits) == 1
        assert "死锁" in short_hits[0]["snippet"]

        # Case-insensitive English + multi-token
        en_hits = search.search_messages(store, "cyp3a4 西柚")
        assert len(en_hits) == 1
        assert en_hits[0]["session_id"] == "sess_b"
        assert en_hits[0]["time"] == 30.0

        # FTS5 syntax-breaking punctuation must never raise OperationalError
        assert search.search_messages(store, 'OR "NOT" (foo:bar*) -baz') == []

        # Deleting a session removes its messages from both messages and FTS5 index
        store.delete("sess_a")
        assert search.search_messages(store, "银行家算法") == []
        # Verify FTS5 integrity check passes cleanly after cascade delete
        store.db.execute("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')")
    finally:
        store.close()


def test_fts_backfills_preexisting_database_on_open(tmp_path):
    db_path = tmp_path / "legacy.sqlite"
    # Create a legacy database with sessions + messages but NO messages_fts table yet.
    raw = sqlite3.connect(db_path)
    try:
        raw.executescript(
            """
            CREATE TABLE sessions (
              id TEXT PRIMARY KEY, created REAL NOT NULL, updated REAL NOT NULL,
              source TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', video TEXT NOT NULL,
              slots TEXT NOT NULL, owner TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
              created REAL NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'done', data TEXT NOT NULL DEFAULT '{}'
            );
            """
        )
        video_json = json.dumps({"title": "旧版微积分课程", "author": "王老师", "platform": "local",
                                 "video_id": "v1", "part": 1, "duration": 90})
        raw.execute(
            "INSERT INTO sessions (id, created, updated, source, video, slots) VALUES (?, 1, 2, 'u', ?, '[]')",
            ("legacy1", video_json),
        )
        raw.execute(
            "INSERT INTO messages (session_id, created, role, content, status, data) VALUES ('legacy1', 2, 'assistant', '洛必达法则适用条件详解', 'done', '{}')"
        )
        raw.commit()
    finally:
        raw.close()

    store = SessionStore(db_path)
    try:
        hits = search.search_messages(store, "洛必达法则")
        assert len(hits) == 1
        assert hits[0]["session_id"] == "legacy1"
        assert hits[0]["session_title"] == "旧版微积分课程"
    finally:
        store.close()


def test_global_search_notes_and_strict_multitenant_owner_isolation(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    store = SessionStore(tmp_path / "sessions.sqlite")
    try:
        job_alice = _make_job(data_dir, "alice_sess", "高等数学：多元微分")
        job_bob = _make_job(data_dir, "bob_sess", "线性代数：特征值")
        store.create(job_alice, "https://example.test/alice", owner="alice")
        store.create(job_bob, "https://example.test/bob", owner="bob")

        store.add_message("alice_sess", "assistant", "偏导数与全微分的充分条件在 [02:05] 给出。")
        store.add_message("bob_sess", "assistant", "特征向量与偏导数无关，但这里也提到偏导数用于隔离测试。")

        # Write saved notes + edited board for Alice and Bob
        (data_dir / "alice_sess").mkdir(parents=True, exist_ok=True)
        (data_dir / "alice_sess" / "notes.json").write_text(
            json.dumps({
                "status": "done",
                "note": {
                    "title": "多元微分笔记",
                    "summary": "总结链式法则与方向导数。",
                    "sections": [
                        {
                            "id": "s1",
                            "title": "偏导数几何意义",
                            "start": 125.0,
                            "end": 210.0,
                            "points": ["沿坐标轴切线斜率即为偏导数"],
                            "formulas": [],
                            "examples": [],
                            "keywords": ["偏导数", "梯度"],
                        }
                    ],
                },
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        (data_dir / "alice_sess" / "notes-board.json").write_text(
            json.dumps({
                "blocks": [
                    {"id": "t1", "type": "title", "x": 0, "y": 0, "text": "多元微分笔记", "summary": "总结链式法则与方向导数。"},
                    {"id": "sec-s1", "type": "section", "x": 0, "y": 200, "title": "偏导数几何意义", "start": 125.0, "end": 210.0,
                     "points": ["沿坐标轴切线斜率即为偏导数"], "formulas": [], "examples": [], "keywords": ["偏导数", "梯度"]},
                    {"id": "txt-1", "type": "text", "x": 0, "y": 500, "text": "手写补充：雅可比矩阵用于向量函数求导"},
                ]
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        (data_dir / "bob_sess").mkdir(parents=True, exist_ok=True)
        (data_dir / "bob_sess" / "notes.json").write_text(
            json.dumps({
                "status": "done",
                "note": {
                    "title": "特征值笔记",
                    "summary": "包含偏导数与雅可比矩阵的隔离对照笔记。",
                    "sections": [],
                },
            }, ensure_ascii=False),
            encoding="utf-8",
        )

        # Mount session router and test HTTP GET /api/search under multi-tenant public demo mode
        app = FastAPI()
        app.include_router(session_routes.create_router(
            get_store=lambda: store,
            get_jobs=lambda: {},
            get_data_dir=lambda: data_dir,
            get_job=lambda _id: None,
            find_job=lambda _id: None,
            snapshot=lambda _job: {},
            is_mine=lambda _id: True,
            is_busy=lambda _job: False,
            get_samples=lambda: [],
            get_agent_runs=lambda: None,
            get_chapter_service=lambda: None,
            get_media_retrying=lambda: set(),
            get_answering_sessions=lambda: {},
        ))
        monkeypatch.setattr(visitors, "enabled", lambda: True)
        client = TestClient(app)

        token = visitors.current.set("alice")
        try:
            resp = client.get("/api/search", params={"q": "偏导数"})
            assert resp.status_code == 200
            payload = resp.json()
            assert [m["session_id"] for m in payload["messages"]] == ["alice_sess"]
            assert [n["session_id"] for n in payload["notes"]] == ["alice_sess"]
            assert payload["notes"][0]["section_title"] == "偏导数几何意义"
            assert payload["notes"][0]["time"] == 125.0

            # Free canvas annotation text in notes-board.json is also searchable
            free_resp = client.get("/api/search", params={"q": "雅可比矩阵"})
            assert free_resp.status_code == 200
            assert [n["session_id"] for n in free_resp.json()["notes"]] == ["alice_sess"]
        finally:
            visitors.current.reset(token)

        # Bob only sees Bob's data, never Alice's
        token = visitors.current.set("bob")
        try:
            resp = client.get("/api/search", params={"q": "偏导数"})
            assert resp.status_code == 200
            payload = resp.json()
            assert [m["session_id"] for m in payload["messages"]] == ["bob_sess"]
            assert [n["session_id"] for n in payload["notes"]] == ["bob_sess"]
        finally:
            visitors.current.reset(token)

        # Empty query short-circuits cleanly
        empty_resp = client.get("/api/search", params={"q": "   "})
        assert empty_resp.status_code == 200
        assert empty_resp.json() == {"query": "", "messages": [], "notes": []}
    finally:
        store.close()


def test_search_preserves_child_source_id_and_finds_notes_beyond_200_sessions(tmp_path):
    data_dir = tmp_path / "data"
    store = SessionStore(tmp_path / "sessions.sqlite")
    try:
        # 1. Multi-source conversation: message persisted on root with data.source.id = child_src
        root_job = _make_job(data_dir, "root_conv", "多视频对比主会话")
        child_job = _make_job(data_dir, "child_src", "对比视频 B")
        store.create(root_job, "https://example.test/root")
        store.create(child_job, "https://example.test/child", parent_id="root_conv", source_order=1)
        store.add_message(
            "root_conv",
            "assistant",
            "在 [00:45] 对比视频 B 展示了虚拟内存页表结构。",
            data={"source": {"id": "child_src", "title": "对比视频 B"}, "turn_id": "t1"},
        )

        msg_hits = search.search_messages(store, "虚拟内存页表")
        assert len(msg_hits) == 1
        assert msg_hits[0]["session_id"] == "root_conv"
        assert msg_hits[0]["source_id"] == "child_src"
        assert msg_hits[0]["time"] == 45.0

        # 2. Oldest session beyond 200 newer sessions still has its note discovered
        oldest_job = _make_job(data_dir, "oldest_note_sess", "最早的编译原理课")
        store.create(oldest_job, "https://example.test/oldest")
        (data_dir / "oldest_note_sess").mkdir(parents=True, exist_ok=True)
        (data_dir / "oldest_note_sess" / "notes.json").write_text(
            json.dumps({
                "status": "done",
                "note": {
                    "title": "词法分析笔记",
                    "summary": "有穷自动机与正则表达式等价性证明。",
                    "sections": [],
                },
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        for i in range(205):
            store.create(_make_job(data_dir, f"filler_{i}", f"占位视频 {i}"), f"https://example.test/{i}")

        note_hits = search.search_notes(store, data_dir, "有穷自动机")
        assert [hit["session_id"] for hit in note_hits] == ["oldest_note_sess"]

        # 3. Canvas text annotations beyond 4,000 characters remain fully searchable
        (data_dir / "oldest_note_sess" / "notes-board.json").write_text(
            json.dumps({
                "blocks": [
                    {"id": "txt-long", "type": "text", "x": 0, "y": 100, "text": ("填充文本" * 1200) + " 莱斯定理不可判定性结论"},
                ]
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        long_hits = search.search_notes(store, data_dir, "莱斯定理")
        assert [hit["session_id"] for hit in long_hits] == ["oldest_note_sess"]
        assert "莱斯定理" in long_hits[0]["snippet"]

        # 4. Typed citations ([画面 01:19], [原声 01:13-01:24], [画面文字 01:26]) extract seek start seconds
        assert search.extract_timestamp("见 [画面 01:19] 演示") == 79.0
        assert search.extract_timestamp("听 [原声 01:13-01:24] 讲解") == 73.0
        assert search.extract_timestamp("黑板 [画面文字 01:26] 公式") == 86.0

        # 5. Figure captions and edited mindmap labels are searchable
        (data_dir / "oldest_note_sess" / "notes-board.json").write_text(
            json.dumps({
                "blocks": [
                    {"id": "sec-s1", "type": "section", "x": 0, "y": 100, "title": "语法分析", "start": 60.0, "end": 120.0,
                     "points": ["自顶向下解析"], "formulas": [], "examples": [], "keywords": []},
                    {"id": "fig-1", "type": "figure", "x": 0, "y": 240, "section": "sec-s1", "time": 80.0,
                     "caption": "SLR 状态转移图解", "src": "/f.jpg"},
                    {"id": "mm-1", "type": "mindmap", "x": 0, "y": 500, "tree": {
                        "label": "编译前端",
                        "children": [{"label": "语义属性文法校验"}],
                    }},
                ]
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        fig_hits = search.search_notes(store, data_dir, "SLR 状态转移")
        assert [hit["session_id"] for hit in fig_hits] == ["oldest_note_sess"]
        assert fig_hits[0]["time"] == 60.0
        mm_hits = search.search_notes(store, data_dir, "语义属性文法校验")
        assert [hit["session_id"] for hit in mm_hits] == ["oldest_note_sess"]
        assert "语义属性文法校验" in mm_hits[0]["snippet"]
    finally:
        store.close()
