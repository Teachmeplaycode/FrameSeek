import asyncio
from contextlib import aclosing
from types import SimpleNamespace

import pytest

from modules.agent.run import run_agent
from modules.llm.vision import VisionRouter
from tests.agent.test_agent import make_job

pytestmark = pytest.mark.usefixtures("classic_video_mode")


@pytest.mark.parametrize(("explicit_frames", "configured_limit", "expected"), [
    (None, None, 16),
    (list(range(32)), None, 64),
    (None, "30", 30),
])
def test_split_vision_first_pass_preserves_scoped_requests_and_overrides(
    tmp_path, monkeypatch, explicit_frames, configured_limit, expected
):
    if configured_limit is None:
        monkeypatch.delenv("LLM_MAX_IMAGES", raising=False)
    else:
        monkeypatch.setenv("LLM_MAX_IMAGES", configured_limit)
    monkeypatch.setenv("LLM_TOOLS", "on")
    monkeypatch.setenv("LLM_MAX_TOOL_ROUNDS", "1")
    job = make_job(tmp_path, ["ok"] * 48)
    text = SimpleNamespace(config=SimpleNamespace(model="deepseek-test", tools_supported=True))
    client = VisionRouter(text, object())

    async def selected_limit():
        async with aclosing(run_agent(job, client, "拆解这个视频内容", frames=explicit_frames,
                                       web=False, papers=False)) as events:
            async for event in events:
                if event["type"] == "tool_call.input" and event.get("call_id") == "frames":
                    return event["input"]["params"]["limit"]

    assert asyncio.run(selected_limit()) == expected
