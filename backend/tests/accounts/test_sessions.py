import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.store import SessionStore
from modules.video_source import Part, ResolvedVideo, Stream


def make_job(root, statuses):
    v = ResolvedVideo("bilibili", "BV1", "https://www.bilibili.com/video/BV1", "标题", 60.0, [Stream("https://a", {}, "s")],
                      part=2, parts=[Part(1, "P1", 30), Part(2, "P2", 60)], author="UP", extra={"bvid": "BV1", "cid": 7})
    job = FrameJob("s1", v, None, root, count=len(statuses))
    for slot, status in zip(job.slots, statuses):
        slot.status = status
        if status == "ok":
            job.frame_path(slot.index).write_bytes(b"jpg")
    return job


def test_create_list_and_restore(tmp_path):
    store = SessionStore(tmp_path / "db.sqlite3")
    job = make_job(tmp_path / "jobs" / "s1", ["ok", "pending", "missing", "ok"])
    job.slots[2].reason = "timeout"
    store.create(job, "BV1 分享文本", "讲了什么")
    store.save_slots(job)

    [item] = store.list()
    assert item["title"] == "标题" and item["frames_ok"] == 2 and item["frames_total"] == 4 and item["questions"] == 0

    job.frame_path(3).unlink()  # a frame file lost on disk
    restored = store.restore("s1", None, tmp_path / "jobs" / "s1")
    assert restored.restored and restored.video.streams == []
    assert restored.video.extra == {"bvid": "BV1", "cid": 7} and restored.video.parts[1].title == "P2"
    assert [(s.status, s.reason) for s in restored.slots] == [
        ("ok", ""), ("missing", "interrupted"), ("missing", "timeout"), ("missing", "interrupted")]
    assert store.get("s1")["task"] == "讲了什么"
    assert store.restore("nope", None, tmp_path / "x") is None


def test_messages_and_history(tmp_path):
    store = SessionStore(tmp_path / "db.sqlite3")
    store.create(make_job(tmp_path / "s1", ["ok"]), "BV1")
    for i in range(6):
        store.add_message("s1", "user", f"问{i}", data={"frames": [0]})
        status = "error" if i == 5 else "done"
        store.add_message("s1", "assistant", f"答{i}", status=status, data={"events": [{"type": "run.completed"}]})
    store.add_message("s1", "user", "没有回答的问题")

    messages = store.messages("s1")
    assert len(messages) == 13 and messages[0]["frames"] == [0] and messages[1]["events"][0]["type"] == "run.completed"
    history = store.history("s1", turns=2)
    assert [m["content"] for m in history] == ["问3", "答3", "问4", "答4"]  # failed answer 5 skipped
    assert store.list()[0]["questions"] == 7 and store.list()[0]["last_question"] == "没有回答的问题"

    store.delete("s1")
    assert store.messages("s1") == [] and store.list() == []


def test_stopping_an_active_answer_closes_the_stream_and_saves_findings(tmp_path, monkeypatch):
    import app
    from modules.agent import active_run

    job = make_job(tmp_path / "s1", ["ok"])
    store = SessionStore(tmp_path / "db.sqlite3")
    store.create(job, "fixture")
    closed = False

    async def fake_active(*args, **kwargs):
        nonlocal closed
        try:
            yield {"type": "assistant.observation.delta", "id": "first", "delta": "已确认首段画面。"}
        finally:
            closed = True

    monkeypatch.setenv("AGENT_MODE", "sequential")
    monkeypatch.setenv("LLM_TOOLS", "on")
    monkeypatch.setattr(active_run, "run_active_agent", fake_active)
    monkeypatch.setattr(app, "find_job", lambda _: job)
    monkeypatch.setattr(app, "mine", lambda _: True)
    monkeypatch.setattr(app, "get_llm", lambda: SimpleNamespace(config=SimpleNamespace(tools_supported=True)))
    monkeypatch.setattr(app, "get_decider", lambda: None)
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app.member_service, "charge", lambda _: None)

    async def stop_after_first_finding():
        response = await app.agent_run(app.AgentRequest(video_id=job.id, question="这个视频讲什么？", history=False))
        stream = response.body_iterator
        try:
            async for chunk in stream:
                event = json.loads(chunk[5:])
                if event["type"] == "assistant.observation.delta":
                    break
            else:
                pytest.fail("active video did not emit the first finding")
        finally:
            await stream.aclose()
        assert closed
        assert event["run_id"] not in app.answering
        saved = store.messages(job.id)[-1]
        assert saved["status"] == "stopped" and saved["content"] == ""
        assert [e["delta"] for e in saved["events"] if e["type"] == "assistant.observation.delta"] == ["已确认首段画面。"]
        assert saved["events"][-1]["code"] == "stopped"

    try:
        asyncio.run(stop_after_first_finding())
    finally:
        store.close()


def test_grouped_sources_stay_in_one_saved_conversation(tmp_path, monkeypatch):
    import app

    async def resolve(url, _):
        return None, ResolvedVideo("bilibili", url, f"https://www.bilibili.com/{url}", url, 6, [])

    store = SessionStore(tmp_path / "db.sqlite3")
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "registry", SimpleNamespace(resolve=resolve))
    monkeypatch.setattr(app, "spawn", lambda work: work.close())
    monkeypatch.setattr(app, "warm_decider", lambda: None)
    monkeypatch.setattr(app.chapter_service, "start", lambda _: None)
    monkeypatch.setattr(app.member_service, "charge", lambda _: None)
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)

    async def fake_answer(job, *args, **kwargs):
        yield {"type": "assistant.message.delta", "delta": job.video.title}
        yield {"type": "run.completed"}

    monkeypatch.setattr(app, "run_agent", fake_answer)
    monkeypatch.setattr(app, "get_llm", lambda: None)
    monkeypatch.setattr(app, "get_decider", lambda: None)

    def add_source(client, title, **options):
        result = client.post("/api/link-jobs", json={"url": title, **options})
        assert result.status_code == 200, result.text
        return result.json()

    try:
        client = TestClient(app.app)
        root = add_source(client, "main")["job_id"]
        unrelated = add_source(client, "independent")["job_id"]
        fifth = add_source(client, "fifth", session_id=root, source_order=4)["job_id"]
        second, third, fourth = [add_source(client, title, session_id=fifth, source_order=i)["job_id"]
                                 for i, title in enumerate(("second", "third", "fourth"), 1)]
        source_ids = [root, second, third, fourth, fifth]
        assert {item["id"] for item in client.get("/api/sessions").json()["sessions"]} == {root, unrelated}
        opened = client.get(f"/api/sessions/{root}").json()
        assert opened["session_id"] == root
        assert [source["job_id"] for source in opened["sources"]] == source_ids
        assert client.get(f"/api/sessions/{second}").json()["session_id"] == root

        def ask(video_id, order):
            return client.post("/api/agent/runs", json={"video_id": video_id, "question": "分别讲了什么？",
                               "session_id": root, "turn_id": "one-question", "source_order": order}).text

        assert '"code": "session_mismatch"' in ask(unrelated, 0)
        for order in reversed(range(5)):
            assert '"type": "run.completed"' in ask(source_ids[order], order)
        assert '"type": "run.completed"' in ask(second, 1)  # reusing the id cannot add a duplicate row
        saved = client.get(f"/api/sessions/{root}").json()["messages"]
        assert [item["role"] for item in saved] == ["user", *["assistant"] * 5]
        assert [item["source"]["id"] for item in saved[1:]] == source_ids
        assert store.history(root, source_id=second)[-1]["content"] == "second"
        assert store.history(root)[-1]["content"] == "main"
        assert store.messages(unrelated) == []
        assert store.messages(second) == []
        app.jobs[fifth].running = True
        assert client.delete(f"/api/sessions/{root}").status_code == 409
        app.jobs[fifth].running = False
        assert client.delete(f"/api/sessions/{root}").status_code == 200
        assert all(client.get(f"/api/link-jobs/{id_}").status_code == 404 for id_ in source_ids)
        assert store.ids() == {unrelated}
    finally:
        store.close()


def test_manual_cards_are_saved_with_their_attached_source(tmp_path, monkeypatch):
    import app
    from modules.agent.tools import ToolResult

    store = SessionStore(tmp_path / "db.sqlite3")
    primary = make_job(tmp_path / "primary", ["ok"])
    child = make_job(tmp_path / "child", ["ok"])
    child.id, child.video.title = "child", "第二个视频"
    for job in (primary, child):
        job.transcript, job.screentext = app.Transcript(), app.ScreenText()
    store.create(primary, "第一个链接")
    store.create(child, "第二个链接", parent_id=primary.id)
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "jobs", {primary.id: primary, child.id: child})
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)

    async def fake_replay(_tools, _name, args):
        return ToolResult("慢放", "选中的片段", 2, data=args)

    monkeypatch.setattr(app.AgentTools, "run", fake_replay)
    client = TestClient(app.app)
    try:
        assert client.post(f"/api/link-jobs/{primary.id}/replay", json={"start": 1, "end": 2}).status_code == 200
        assert client.post(f"/api/link-jobs/{child.id}/studio", json={"text": "截取", "start": 3, "end": 6}).status_code == 200
        assert client.post(f"/api/link-jobs/{child.id}/replay", json={"start": 4, "end": 5}).status_code == 200

        rows = client.get(f"/api/sessions/{primary.id}").json()["messages"]
        assert [row["manual"] for row in rows] == ["replay", "clip", "replay"]
        assert "source" not in rows[0]
        assert rows[1]["source"] == rows[2]["source"] == {
            "id": child.id, "title": "第二个视频", "duration": 60.0, "kind": "video"}
        assert store.source_messages(primary.id) == rows[:1]
        assert store.source_messages(child.id) == rows[1:]
        assert store.framed(primary.id) == [(1.0, 2.0)]
        assert store.framed(child.id) == [(4.0, 5.0)]
        store.add_turn_message(primary.id, "user", "这段在做什么？", data={"turn_id": "child-turn", "video_id": child.id})
        assert store.framed(child.id) == []
        assert store.framed(primary.id) == [(1.0, 2.0)]
        assert store.history(primary.id, source_id=child.id) == []
    finally:
        store.close()


def test_local_video_can_attach_to_existing_conversation_and_share_attachments(tmp_path, monkeypatch):
    import app
    import cv2
    import numpy as np
    from modules.video_source import ResolvedVideo

    async def resolve_file(path, name):
        return ResolvedVideo("local", path.stem, f"local://{path.stem}", name, 42.0, [])

    store = SessionStore(tmp_path / "db.sqlite3")
    primary = make_job(tmp_path / "primary", ["ok"])
    primary.transcript, primary.screentext = app.Transcript(), app.ScreenText()
    unrelated = make_job(tmp_path / "unrelated", ["ok"])
    unrelated.id, unrelated.video.title = "unrelated", "其他会话"
    unrelated.transcript, unrelated.screentext = app.Transcript(), app.ScreenText()
    store.create(primary, "第一个链接")
    store.create(unrelated, "无关链接")

    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "jobs", {primary.id: primary, unrelated.id: unrelated})
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "resolve_file", resolve_file)
    monkeypatch.setattr(app, "spawn", lambda work: work.close())
    monkeypatch.setattr(app, "warm_decider", lambda: None)
    monkeypatch.setattr(app.chapter_service, "start", lambda _: None)
    charges = []
    monkeypatch.setattr(app.member_service, "charge", charges.append)
    monkeypatch.setattr(app, "vision_enabled", lambda: True)
    monkeypatch.setattr(app, "get_llm", lambda: None)
    monkeypatch.setattr(app, "get_decider", lambda: None)
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)

    seen_images: list[list[str]] = []

    async def fake_answer(job, *args, images=None, **kwargs):
        seen_images.append([str(p) for p in (images or [])])
        yield {"type": "assistant.message.delta", "delta": job.video.title}
        yield {"type": "run.completed"}

    monkeypatch.setattr(app, "run_agent", fake_answer)
    client = TestClient(app.app)
    try:
        for invalid_order in ("-1", "1000001"):
            rejected = client.post(
                "/api/videos",
                files={"file": ("clip.mp4", b"fake-mp4", "video/mp4")},
                data={"session_id": primary.id, "source_order": invalid_order},
            )
            assert rejected.status_code == 422
            assert rejected.json()["detail"][0]["loc"][-1] == "source_order"

        # Attaching a local video to a nonexistent session fails before creating a job.
        bad = client.post(
            "/api/videos",
            files={"file": ("clip.mp4", b"fake-mp4", "video/mp4")},
            data={"session_id": "missing-session", "source_order": "1"},
        )
        assert bad.status_code == 404

        # Attaching a local video to an existing conversation joins its sources list.
        uploaded = client.post(
            "/api/videos",
            files={"file": ("followup.mp4", b"fake-mp4", "video/mp4")},
            data={"session_id": primary.id, "source_order": "1"},
        )
        assert uploaded.status_code == 200, uploaded.text
        child_id = uploaded.json()["job_id"]
        assert uploaded.json()["session_id"] == primary.id

        opened = client.get(f"/api/sessions/{primary.id}").json()
        assert [src["job_id"] for src in opened["sources"]] == [primary.id, child_id]
        assert {item["id"] for item in client.get("/api/sessions").json()["sessions"]} == {primary.id, unrelated.id}

        # Upload a screenshot attachment on primary, and another on unrelated.
        ok, png = cv2.imencode(".png", np.zeros((12, 12, 3), dtype=np.uint8))
        assert ok
        primary_att = client.post(
            f"/api/link-jobs/{primary.id}/attachments",
            files={"file": ("shot.png", png.tobytes(), "image/png")},
        ).json()
        unrelated_att = client.post(
            f"/api/link-jobs/{unrelated.id}/attachments",
            files={"file": ("other.png", png.tobytes(), "image/png")},
        ).json()

        # Every handle must resolve inside the conversation. A partially valid request
        # must not spend a question or persist a turn without all the requested evidence.
        request = {
            "video_id": child_id,
            "session_id": primary.id,
            "turn_id": "turn-with-shot",
            "source_order": 0,
            "question": "帮我对照截图看看这段新视频",
        }
        charges.clear()  # only count questions after the upload
        for unavailable in (unrelated_att["id"], "0" * len(primary_att["id"])):
            rejected = client.post("/api/agent/runs", json={
                **request, "images": [primary_att["id"], unavailable],
            })
            assert rejected.status_code == 200, rejected.text
            assert '"code": "not_available"' in rejected.text
            assert not seen_images and not charges
            assert not client.get(f"/api/sessions/{primary.id}").json()["messages"]

        # Reusing the unspent turn with only the primary's attachment must work.
        resp = client.post("/api/agent/runs", json={**request, "images": [primary_att["id"]]})
        assert charges == ["questions"]
        assert resp.status_code == 200, resp.text
        assert '"type": "run.completed"' in resp.text
        assert len(seen_images) == 1
        assert len(seen_images[0]) == 1
        assert seen_images[0][0].endswith(f"{primary.id}/attachments/{primary_att['id']}.jpg")

        saved_user = client.get(f"/api/sessions/{primary.id}").json()["messages"][0]
        assert saved_user["images"] == [{
            "id": primary_att["id"],
            "url": f"/api/link-jobs/{primary.id}/attachments/{primary_att['id']}.jpg",
        }]
    finally:
        store.close()
