"""Authoritative run usage includes routing exactly once, including failed route attempts."""
import asyncio

import pytest

from modules.agent import intent
from modules.agent.run import run_agent
from modules.llm import LLMError
from tests.agent.test_tools import make_job


@pytest.mark.parametrize("how", ["主模型回退", "关键词"])
def test_route_and_continuation_are_counted_once(tmp_path, monkeypatch, how):
    monkeypatch.setenv("LLM_TOOLS", "off")
    calls = []

    async def route(*args, **kwargs):
        calls.append(1)
        return intent.Intent("content", None, {}, how, usage={"prompt_tokens": 11, "completion_tokens": 2})

    class Client:
        def __init__(self):
            self.calls = 0
            self.config = type("Config", (), {"model": "test"})()

        async def stream(self, messages, usage, **kwargs):
            self.calls += 1
            usage.prompt_tokens, usage.completion_tokens = 100, 10
            usage.finish_reason = "length" if self.calls == 1 else "stop"
            yield "answer"

    monkeypatch.setattr(intent, "classify", route)

    async def go():
        return [event async for event in run_agent(make_job(tmp_path), Client(), "question")]

    final = asyncio.run(go())[-1]
    assert calls == [1] and final["type"] == "run.completed"
    assert final["usage"] == {"prompt": 211, "completion": 22, "cached": 0, "known_prompt": 211, "known_completion": 22, "complete": True}


def test_partial_route_usage_preserves_unknown_in_authoritative_total(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_TOOLS", "off")

    async def route(*args, **kwargs):
        return intent.Intent("content", None, {}, "关键词", usage={"prompt_tokens": 7, "completion_tokens": None})

    class Client:
        config = type("Config", (), {"model": "test"})()

        async def stream(self, messages, usage, **kwargs):
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, "stop"
            yield "answer"

    monkeypatch.setattr(intent, "classify", route)

    async def go():
        return [event async for event in run_agent(make_job(tmp_path), Client(), "question")]

    final = asyncio.run(go())[-1]
    assert final["usage"] == {"prompt": 107, "completion": None, "cached": 0, "known_prompt": 107, "known_completion": 10, "complete": False}
    assert "未知" in final["summary"]


def test_answer_error_keeps_route_and_partial_answer_usage(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_TOOLS", "off")

    async def route(*args, **kwargs):
        return intent.Intent("content", None, {}, "主模型回退", usage={"prompt_tokens": 11, "completion_tokens": 2})

    class Client:
        config = type("Config", (), {"model": "test"})()

        async def stream(self, messages, usage, **kwargs):
            usage.prompt_tokens = 100
            raise LLMError("network", "offline")
            yield "unreachable"

    monkeypatch.setattr(intent, "classify", route)

    async def go():
        return [event async for event in run_agent(make_job(tmp_path), Client(), "question")]

    final = asyncio.run(go())[-1]
    assert final["type"] == "run.error"
    assert final["usage"] == {"prompt": 111, "completion": None, "cached": 0, "known_prompt": 111, "known_completion": 2, "complete": False}


@pytest.mark.parametrize("mode,duration", [
    ("classic", 9), ("sequential", 9), ("two_stage", 9), ("swarm", 9), ("swarm", 240),
])
def test_usage_and_clock_start_before_classification_in_every_path(tmp_path, monkeypatch, mode, duration):
    from types import SimpleNamespace
    from modules.agent import active_run, answer_usage
    from tests.agent.test_swarm_agent import make_long_job

    monkeypatch.setenv("AGENT_MODE", mode)
    monkeypatch.setenv("LLM_TOOLS", "on")
    monkeypatch.setenv("SWARM_MIN_DURATION", "90")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    monkeypatch.delenv("SWARM_WORKER_MODEL", raising=False)
    monkeypatch.setattr(active_run, "compute_adaptive_budgets", lambda _: (0, 0, 0, False))
    now = 0.0
    monkeypatch.setattr(answer_usage, "perf_counter", lambda: now)

    async def route(*args, **kwargs):
        nonlocal now
        now += 0.125
        return intent.Intent("content", None, {}, "关键词", usage={"prompt_tokens": 7, "completion_tokens": None})

    class Client:
        config = SimpleNamespace(model="test")
        calls = 0

        async def stream(self, messages, usage, **kwargs):
            self.calls += 1
            await asyncio.sleep(0)
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, "stop"
            yield "片头打开修改器面板。\n答案：A"

    monkeypatch.setattr(intent, "classify", route)
    job = make_long_job(tmp_path, duration=duration, n_slots=6)

    async def go(client):
        return [e async for e in run_agent(job, client, "片头打开了什么面板？", web=False, papers=False)]

    client = Client()
    events = asyncio.run(go(client))
    final = events[-1]
    assert final["type"] == "run.completed" and client.calls > 0
    assert final["elapsed_ms"] == 125
    assert any(e.get("tool_name") == "swarm.plan" for e in events) == (duration == 240)
    assert ("agent_state" in final) == (mode != "classic")
    assert final["usage"]["prompt"] == 7 + 100 * client.calls
    assert final["usage"]["completion"] is None
    assert final["usage"]["known_completion"] == 10 * client.calls
    assert f"输出 未知（已知 {10 * client.calls}）" in final["summary"]


def test_concurrent_answers_do_not_share_counts_or_fallback(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_TOOLS", "off")
    monkeypatch.setenv("AGENT_MODE", "classic")

    async def route(question, *args, **kwargs):
        return intent.Intent("content", None, {}, "关键词",
                             usage={"prompt_tokens": int(question), "completion_tokens": 1})

    class Client:
        config = type("Config", (), {"model": "local"})()

        async def stream(self, messages, usage, **kwargs):
            await asyncio.sleep(0)
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, "stop"
            if "问题：111" in str(messages[-1]["content"]):
                usage.fallback_from, usage.fallback_to = "local", "cloud"
            yield "answer"

    monkeypatch.setattr(intent, "classify", route)
    client = Client()

    async def go(question):
        return [event async for event in run_agent(make_job(tmp_path / question), client, question)]

    async def both():
        return await asyncio.gather(go("111"), go("222"))

    first, second = asyncio.run(both())
    assert first[-1]["usage"]["prompt"] == 211 and second[-1]["usage"]["prompt"] == 322
    assert first[-1]["model"] == "cloud" and "fallback" not in second[-1]


def test_invalid_counts_do_not_become_known_usage_or_leak_none_into_steps():
    from modules.agent.answer_usage import AnswerUsage, token_text
    from modules.llm import Usage

    meter = AnswerUsage()
    meter.record({"prompt_tokens": -1, "completion_tokens": True, "cached_tokens": -2})
    meter.record(Usage(prompt_tokens=0, completion_tokens=4))
    assert meter.snapshot() == {"prompt": None, "completion": None, "cached": 0,
                                "known_prompt": 0, "known_completion": 4, "complete": False}
    assert token_text(Usage(prompt_tokens=0)) == "输入 0 · 输出 未知 tokens"
