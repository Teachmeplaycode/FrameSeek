import asyncio
from types import SimpleNamespace

import pytest

from modules.agent import evidence, progressive, run
from modules.llm import ToolCall
from modules.transcript import Segment, Transcript
from modules.screentext import Caption, ScreenText
from tests.agent.test_agent import make_job

pytestmark = pytest.mark.usefixtures("classic_video_mode")


class StreamingClient:
    config = SimpleNamespace(model="test", tools_supported=False)

    def __init__(self):
        self.calls = []

    async def stream(self, messages, usage, **options):
        self.calls.append((messages, options))
        usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, "stop"
        if options["max_tokens"] == progressive.OBSERVATION_TOKENS:
            yield "已找到素材入口"
            yield " [画面 00:04]。"
        else:
            yield "先建立项目，再导出并复查。"


def add_frames(job, stop):
    for slot in job.slots[:stop]:
        if slot.status != "ok":
            job.frame_path(slot.index).write_bytes(b"test frame")
            slot.status = "ok"
            job.emit({"type": "frame", "index": slot.index, "time": slot.time})


@pytest.mark.parametrize("interruption", ["length", "timeout"])
def test_interrupted_observation_keeps_the_complete_finding_and_its_citation(monkeypatch, interruption):
    monkeypatch.setattr(progressive, "OBSERVATION_TIMEOUT", .03)
    finding = "首帧显示导入入口。 [画面 00:04]"

    class InterruptedClient:
        async def stream(self, messages, usage, **options):
            yield "首帧显示导入入口。"
            yield " [画面 00:04]"
            yield "\n## 后面的段落没有写完"
            if interruption == "timeout":
                await asyncio.sleep(1)
            usage.finish_reason = "length"

    reading = progressive.Reading()

    async def go():
        return [event async for event in progressive.observe(
            InterruptedClient(), [], "observe", "阶段发现", reading, None, None, [])]

    events = asyncio.run(go())
    shown = "".join(event["delta"] for event in events if event["type"] == "assistant.observation.delta")
    assert shown == finding
    assert reading.observations == [finding]
    assert events[-1] == {"type": "assistant.observation.completed", "id": "observe", "status": "partial"}


def test_observation_timeout_closes_the_running_visual_step(monkeypatch):
    monkeypatch.setattr(progressive, "OBSERVATION_TIMEOUT", .03)

    async def incomplete_vision(*args, **kwargs):
        call_id = kwargs["call_id"] + "-vision"
        yield {"type": "tool_call.started", "call_id": call_id, "tool_name": "vision.describe"}
        yield {"type": "tool_call.input", "call_id": call_id, "input": {"kind": "params", "params": {
            "done": 1, "total": 2, "model": "test-vision",
        }}}
        await asyncio.sleep(1)

    monkeypatch.setattr(progressive, "stream_with_model_steps", incomplete_vision)

    async def go():
        return [event async for event in progressive.observe(
            None, [], "observe", "阶段发现", progressive.Reading(), None, None, [])]

    events = asyncio.run(go())
    visual = [event for event in events if event.get("call_id") == "observe-vision"]
    assert visual[-2]["type"] == "tool_call.output" and visual[-2]["exit_code"] == 1
    assert visual[-1] == {"type": "tool_call.completed", "call_id": "observe-vision", "result_count": 1}
    assert not any(event["type"].startswith("assistant.observation.") for event in events)


def test_workflow_streams_two_observations_and_rereads_late_evidence(tmp_path, monkeypatch):
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")
    job = make_job(tmp_path, ["ok"] * 4 + ["pending"] * 8)
    job.transcript = Transcript("running")
    job.screentext = ScreenText("running")
    client = StreamingClient()

    async def go():
        events = []
        async for event in evidence.with_evidence(run.run_agent(job, client, "帮我拆解总结工作流"), job):
            events.append(event)
            if event["type"] != "assistant.observation.completed":
                continue
            assert not any(item["type"] == "run.completed" for item in events)
            if event["id"].endswith("-0"):
                assert len(client.calls) == 1
                assert event["evidence"]["items"][0]["ok"]
                job.transcript = Transcript("done", segments=[Segment(20, 24, "在 Blender 建立项目")])
                job.emit({"type": "transcript", "status": "done"})
                add_frames(job, 8)
            else:
                add_frames(job, 12)
                job.screentext = ScreenText("done", segments=[Caption(75, 80, "导出后逐项复查", "middle")])
                job.emit({"type": "screentext", "status": "done"})
        return events

    events = asyncio.run(go())
    assert len(client.calls) == 3
    assert "在 Blender 建立项目" in str(client.calls[1][0])
    assert "导出后逐项复查" in str(client.calls[2][0])
    assert "只补充或修正" in str(client.calls[1][0][-1])
    assert "阶段观察（仅用于核对）" in str(client.calls[2][0])
    assert [ev["delta"] for ev in events if ev["type"] == "assistant.observation.delta"] == [
        "已找到素材入口 [画面 00:04]。", "已找到素材入口 [画面 00:04]。",
    ]
    assert [ev["delta"] for ev in events if ev["type"] == "assistant.message.delta"] == ["先建立项目，再导出并复查（未证实）。"]
    assert events[-1]["type"] == "run.completed"
    assert events[-1]["usage"]["prompt"] == 300


def test_no_material_progress_stops_without_a_final_answer(tmp_path, monkeypatch):
    monkeypatch.setattr(progressive, "STALL_TIMEOUT", .08)
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")
    job = make_job(tmp_path, ["ok", "ok", "pending"])
    job.transcript = Transcript("running")
    job.screentext = ScreenText("disabled")
    client = StreamingClient()

    async def go():
        return [event async for event in run.run_agent(job, client, "完整总结这个视频")]

    events = asyncio.run(go())
    deadline = next(event for event in events if event.get("data", {}).get("timed_out"))
    assert deadline["data"]["remaining"] == ["关键帧", "语音转写"]
    assert deadline["data"]["material"] == "画面 2/3 · 语音 0 句"
    assert any(event.get("step") == "等待关键帧、语音转写" for event in events)
    assert not any(event["type"] == "assistant.message.delta" for event in events)
    assert events[-1]["type"] == "run.error" and events[-1]["code"] == "material_stalled"


def test_short_learning_question_uses_the_first_finding_to_choose_the_next_tool(tmp_path, monkeypatch):
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")
    monkeypatch.setenv("LLM_TOOLS", "on")
    monkeypatch.setenv("LLM_MAX_TOOL_ROUNDS", "1")
    job = make_job(tmp_path, ["ok"] + ["pending"] * 11)
    job.transcript = Transcript("running", segments=[Segment(0, 8, "第一遍先听大意")])
    job.screentext = ScreenText("running")

    class LearningClient(StreamingClient):
        config = SimpleNamespace(model="test", tools_supported=True)

        async def stream(self, messages, usage, **options):
            self.calls.append((messages, options))
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, "stop"
            if options["max_tokens"] != progressive.OBSERVATION_TOKENS:
                assert "每天听一段短音频" in str(messages)
                assert "最后回听修正听错的句子" in str(messages)
                yield "用短音频先听大意、再听细节，最后回听修正。"
            elif options.get("tools"):
                assert "第一遍先听大意" in str(messages[-1])
                usage.tool_calls = [ToolCall("follow-practice", "read_transcript", {"start": 28, "end": 42})]
                usage.finish_reason = "tool_calls"
                yield "这句是调用前的计划。"
            elif any(message["role"] == "tool" for message in messages):
                assert "每天听一段短音频" in str(messages)
                yield "第二步用短音频练细节 [原声 00:32]。"
            else:
                yield "第一遍先听大意 [原声 00:00]。"

    client = LearningClient()

    async def go():
        events = []
        async for event in run.run_agent(job, client, "教我学英语", web=False, papers=False):
            events.append(event)
            if event["type"] != "assistant.observation.completed":
                continue
            assert not any(item["type"] in ("assistant.message.delta", "run.completed") for item in events)
            if event["id"] == "video-observe-0":
                add_frames(job, 6)
                job.transcript.segments.append(Segment(32, 38, "每天听一段短音频，第二遍练细节"))
                job.emit({"type": "transcript", "status": "running"})
            elif event["id"] == "video-observe-1":
                add_frames(job, 12)
                job.transcript.status = "done"
                job.screentext = ScreenText("done", segments=[Caption(78, 82, "最后回听修正听错的句子", "middle")])
                job.emit({"type": "screentext", "status": "done"})
        return events

    events = asyncio.run(go())
    first = next(i for i, event in enumerate(events) if event.get("id") == "video-observe-0" and event["type"] == "assistant.observation.completed")
    check = next(i for i, event in enumerate(events) if event.get("tool_name") == "transcript.read_range")
    second = next(i for i, event in enumerate(events) if event.get("id") == "video-observe-1" and event["type"] == "assistant.observation.delta")
    final = next(i for i, event in enumerate(events) if event["type"] == "assistant.message.delta")
    assert first < check < second < final
    assert all("调用前的计划" not in e.get("delta", "") for e in events)
    assert events[-1]["type"] == "run.completed"


def test_scoped_followup_skips_progressive_read(tmp_path):
    job = make_job(tmp_path, ["ok", "ok", "pending"])
    job.transcript = Transcript("running")
    client = StreamingClient()

    async def go():
        return [event async for event in run.run_agent(job, client, "拆解选中的画面", frames=[0])]

    events = asyncio.run(go())
    assert len(client.calls) == 1
    assert not any(event.get("tool_name") == "video.read" for event in events)


def test_empty_observation_does_not_publish_its_internal_marker(tmp_path, monkeypatch):
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")
    job = make_job(tmp_path, ["ok", "ok", "pending"])

    class NoFindingClient(StreamingClient):
        async def stream(self, messages, usage, **options):
            usage.finish_reason = "stop"
            if options["max_tokens"] == progressive.OBSERVATION_TOKENS:
                yield "[[NO_"
                yield "UPDATE]]\n"
                add_frames(job, 3)
            else:
                yield "依据全部可用画面作最后整理。"

    async def go():
        return [event async for event in run.run_agent(job, NoFindingClient(), "教我学英语")]

    events = asyncio.run(go())
    assert not any(event["type"].startswith("assistant.observation.") for event in events)
    assert events[-1]["type"] == "run.completed"
