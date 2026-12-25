"""The automatic import overview is one persistent answer, not a new chat turn per patch."""
import asyncio
import json
import time
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from modules.agent.run import IMPORT_OVERVIEW_PROMPT, image_message
from modules.chapters import Chapter, save
from modules.frames import FrameJob
from modules.llm.vision import VISION_CACHE_FILE
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.store import SessionStore
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo


def video(app, key="long", parent=None, duration=3600, count=8):
    media = ResolvedVideo("local", key, "local://fixture", "讲座", duration, [])
    job = FrameJob(key, media, None, app.DATA_DIR / key, count=count)
    job.transcript = Transcript("running")
    job.screentext = ScreenText("disabled")
    for s in job.slots:
        s.status = "missing"
    app.jobs[key] = job
    app.store.create(job, "fixture", parent_id=parent)
    return job


def post(client, job, **options):
    body = dict(video_id=job.id, question=IMPORT_OVERVIEW_PROMPT, request_id=str(uuid4()),
                auto_overview=True, web=False, papers=False, **options)
    response = client.post("/api/agent/runs", json=body)
    assert response.status_code == 200
    return [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]


def overview_path(meta):
    return f"/api/link-jobs/{meta['job_id']}/overviews/{meta['id']}"


def finish(job):
    job.transcript.status = "done"
    job.transcript.segments = [Segment(i, i+2, f"课程内容第{i}秒") for i in range(0, 3600, 120)]
    job.emit({"type": "transcript", **job.transcript.summary()})


@pytest.fixture
def service(isolated_app, monkeypatch):
    app = isolated_app
    monkeypatch.setattr(app, "get_task_llm", lambda *_: pytest.fail("local updates must not need an API key"))
    monkeypatch.setattr(app.member_service, "charge", lambda *_: pytest.fail("unexpected quota use"))
    with TestClient(app.app) as client:
        yield app, client


def test_late_speech_refreshes_in_place_without_an_open_tab_and_allows_version_replay(service):
    app, client = service
    job = video(app)
    start = time.monotonic()
    events = post(client, job)
    assert time.monotonic() - start < 10
    meta = events[-1]["overview"]
    assert meta["phase"] == "preview" and meta["version"] == 1 and meta["waiting"]
    assert meta["gaps"] == [[0, 3600]]
    path = overview_path(meta)
    original = app.store.messages(job.id)
    assert len(original) == 2 and "重试总结" not in original[-1]["content"]
    app.store.add_message(job.id, "user", "我的追问")
    app.store.add_message(job.id, "assistant", "保留编辑内容")
    client.portal.call(finish, job)
    # No session read, open SSE connection or overview GET drives this update.
    for _ in range(100):
        current = app.store.messages(job.id)
        if "课程内容" in current[1]["content"]:
            break
        time.sleep(.03)
    assert current[1]["id"] == original[1]["id"] and "课程内容" in current[1]["content"]
    assert [m["content"] for m in current[2:]] == ["我的追问", "保留编辑内容"]
    new = client.get(path).json()["message"]
    assert new["role"] == "assistant"
    state = new["events"][-1]["overview"]
    assert state["phase"] == "verified" and state["version"] == 2
    assert state["supported"] > 0 and state["index_version"] != meta["index_version"]
    assert new["content"] == current[1]["content"]
    assert client.get(path, params={"since": state["revision"]}).json() == {"unchanged": True}
    old = client.get(path, params={"version": 1}).json()
    assert old["content"] == original[1]["content"] and old["overview"]["phase"] == "preview"
    assert client.get(path, params={"version": 3}).status_code == 404
    assert len(app.store.conversation_messages(job.id)) == 4


def test_disable_reenable_cancel_and_queued_work_cannot_change_an_edited_answer(service):
    app, client = service
    job = video(app)
    meta = post(client, job)[-1]["overview"]
    path = overview_path(meta)
    paused = client.post(path, json={"action": "pause"}).json()["message"]
    assert paused["role"] == "assistant"
    assert not paused["events"][-1]["overview"]["enabled"]
    client.portal.call(finish, job)
    client.portal.call(app.overview_service.refresh, job)
    assert "课程内容" not in app.store.messages(job.id)[-1]["content"]
    assert client.post(path, json={"action": "resume"}).status_code == 200
    client.portal.call(app.overview_service.refresh, job)
    assert "课程内容" in app.store.messages(job.id)[-1]["content"]
    assert client.post(path, json={"action": "cancel"}).status_code == 200
    assert client.post(path, json={"action": "resume"}).status_code == 409
    job.transcript.segments.clear()
    client.portal.call(app.overview_service.refresh, job)
    assert "课程内容" in app.store.messages(job.id)[-1]["content"]
    other = video(app, "edits")
    other_path = overview_path(post(client, other)[-1]["overview"])
    with app.store.db:
        app.store.db.execute("UPDATE messages SET content='用户编辑' WHERE session_id=? AND role='assistant'", (other.id,))
    client.portal.call(finish, other)
    client.portal.call(app.overview_service.refresh, other)
    assert app.store.messages(other.id)[-1]["content"] == "用户编辑"
    assert client.get(other_path).status_code == 404


def test_grouped_sources_are_isolated_and_history_survives_restore(service, monkeypatch):
    app, client = service
    parent = video(app, "parent")
    child = video(app, "child", parent.id)
    meta = post(client, child, turn_id="t", session_id=parent.id)[-1]["overview"]
    again = post(client, child, turn_id="t", session_id=parent.id)[-1]["overview"]
    assert meta == again
    assert post(client, child, turn_id="t", session_id=parent.id, swarm=False)[-1]["code"] == "turn_conflict"
    path = overview_path(meta)
    assert client.get(path.replace("/child/", "/parent/")).status_code == 404
    assert client.post(path.replace("/child/", "/parent/"), json={"action": "cancel"}).status_code == 404
    client.portal.call(finish, child)
    app.store.save_transcript(child)
    client.portal.call(app.overview_service.refresh, child)
    app.jobs.pop(child.id)
    assert client.get(path).json()["message"]["source"]["id"] == child.id
    assert len(client.get("/api/sessions/parent").json()["messages"]) == 2
    assert client.get(path + "?version=1").json()["overview"]["job_id"] == child.id
    monkeypatch.setattr(app, "mine", lambda _: False)
    assert client.get(path).status_code == 403
    assert client.post(path, json={"action": "pause"}).status_code == 403


def test_repeated_notices_skip_generation_and_new_chapters_are_versioned(service, monkeypatch):
    app, client = service
    job = video(app)
    finish(job)
    state = post(client, job)[-1]["overview"]
    assert state["phase"] == "verified"
    import modules.agent.long_overview as overview
    original = overview.verify_answer_claims
    calls = []

    def count(*args, **kwargs):
        calls.append(1)
        return original(*args, **kwargs)

    monkeypatch.setattr(overview, "verify_answer_claims", count)
    for _ in range(4):
        client.portal.call(app.overview_service.refresh, job)
    assert not calls
    save(job.root, "done", [Chapter(0, 1800, "开头", ""), Chapter(1800, 3600, "后半", "")])
    client.portal.call(app.overview_service.refresh, job)
    client.portal.call(app.overview_service.refresh, job)
    assert len(calls) == 1
    new = client.get(overview_path(state)).json()["message"]
    assert new["events"][-1]["overview"]["version"] == 2 and "后半" in new["content"]


def test_no_speech_or_terminal_failure_cannot_make_an_unsupported_claim(service):
    app, client = service
    job = video(app)
    job.transcript.status = "failed"
    job.slots[1].status = "ok"
    job.frame_path(1).write_bytes(b"fixture")
    events = post(client, job)
    assert events[-1]["overview"]["phase"] == "gaps"
    assert events[-1]["overview"]["supported"] == 0
    assert any("[画面 " in e.get("delta", "") for e in events)
    job.transcript.status = "none"
    job.screentext = ScreenText("done", segments=[Caption(i, i+2, "字幕中的原句", "bottom")
                                                 for i in range(0, 3600, 120)])
    client.portal.call(app.overview_service.refresh, job)
    message = client.get(overview_path(events[-1]["overview"])).json()["message"]
    assert message["events"][-1]["overview"]["phase"] == "verified"
    assert "[画面文字 " in message["content"] and "[原声 " not in message["content"]


@pytest.mark.parametrize("source", ["speech", "screen"])
@pytest.mark.parametrize("status", ["failed", "unavailable"])
def test_one_unavailable_channel_remains_a_gap_even_when_the_other_covers_every_shard(service, source, status):
    app, client = service
    job = video(app)
    if source == "speech":
        job.transcript.status = status
        job.screentext = ScreenText("done", segments=[
            Caption(i, i+2, f"字幕第{i}秒", "bottom") for i in range(0, 3600, 90)])
    else:
        finish(job)
        job.screentext = ScreenText(status)
    state = post(client, job)[-1]["overview"]
    assert not state["gaps"] and state["with_text"] == state["shards"] and state["supported"]
    assert state["phase"] == "gaps"
    assert state["source_issues"] == {source: status}
    # No audio track and intentionally disabled OCR are valid, different states.
    if source == "speech":
        job.transcript.status = "none"
    else:
        job.screentext.status = "disabled"
    client.portal.call(app.overview_service.refresh, job)
    next_state = client.get(overview_path(state)).json()["message"]["events"][-1]["overview"]
    assert next_state["phase"] == "verified" and not next_state["source_issues"]
    assert next_state["version"] == 2


def test_unmarked_manual_prompt_short_video_and_selection_take_the_normal_route(isolated_app):
    from modules.agent.overview_updates import automatic
    app = isolated_app
    job = video(app)
    body = app.AgentRequest(video_id=job.id, question=IMPORT_OVERVIEW_PROMPT)
    assert not automatic(body, job)
    body.auto_overview = True
    assert automatic(body, job)
    for changes in ({"scope":{"type": "frames", "frames": [1]}}, {"images":["id"]}, {"command":"总结"},
                    {"question": "追问"}, {"scope": {"type": "range"}}):
        assert not automatic(body.model_copy(update=changes), job)
    job.video.duration = 120
    assert not automatic(body, job)


def test_small_coverage_hole_is_not_verified_and_repairs_are_immediate(service):
    app, client = service
    job = video(app)
    finish(job)
    job.transcript.coverage = {"transcribed": [[0, 9], [13, 3600]], "indexed": [[0, 9], [13, 3600]],
                               "failed": [[11, 12]], "silence": [[9, 11]], "revision": 4}
    meta = post(client, job)[-1]["overview"]
    assert meta["phase"] == "gaps"
    assert meta["speech_missing"] == [[12, 13]] and meta["speech_failed"] == [[11, 12]]
    job.transcript.coverage.update(silence=[[9, 13]], failed=[], revision=5)
    client.portal.call(app.overview_service.refresh, job)
    state = client.get(overview_path(meta)).json()["message"]["events"][-1]["overview"]
    assert state["version"] == 2 and state["phase"] == "verified"
    assert not state["speech_missing"]


@pytest.mark.parametrize("advance_during_render", [False, True])
def test_an_old_worker_cannot_publish_an_overview_from_stale_material(service, monkeypatch, advance_during_render):
    from modules.agent import overview_updates as updates

    app, client = service
    monkeypatch.setattr(updates, "DEBOUNCE", 60)
    monkeypatch.setattr(updates, "INTERVAL", 0)
    original = video(app)
    path = overview_path(post(client, original)[-1]["overview"])
    db = Path(app.store.db.execute("PRAGMA database_list").fetchone()[2])
    with closing(SessionStore(db)) as other:
        stale = app.store.restore(original.id, None, original.root)
        active = other.restore(original.id, None, original.root)
        finish(active)
        assert other.save_transcript(active)
        writer = updates.OverviewService(lambda: other, None, None, lambda job: job is active)
        client.portal.call(writer.refresh, active)
        saved, = app.store.overviews(original.id)
        assert saved["events"][-1]["overview"]["phase"] == "verified"
        if advance_during_render:
            stale = app.store.restore(original.id, None, original.root)
            stale.transcript.segments.clear()
            render = updates._render

            async def raced(*args):
                events = await render(*args)
                assert other.save_transcript(active)
                return events

            monkeypatch.setattr(updates, "_render", raced)
        app.jobs[original.id] = stale
        client.portal.call(app.overview_service.refresh, stale)
        assert app.store.overviews(original.id) == [saved]
        assert client.post(path, json={"action": "pause"}).status_code == 200
        assert client.get(path).json()["message"]["content"] == saved["content"]


def test_completed_corrections_do_not_consume_verbatim_versions_and_bursts_are_coalesced(service, monkeypatch):
    from modules.agent import overview_updates
    app, client = service
    job = video(app)
    finish(job)
    state = post(client, job)[-1]["overview"]
    path = overview_path(state)
    # The last available sentence is always quoted regardless of chapter ranking.
    row = job.transcript.segments[-1]
    row.original_text = row.text
    for i in range(16):
        row.text = f"用户纠正{i}"
        client.portal.call(app.overview_service.refresh, job)
    assert client.get(path).json()["message"]["events"][-1]["overview"]["version"] == 1
    for i in range(16):
        row.original_text = f"上游新增{i}"
        delay = client.portal.call(app.overview_service.refresh, job)
        assert 0 < delay <= overview_updates.INTERVAL
    assert client.get(path).json()["message"]["events"][-1]["overview"]["version"] == 1
    monkeypatch.setattr(overview_updates, "INTERVAL", 0)
    client.portal.call(app.overview_service.refresh, job)
    updated = client.get(path).json()["message"]
    assert updated["events"][-1]["overview"]["version"] == 2
    assert "上游新增15" in updated["content"]


@pytest.mark.parametrize("invalid", [[], "stale", {"start": 0}, {"start": 0, "end": "1:00"}, {"end": None}])
def test_incomplete_cached_chapter_falls_back_to_timed_originals(service, invalid):
    from modules.chapters.task import write_record
    app, client = service
    job = video(app)
    finish(job)
    write_record(job.root, {"status": "done", "chapters": [invalid, {"start": 80, "end": 3600}]})
    state = post(client, job)[-1]["overview"]
    assert state["supported"] and not state["chapters_ready"]


def silent_frames(app, key="silent", count=16):
    """Real distinct JPEGs, simulated prior inspections. No recognition service is called."""
    import cv2
    import numpy as np

    job = video(app, key, count=count)
    job.transcript.status = "none"
    cached = {}
    for slot in job.slots:
        pixels = np.zeros((32, 96, 3), dtype=np.uint8)
        pixels[8:24, slot.index * 3:slot.index * 3 + 16] = 255
        path = job.frame_path(slot.index)
        assert cv2.imwrite(str(path), pixels)
        slot.status = "ok"
        url = image_message([("sample", path)])["content"][1]["image_url"]["url"]
        cached["prior:" + sha256(url.encode()).hexdigest()] = "黑色背景中有一个白色方块"
    assert len(cached) == count
    return job, cached


def test_silent_overview_binds_visual_quotes_to_original_frames_and_preserves_old_version(service):
    app, client = service
    job, cached = silent_frames(app)
    before = post(client, job)[-1]["overview"]
    path = overview_path(before)
    assert before["phase"] == "gaps" and before["supported"] == 0
    cache_file = job.root / VISION_CACHE_FILE
    cache_file.write_text(json.dumps(cached))
    client.portal.call(app.overview_service.refresh, job)
    message = client.get(path).json()["message"]
    final = message["events"][-1]
    state = final["overview"]
    assert state["version"] == 2 and state["index_version"] != before["index_version"]
    assert state["phase"] == "verified" and not state["with_text"] and not state["gaps"]
    assert state["with_visual"] == state["shards"] and state["visual_samples"] == len(job.slots)
    assert "视觉模型" in message["content"] and "[画面 01:52.5] 「黑色背景中有一个白色方块」" in message["content"]
    assert "[原声 " not in message["content"] and "[画面文字 " not in message["content"]
    assert final["tool_calls"] == final["usage"]["prompt"] == final["usage"]["completion"] == 0
    claims = final["claim_verification"]["claims"]
    assert state["supported"] == state["claims"] == len(claims) >= state["shards"]
    evidence = next(e for e in message["events"] if e["type"] == "evidence.checked")
    assert len(evidence["items"]) == len(claims) and not evidence["summary"]["failed"]
    for claim, item in zip(claims, evidence["items"]):
        slot, = [s for s in job.slots if s.time == item["start"] == item["end"]]
        assert claim["source_types"] == ["frame"] and claim["verdict"] == "supported"
        assert claim["material_refs"] == [f"{job.id}/frames/{slot.index}.jpg"]
        assert job.frame_path(slot.index).is_file()
    assert client.get(path + "?version=1").json()["overview"] == before
    # Another model agreeing, a new unrelated crop or a duplicate signal does not consume a version.
    cached["other:" + next(iter(cached)).split(":")[1]] = next(iter(cached.values()))
    cached["other:" + "a" * 64] = "另一张图"
    cache_file.write_text(json.dumps(cached))
    assert client.portal.call(app.overview_service.refresh, job) is None
    assert client.get(path + "?since=2").json() == {"unchanged": True}
    # A changed frame invalidates its old description, even before the regular refresh interval.
    job.frame_path(1).write_bytes(b"replaced")
    client.portal.call(app.overview_service.refresh, job)
    changed = client.get(path).json()["message"]["events"][-1]["overview"]
    assert changed["version"] == 3 and changed["phase"] == "gaps"
    assert changed["visual_samples"] == 15 and changed["gaps"] == [[112.5, 562.5]]
    assert client.get(path + "?version=2").json()["content"] == message["content"]


@pytest.mark.parametrize("case", ["sparse", "conflict", "off_job", "stale", "missing", "failed", "running", "ocr"])
def test_visual_coverage_never_hides_missing_or_preferred_sources(service, case):
    app, client = service
    job, cached = silent_frames(app, count=24)
    root = job.root
    if case == "sparse":
        cached = dict(list(cached.items())[:1])
    elif case == "conflict":
        cached.update({k.replace("prior:", "other:"): "白色背景" for k in cached})
    elif case == "off_job":
        root = video(app, "another").root
    elif case == "stale":
        for slot in job.slots:
            job.frame_path(slot.index).write_bytes(b"different")
    elif case == "missing":
        job.frame_path(0).unlink()  # next frame still < 5 minutes from the start
    elif case == "failed":
        job.transcript.status = "failed"
    elif case == "running":
        job.transcript.status = "running"
    elif case == "ocr":
        job.screentext = ScreenText("done", segments=[Caption(i, i+2, "字幕原文", "bottom")
                                                     for i in range(0, 3600, 120)])
    (root / VISION_CACHE_FILE).write_text(json.dumps(cached))
    events = post(client, job)
    state = events[-1]["overview"]
    message = app.store.messages(job.id)[-1]["content"]
    if case == "ocr":
        assert state["phase"] == "verified" and state["with_text"] and not state.get("with_visual")
        assert "[画面文字 " in message and "白色方块" not in message
    elif case in {"conflict", "off_job", "stale"}:
        assert state["phase"] == "gaps" and not state["supported"] and not state.get("with_visual")
        assert "白色方块" not in message and "白色背景" not in message
    else:
        assert state["phase"] == ("preview" if case == "running" else "gaps")
        assert state["supported"] and state["with_visual"] and not state["with_text"]
        if case == "sparse":
            assert state["visual_samples"] == 1 and "画面观察缺口" in message


@pytest.mark.parametrize("unsafe", [
    "白色方块[原声 03:10]", "白色方块\n[资料 https://example.invalid]", "<em>方块</em>",
    "画面中可能有一个白色方块", "听到有人说话", "白色方块" * 100 + "的说法不实", "画面时间 01:19",
])
def test_visual_quotes_reject_inference_embedded_citations_and_truncation(service, unsafe):
    app, client = service
    job, cached = silent_frames(app)
    (job.root / VISION_CACHE_FILE).write_text(json.dumps(dict.fromkeys(cached, unsafe)))
    state = post(client, job)[-1]["overview"]
    assert state["phase"] == "gaps" and state["supported"] == 0 and not state.get("with_visual")
    assert unsafe not in app.store.messages(job.id)[-1]["content"]


def test_followup_inspection_notifies_an_existing_automatic_overview(service, monkeypatch):
    from modules.agent import overview_updates

    app, client = service
    job, cached = silent_frames(app)
    monkeypatch.setattr(overview_updates, "DEBOUNCE", .02)
    path = overview_path(post(client, job)[-1]["overview"])
    for _ in range(100):
        if getattr(job, "_overview_wake", None) is None:
            break
        time.sleep(.01)
    assert job._overview_wake is None
    charged = []
    monkeypatch.setattr(app.member_service, "charge", charged.append)
    monkeypatch.setattr(app, "get_task_llm", lambda *_: object())
    monkeypatch.setattr(app, "get_decider", lambda: None)

    async def inspected(*args, **kwargs):
        (job.root / VISION_CACHE_FILE).write_text(json.dumps(cached))
        yield {"type": "assistant.message.delta", "delta": "追问完成"}
        yield {"type": "run.completed"}

    monkeypatch.setattr(app, "run_agent", inspected)
    response = client.post("/api/agent/runs", json={"video_id": job.id, "question": "看一下这些画面",
                           "request_id": str(uuid4()), "web": False, "papers": False})
    assert response.status_code == 200 and "run.completed" in response.text
    for _ in range(100):
        if "视觉模型" in app.store.messages(job.id)[1]["content"]:
            break
        time.sleep(.02)
    assert client.get(path).json()["message"]["events"][-1]["overview"]["version"] == 2
    assert [m["content"] for m in app.store.messages(job.id)[2:]] == ["看一下这些画面", "追问完成"]
    assert charged == ["questions"]
