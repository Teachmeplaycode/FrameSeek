"""A long video keeps yielding evidence findings after its material has settled."""
import asyncio
import base64
import json
import re
from types import SimpleNamespace

import pytest

from modules.agent import evidence, progressive, run
from modules.frames import FrameJob
from modules.llm.client import LLMError
from modules.llm.vision import VisionRouter
from modules.screentext import ScreenText
from modules.transcript import Transcript
from modules.video_source import ResolvedVideo


class FixtureVision:
    config = SimpleNamespace(model="fixture-vision")

    def __init__(self, fail_on_request=None):
        self.fail_on_request = fail_on_request
        self.requests = 0
        self.read_indices = []

    async def stream(self, messages, usage, **options):
        pictures = [part["image_url"]["url"] for part in messages[0]["content"] if part["type"] == "image_url"]
        indices = [int(base64.b64decode(picture.split(",", 1)[1])[2:]) for picture in pictures]
        self.requests += 1
        if self.requests == self.fail_on_request:
            raise LLMError("upstream", "temporary fixture vision failure", True)
        self.read_indices.extend(indices)
        descriptions = [f"样例画面编号 {index}" for index in indices]
        yield json.dumps(descriptions, ensure_ascii=False) if len(descriptions) > 1 else descriptions[0]


class FixtureText:
    config = SimpleNamespace(model="fixture-text", tools_supported=True)

    def __init__(self, job):
        self.job = job
        self.observations = []
        self.checkpoint_tools = []
        self.final_indices = set()
        self.final_context = ""

    async def stream(self, messages, usage, **options):
        context = str(messages)
        indices = {int(value) for value in re.findall(r"样例画面编号 (\d+)", context)}
        usage.prompt_tokens = 100
        usage.completion_tokens = 10
        usage.finish_reason = "stop"
        if options["max_tokens"] != progressive.OBSERVATION_TOKENS:
            self.final_indices = indices
            self.final_context = context
            yield "以上画面共同说明编码与解码的关系。"
            return
        latest = max(indices)
        stamp = run.clock(self.job.slots[latest].time)
        finding = f"画面展示了编号 {latest} 的编码示例 [画面 {stamp}]。"
        self.checkpoint_tools.extend(tool["function"]["name"] for tool in options.get("tools") or ())
        self.observations.append((self.job.transcript.status, context, finding, indices))
        yield finding


def finish_frames(job, count):
    for slot in job.slots[:count]:
        if slot.status != "ok":
            job.frame_path(slot.index).write_bytes(b"\xff\xd8" + str(slot.index).encode())
            slot.status = "ok"
            job.emit({"type": "frame", "index": slot.index, "time": slot.time})


def long_video(tmp_path, monkeypatch, start_waiting=False):
    monkeypatch.setenv("AGENT_MODE", "classic")
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")
    monkeypatch.setenv("LLM_TOOLS", "on")
    monkeypatch.delenv("LLM_MAX_IMAGES", raising=False)
    video = ResolvedVideo("test", "encoding", "https://fixture.example/encoding", "编码原理", 2245.0, [])
    job = FrameJob("long-video", video, None, tmp_path, count=48)
    job.transcript = Transcript("running" if start_waiting else "failed")
    job.screentext = ScreenText("disabled")
    finish_frames(job, 2 if start_waiting else 48)
    return job


@pytest.mark.parametrize("start_waiting", [True, False], ids=["asr-fails-after-first-finding", "already-settled"])
def test_classic_long_video_yields_multiple_findings_after_material_settles(tmp_path, monkeypatch, start_waiting):
    job = long_video(tmp_path, monkeypatch, start_waiting)
    text = FixtureText(job)
    vision = FixtureVision()
    client = VisionRouter(text, vision)

    async def go():
        events = []
        settled_at = -1
        stream = run.run_agent(job, client, "总结这个视频讲了什么", web=False, papers=False)
        async for event in evidence.with_evidence(stream, job):
            events.append(event)
            if start_waiting and event["type"] == "assistant.observation.completed" and settled_at == -1:
                settled_at = len(events) - 1
                job.transcript.status = "failed"
                job.emit({"type": "transcript", "status": "failed"})
                finish_frames(job, 48)
        return events, settled_at

    events, settled_at = asyncio.run(go())
    final_at = next(i for i, event in enumerate(events) if event["type"] == "assistant.message.delta")
    later = [event for event in events[settled_at + 1:final_at] if event["type"] == "assistant.observation.completed"]
    assert len(later) >= 2
    assert all(event["evidence"]["items"][0]["ok"] for event in later)
    assert all(event["type"] != "assistant.observation.delta" for event in events[final_at + 1:])
    if start_waiting:
        assert settled_at >= 0 and text.observations[0][0] == "running"

    ready_checkpoints = [row for row in text.observations if row[0] == "failed"]
    for (_, _, previous, earlier_frames), (_, context, _, later_frames) in zip(ready_checkpoints, ready_checkpoints[1:]):
        assert previous in context
        assert max(earlier_frames) < min(later_frames)
    assert all(0 < len(indices) <= 4 for _, _, _, indices in ready_checkpoints)
    witnessed = set.union(*(indices for _, _, _, indices in ready_checkpoints))
    assert witnessed == text.final_indices and len(witnessed) == 16
    assert len(vision.read_indices) == len(set(vision.read_indices))
    assert all(finding in text.final_context for _, _, finding, _ in ready_checkpoints)
    assert events[-1]["type"] == "run.completed"


def test_failed_visual_checkpoint_allows_later_findings_and_final_answer_in_sse(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    import app
    from modules.store import SessionStore

    job = long_video(tmp_path, monkeypatch)
    text = FixtureText(job)
    vision = FixtureVision(fail_on_request=2)
    client = VisionRouter(text, vision)
    monkeypatch.setenv("PUBLIC_DEMO", "0")
    monkeypatch.setattr(app, "get_llm", lambda: client)
    monkeypatch.setattr(app, "get_decider", lambda: None)
    monkeypatch.setattr(app, "find_job", lambda _: job)
    monkeypatch.setattr(app, "mine", lambda _: True)
    monkeypatch.setattr(app.member_service, "charge", lambda _: None)
    store = SessionStore(tmp_path / "sessions.sqlite3")
    store.create(job, "synthetic encoding fixture")
    monkeypatch.setattr(app, "store", store)
    try:
        response = TestClient(app.app).post("/api/agent/runs", json={
            "video_id": job.id,
            "question": "总结这个视频讲了什么",
            "history": False,
            "web": False,
            "papers": False,
        })
        saved = store.messages(job.id)[-1]
    finally:
        store.close()

    assert response.status_code == 200 and response.headers["content-type"].startswith("text/event-stream")
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    tools = {event["call_id"]: event["tool_name"] for event in events if event["type"] == "tool_call.started"}
    failure_at = next(i for i, event in enumerate(events) if event["type"] == "tool_call.output"
                      and tools[event["call_id"]] == "video.observe" and event["exit_code"] == 1)
    final_at = next(i for i, event in enumerate(events) if event["type"] == "assistant.message.delta")
    assert any(event["type"] == "assistant.observation.completed" for event in events[:failure_at])
    assert any(event["type"] == "assistant.observation.completed" for event in events[failure_at + 1:final_at])
    assert events[-1]["type"] == "run.completed" and len(text.final_indices) == 16
    assert "view_frames" in text.checkpoint_tools
    assert {"search_transcript", "read_transcript"}.isdisjoint(text.checkpoint_tools)
    assert {"transcript.search", "transcript.read_range"}.isdisjoint(tools.values())
    assert "temporary fixture vision failure" not in response.text
    assert saved["status"] == "done"
    assert saved["content"] == "以上画面共同说明编码与解码的关系（未证实）。"
    live = [event["delta"] for event in events if event["type"] == "assistant.observation.delta"]
    stored = [event["delta"] for event in saved["events"] if event["type"] == "assistant.observation.delta"]
    assert stored == live and len(live) >= 2
