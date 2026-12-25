"""Request routing with the shipping default and no saved viewing preference."""
import asyncio
from contextlib import aclosing
from types import SimpleNamespace

import pytest

from modules.config import settings
from modules.agent import active_run, intent, run
from modules.agent.commands import compose_question
from modules.frames.job import use_sequential_sampling
from modules.llm.vision import VisionRouter
from tests.agent.test_agent import make_job


@pytest.fixture
def default_video_mode(monkeypatch, tmp_path):
    monkeypatch.delenv("AGENT_MODE", raising=False)
    monkeypatch.delenv("FRAME_SAMPLING_ORDER", raising=False)
    monkeypatch.setenv("LLM_TOOLS", "on")
    monkeypatch.setattr(settings, "ENV_FILE", tmp_path / ".env")
    monkeypatch.setattr(settings, "ACCOUNTS_FILE", tmp_path / ".env.accounts")
    monkeypatch.setattr(settings, "LOCAL_FILE", tmp_path / ".env.local")


def test_frame_sampling_uses_default_and_honors_an_explicit_order(default_video_mode, monkeypatch):
    assert active_run.active_mode() == "classic"
    assert not use_sequential_sampling()
    monkeypatch.setenv("FRAME_SAMPLING_ORDER", "sequential")
    assert use_sequential_sampling()
    monkeypatch.setenv("AGENT_MODE", "sequential")
    monkeypatch.setenv("FRAME_SAMPLING_ORDER", "coarse")
    assert not use_sequential_sampling()
    assert use_sequential_sampling(True)


@pytest.mark.parametrize("command", [None, "总结", "时间线"])
def test_whole_video_entry_uses_classic_by_default_and_sequential_when_selected(
    default_video_mode, tmp_path, monkeypatch, command,
):
    observed = []

    async def active(job, client, question, **kwargs):
        observed.append((question, kwargs["mode"], kwargs["command"]))
        yield {"type": "run.completed"}

    monkeypatch.setattr(active_run, "run_active_agent", active)
    job = make_job(tmp_path / "video", ["ok", "ok"])
    question = compose_question(command, "概括这段视频的主要内容")
    client = SimpleNamespace(config=SimpleNamespace(tools_supported=True))

    async def first_tool():
        async with aclosing(run.run_agent(job, client, question, command=command)) as events:
            async for event in events:
                if event["type"] == "tool_call.started":
                    return event["tool_name"]

    assert asyncio.run(first_tool()) == "frames.select"
    assert observed == []

    monkeypatch.setenv("AGENT_MODE", "sequential")

    async def collect():
        return [event async for event in run.run_agent(job, client, question, command=command)]

    assert asyncio.run(collect())[-1]["type"] == "run.completed"
    assert observed == [(question, "sequential", command)]


def test_disabling_composer_swarm_switch_falls_back_to_classic_default(default_video_mode, tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "swarm")

    async def unexpected(*args, **kwargs):
        pytest.fail("turning off composer swarm must fall back to classic default without Stage 2 blind review")
        yield

    monkeypatch.setattr(active_run, "run_active_agent", unexpected)
    job = make_job(tmp_path / "video", ["ok", "ok"])
    client = SimpleNamespace(config=SimpleNamespace(tools_supported=True))

    async def first_tool():
        async with aclosing(run.run_agent(job, client, "概括这段视频的主要内容", swarm=False)) as events:
            async for event in events:
                if event["type"] == "tool_call.started":
                    return event["tool_name"]

    assert asyncio.run(first_tool()) == "frames.select"


@pytest.mark.parametrize(("question", "options", "capability"), [
    ("总结这个视频", {"frames": [0]}, "all"),
    ("逐帧看看 00:15 到 00:18", {}, "all"),
    ("前面这段做了什么", {"framed": [(10.0, 12.0)]}, "all"),
    ("这个按钮在哪里", {"images": ["screenshot.jpg"]}, "all"),
    ("核查这段视频的医疗信息", {}, "all"),
    ("这是不是骗局", {}, "all"),
    ("查一下这些结论的来源", {}, "all"),
    ("请执行这项任务", {"command": "科普核查"}, "all"),
    ("总结这个视频", {}, "text-only"),
    ("总结这个视频", {}, "no-tools"),
])
def test_existing_scopes_and_capabilities_keep_their_route(
    default_video_mode, tmp_path, monkeypatch, question, options, capability,
):
    async def unexpected(*args, **kwargs):
        pytest.fail("this request must use the scoped or specialized answer route")
        yield

    monkeypatch.setattr(active_run, "run_active_agent", unexpected)
    job = make_job(tmp_path / "video", ["ok", "ok"])
    client = SimpleNamespace(config=SimpleNamespace(tools_supported=capability != "no-tools"))
    if capability == "text-only":
        client = VisionRouter(client, None)

    async def first_tool():
        async with aclosing(run.run_agent(job, client, question, **options)) as events:
            async for event in events:
                if event["type"] == "tool_call.started":
                    return event["tool_name"]

    assert asyncio.run(first_tool()) == "frames.select"


def test_detected_nonvideo_intent_is_reused(default_video_mode, tmp_path, monkeypatch):
    classified = []

    async def classify(question, *args, **kwargs):
        classified.append(question)
        return intent.Intent("chat", None, {}, "测试决策")

    monkeypatch.setattr(intent, "classify", classify)
    job = make_job(tmp_path / "video", ["ok", "ok"])
    client = SimpleNamespace(config=SimpleNamespace(model="test", tools_supported=True))
    question = "你在吗"

    async def read_intent():
        async with aclosing(run.run_agent(job, client, question, web=False, papers=False)) as events:
            async for event in events:
                if event["type"] == "tool_call.output" and event["call_id"] == "route":
                    return event["data"]["kind"]

    assert asyncio.run(read_intent()) == "chat"
    assert classified == [question]
