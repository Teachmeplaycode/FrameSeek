"""Only loopback desktop clients may request feedback. No real users or web queries."""
from unittest.mock import AsyncMock, Mock

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

from modules.agent import web
from modules.frames import FrameJob
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo

ROUTE = "/api/study/recommendations"
ATTEMPT = {"topic": "LRU", "accesses": [1, 2, 3, 1], "orders": [[1], [1, 2], [1, 2, 3], [1, 2, 3]]}


@pytest.fixture
def local(monkeypatch, tmp_path):
    import app

    monkeypatch.delenv("PUBLIC_DEMO", raising=False)
    monkeypatch.setenv("LLM_WEB", "on")
    monkeypatch.setattr(app, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(web, "search", AsyncMock(return_value=[]))
    return TestClient(app.app, base_url="http://localhost", client=("127.0.0.1", 3000))


def test_local_recommendation_is_offline_uncached_and_searches_only_the_requested_job(local, tmp_path, monkeypatch):
    import app

    video = ResolvedVideo("local", "fixture", "file:///private/video.mp4", "课堂", 30, [])
    job = FrameJob("lesson-1", video, None, tmp_path / "video", count=1)
    job.transcript = Transcript("done", "", [Segment(3, 6, "LRU 命中后更新访问顺序")])
    app.jobs[job.id] = job
    owner_check = Mock(wraps=app.own_job)
    monkeypatch.setattr(app, "own_job", owner_check)

    response = local.post(ROUTE, json={"attempt": ATTEMPT})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["web_status"] == "off" and response.json()["videos"] == []
    assert response.json()["diagnosis"]["code"] == "missed_refresh"
    owner_check.assert_not_called()

    response = local.post(ROUTE, json={"attempt": ATTEMPT, "session_id": job.id})
    assert response.status_code == 200
    owner_check.assert_called_once_with(job.id)
    [card] = response.json()["videos"]
    assert (card["source"], card["seconds"], card["video_id"]) == ("current", 3, job.id)
    assert card["url"] == "" and "/private/" not in response.text
    web.search.assert_not_called()


@pytest.mark.parametrize("code", [403, 404])
def test_owner_check_is_enforced_before_search(local, monkeypatch, code):
    import app

    guard = Mock(side_effect=HTTPException(code, "unavailable"))
    monkeypatch.setattr(app, "own_job", guard)
    result = local.post(ROUTE, json={"attempt": ATTEMPT, "session_id": "unknown", "allow_web": True})
    assert result.status_code == code
    guard.assert_called_once_with("unknown")
    web.search.assert_not_called()


def test_public_mode_and_remote_clients_cannot_trigger_recommendations(local, monkeypatch):
    import app

    guard = Mock()
    monkeypatch.setattr(app, "own_job", guard)
    request = {"attempt": ATTEMPT, "allow_web": True, "include_library": True, "session_id": "lesson-1"}
    remote = TestClient(app.app, base_url="http://localhost", client=("192.0.2.1", 3000))
    assert remote.post(ROUTE, json=request).status_code == 403
    for headers in [{"host": "example.org"}, {"origin": "https://example.org"}, {"sec-fetch-site": "cross-site"}]:
        assert local.post(ROUTE, json=request, headers=headers).status_code == 403
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    assert local.post(ROUTE, json=request).status_code == 403
    guard.assert_not_called()
    web.search.assert_not_called()


@pytest.mark.parametrize("bad", [
    {"session_id": "../outside"}, {"session_id": "x" * 97}, {"session_id": ""},
    {"platforms": ["unapproved"]}, {"platforms": ["youtube"] * 3},
    {"include_library": "true"}, {"limit": 0}, {"limit": 11}, {"limit": True}, {"allow_web": "true"},
    {"attempt": {"topic": "x" * 121}}, {"attempt": {"topic": "LRU", "accesses": [2 ** 64]}},
    {"attempt": {"topic": "LRU", "orders": [[1, 2]]}}, {"local": [{"video_id": "untrusted"}]},
])
def test_reject_invalid_input_and_injected_evidence_before_search(local, bad):
    assert local.post(ROUTE, json={"attempt": ATTEMPT, "allow_web": True, **bad}).status_code == 422
    web.search.assert_not_called()


def test_explicit_opt_in_uses_catalog_only_and_never_invents_timestamps(local):
    web.search.return_value = [
        web.SearchResult("银行家算法 Work", "https://youtu.be/abCDeF-g123?t=900", "释放"),
        web.SearchResult("银行家算法", "https://youtu.be/abCDeF-g124", "归还"),
    ]
    response = local.post(ROUTE, json={
        "attempt": {"topic": "银行家算法", "mistake": "resource_release", "evidence": "私人笔记内容"},
        "platforms": ["youtube"], "allow_web": True, "limit": 1,
    })
    assert response.status_code == 200
    web.search.assert_awaited_once_with("银行家算法 资源释放 归还 site:youtube.com", limit=5)
    [card] = response.json()["videos"]
    assert card["evidence_type"] == "metadata" and "seconds" not in card
    assert "t=900" not in card["url"]


def test_no_transcript_and_disabled_web_leave_an_offline_follow_up(local, monkeypatch, tmp_path):
    import app

    monkeypatch.setenv("LLM_WEB", "off")
    video = ResolvedVideo("local", "fixture", "", "课堂", 30, [])
    job = FrameJob("lesson-2", video, None, tmp_path / "video", count=1)
    app.jobs[job.id] = job
    result = local.post(ROUTE, json={"attempt": ATTEMPT, "session_id": job.id, "allow_web": True})
    assert result.status_code == 200
    assert result.json()["actions"] == ["open_source", "retry_variant"]
    assert result.json()["videos"] == []
    web.search.assert_not_called()


def test_transcript_index_never_uses_software_updates_for_lru(local, tmp_path):
    import app

    video = ResolvedVideo("local", "fixture", "", "LRU 页面置换", 100, [])
    job = FrameJob("lesson-3", video, None, tmp_path / "video", count=1)
    job.transcript = Transcript("done", "", [
        Segment(1, 4, "先更新软件，刷新一下网页"),
        Segment(50, 54, "LRU 页面置换算法，命中时移动到队尾"),
    ])
    app.jobs[job.id] = job
    response = local.post(ROUTE, json={"attempt": ATTEMPT, "session_id": job.id})
    assert response.status_code == 200
    [card] = response.json()["videos"]
    assert card["seconds"] == 50
    assert "命中" in card["evidence"]
    web.search.assert_not_called()


def test_final_answer_only_requests_more_evidence_without_search(local):
    result = local.post(ROUTE, json={"attempt": {"topic": "LRU", "miss_count": 4}, "allow_web": True})
    assert result.status_code == 200
    assert result.json()["diagnosis"]["code"] == "insufficient"
    assert "ask_follow_up" in result.json()["actions"]
    web.search.assert_not_called()


@pytest.fixture
def saved_video(tmp_path, monkeypatch):
    """Build a real, isolated desktop library. Only the current video stays in memory."""
    import app

    store = app.SessionStore(tmp_path / "library.sqlite3")
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")

    def save(key, text="LRU 命中后移动到队尾", *, owner="", parent=None, images=False):
        video = ResolvedVideo("local", key, "file:///private/" + key, key, 90, [],
                              extra={"kind": "images"} if images else {})
        job = FrameJob(key, video, None, app.DATA_DIR / key, count=1)
        store.create(job, "fixture", owner=owner, parent_id=parent)
        job.transcript = Transcript("done", "", [Segment(8, 12, text)])
        store.save_transcript(job)
        return job

    try:
        yield save
    finally:
        store.close()


def test_recent_library_is_opt_in_and_does_not_promote_jobs_into_the_active_cache(local, saved_video, monkeypatch):
    import app

    current = saved_video("current", "LRU 页面置换")
    app.jobs[current.id] = current
    saved_video("compare", "LRU 与 FIFO 先进先出对比")
    saved_video("order", "LRU 命中要更新访问顺序，移到队尾", parent="compare")
    lookup = Mock(wraps=app.store.list_searchable_sessions)
    monkeypatch.setattr(app.store, "list_searchable_sessions", lookup)
    request = {"attempt": ATTEMPT, "session_id": current.id}
    assert [v["video_id"] for v in local.post(ROUTE, json=request).json()["videos"]] == ["current"]
    no_steps = {"attempt": {"topic": "LRU", "miss_count": 3}, "include_library": True}
    assert local.post(ROUTE, json=no_steps).json()["videos"] == []
    lookup.assert_not_called()

    request["include_library"] = True
    response = local.post(ROUTE, json=request)
    assert response.status_code == 200
    assert [(v["video_id"], v["source"]) for v in response.json()["videos"]] == [
        ("current", "current"), ("order", "library"), ("compare", "library"),
    ]
    assert set(app.jobs) == {"current"}
    assert "/private/" not in response.text
    fifo = local.post(ROUTE, json={"attempt": {**ATTEMPT, "policy": "fifo"}, "include_library": True})
    assert fifo.json()["videos"][0]["video_id"] == "compare"
    web.search.assert_not_called()


def test_recent_library_skips_foreign_roots_foreign_children_images_and_broken_snapshots(local, saved_video):
    import app

    saved_video("good")
    saved_video("foreign", owner="different-account")
    saved_video("attached", parent="foreign")
    saved_video("inconsistent", owner="different-account", parent="good")
    saved_video("still", images=True)
    missing = saved_video("missing").root
    missing.rmdir()
    saved_video("broken")
    with app.store.db:
        app.store.db.execute("UPDATE sessions SET transcript = ? WHERE id = 'broken'", ("{",))
    request = {"attempt": ATTEMPT, "include_library": True}
    response = local.post(ROUTE, json=request)
    assert response.status_code == 200
    assert [v["video_id"] for v in response.json()["videos"]] == ["good"]
    assert not missing.exists()
    assert all(key not in response.text for key in ("foreign", "attached", "inconsistent", "still", "broken"))
    for key in ("foreign", "attached", "inconsistent"):
        assert local.post(ROUTE, json={**request, "session_id": key, "allow_web": True}).status_code == 404
    web.search.assert_not_called()


def test_library_is_bounded_and_searchable_without_current_session(local, saved_video, monkeypatch):
    import app

    for i in range(17):
        saved_video(f"clip-{i}")
    with app.store.db:
        app.store.db.execute("UPDATE sessions SET updated = CAST(substr(id, 6) AS INTEGER)")
    restore = Mock(wraps=app.store.restore)
    monkeypatch.setattr(app.store, "restore", restore)
    request = {"attempt": ATTEMPT, "include_library": True}
    response = local.post(ROUTE, json=request)
    assert response.status_code == 200
    assert [v["video_id"] for v in response.json()["videos"]] == ["clip-16", "clip-15", "clip-14"]
    assert [call.args[0] for call in restore.call_args_list] == [f"clip-{i}" for i in range(16, 4, -1)]


def test_unavailable_library_does_not_hide_current_lecture_or_contact_web(local, saved_video, monkeypatch):
    import app

    app.jobs["current"] = saved_video("current")
    monkeypatch.setattr(app.store, "list_searchable_sessions", Mock(side_effect=OSError("private storage path")))
    response = local.post(ROUTE, json={"attempt": ATTEMPT, "session_id": "current", "include_library": True})
    assert response.status_code == 200
    assert [v["video_id"] for v in response.json()["videos"]] == ["current"]
    assert "private storage path" not in response.text
    web.search.assert_not_called()


def test_ownership_is_rechecked_after_restoring_the_saved_index(local, saved_video, monkeypatch):
    import app

    saved_video("available")
    saved_video("gone")
    restore = app.store.restore

    def restore_and_remove(job_id, *args):
        job = restore(job_id, *args)
        if job_id == "gone":
            app.store.delete(job_id)
        return job

    monkeypatch.setattr(app.store, "restore", restore_and_remove)
    response = local.post(ROUTE, json={"attempt": ATTEMPT, "include_library": True})
    assert response.status_code == 200
    assert [v["video_id"] for v in response.json()["videos"]] == ["available"]
