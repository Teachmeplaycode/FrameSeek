import asyncio
import json
from contextlib import aclosing
from types import SimpleNamespace

import pytest

from modules.agent.model_steps import stream_with_model_steps
from modules.llm.client import LLMError, Usage
from modules.llm.vision import VisionRouter


def images(count, *, duplicate=False):
    parts = [{"type": "image_url", "image_url": {"url": f"test-image-{index}"}} for index in range(count)]
    if duplicate:
        parts.append(parts[0])
    return [{"role": "user", "content": parts}]


class TextClient:
    config = SimpleNamespace(model="test-text")

    def __init__(self):
        self.messages = []

    async def stream(self, messages, usage, **options):
        self.messages.append(messages)
        assert all(part.get("type") != "image_url" for message in messages
                   if isinstance(message["content"], list) for part in message["content"])
        yield "Visible answer"


class GatedVision:
    config = SimpleNamespace(model="test-vision")

    def __init__(self):
        self.started = []
        self.pending = set()
        self.peak = 0
        self.two_running = asyncio.Event()
        self.release = asyncio.Event()

    async def stream(self, messages, usage, **options):
        values = [p["image_url"]["url"] for p in messages[0]["content"] if p["type"] == "image_url"]
        batch = tuple(values)
        self.started.append(batch)
        self.pending.add(batch)
        self.peak = max(self.peak, len(self.pending))
        if len(self.pending) == 2:
            self.two_running.set()
        try:
            await self.release.wait()
            usage.reasoning = "Internal provider trace"
            rows = [f"Description of {value}" for value in values]
            yield json.dumps(rows) if len(rows) > 1 else rows[0]
        finally:
            self.pending.remove(batch)


def test_describing_batches_is_visible_before_the_text_stream_and_is_bounded():
    async def go():
        text = TextClient()
        vision = GatedVision()
        router = VisionRouter(text, vision)
        message = images(13, duplicate=True)
        async with aclosing(stream_with_model_steps(router, message, Usage(), call_id="model0", max_tokens=100)) as stream:
            first = await asyncio.wait_for(anext(stream), timeout=0.2)
            assert first == {"type": "tool_call.started", "call_id": "model0-vision", "tool_name": "vision.describe"}
            initial = await anext(stream)
            assert initial["input"]["params"] == {"model": "test-vision", "done": 0, "total": 13}
            next_item = asyncio.create_task(anext(stream))
            try:
                await asyncio.wait_for(vision.two_running.wait(), timeout=0.2)
                assert len(vision.started) == 2
                assert text.messages == []
                vision.release.set()
                events = [await next_item, *[event async for event in stream]]
            finally:
                if not next_item.done():
                    next_item.cancel()
                    await asyncio.gather(next_item, return_exceptions=True)
        assert vision.peak == 2 and len(vision.started) == 3
        assert [ev["input"]["params"]["done"] for ev in events if isinstance(ev, dict)
                and ev["type"] == "tool_call.input"] == [6, 12, 13]
        assert events[-3]["data"] == {"model": "test-vision", "done": 13, "total": 13}
        assert events[-2] == {"type": "tool_call.completed", "call_id": "model0-vision", "result_count": 13}
        assert events[-1] == "Visible answer"
        assert "Internal provider trace" not in repr(events)
        assert "Description of" not in repr(events)
        prepared = text.messages[0][0]["content"]
        assert prepared[0] == prepared[-1]
        assert "test-image-12" in prepared[-2]["text"]

        repeated = [event async for event in stream_with_model_steps(router, message, Usage(), call_id="model1", max_tokens=100)]
        assert repeated == ["Visible answer"] and len(vision.started) == 3

    asyncio.run(go())


def test_vision_requests_cancel_when_the_stream_is_stopped():
    async def go():
        vision = GatedVision()
        router = VisionRouter(TextClient(), vision)
        async with aclosing(stream_with_model_steps(router, images(12), Usage(), call_id="model0", max_tokens=100)) as stream:
            await anext(stream)  # tool starts
            await anext(stream)  # initial count
            waiting = asyncio.create_task(anext(stream))
            try:
                await asyncio.wait_for(vision.two_running.wait(), timeout=0.2)
            finally:
                waiting.cancel()
                await asyncio.gather(waiting, return_exceptions=True)
        assert len(vision.started) == 2 and not vision.pending

    asyncio.run(go())


def test_unstructured_batch_still_recovers_each_description_with_bounded_parallelism():
    class UnstructuredVision(GatedVision):
        async def stream(self, messages, usage, **options):
            values = [p for p in messages[0]["content"] if p["type"] == "image_url"]
            if len(values) > 1:
                yield "This provider did not return the requested array."
                return
            async with aclosing(super().stream(messages, usage, **options)) as deltas:
                async for delta in deltas:
                    yield delta

    async def go():
        text = TextClient()
        vision = UnstructuredVision()
        router = VisionRouter(text, vision)
        async with aclosing(stream_with_model_steps(router, images(3), Usage(), call_id="model0", max_tokens=100)) as stream:
            await anext(stream)
            await anext(stream)
            pending = asyncio.create_task(anext(stream))
            try:
                await asyncio.wait_for(vision.two_running.wait(), timeout=0.2)
                assert len(vision.pending) == 2
                vision.release.set()
                events = [await pending, *[event async for event in stream]]
            finally:
                if not pending.done():
                    pending.cancel()
                    await asyncio.gather(pending, return_exceptions=True)
        assert events[-2]["result_count"] == 3
        assert events[-1] == "Visible answer"
        assert len(vision.started) == 3 and vision.peak == 2
        assert "test-image-2" in text.messages[0][0]["content"][2]["text"]

    asyncio.run(go())


def test_vision_provider_failure_closes_the_visible_step_without_its_error_body():
    class FailingVision:
        config = SimpleNamespace(model="test-vision")

        async def stream(self, messages, usage, **options):
            yield " "
            raise LLMError("upstream", "diagnostic body should stay internal")

    async def go():
        events = []
        router = VisionRouter(TextClient(), FailingVision())
        with pytest.raises(LLMError) as exc:
            async for event in stream_with_model_steps(router, images(1), Usage(), call_id="observe0", max_tokens=100):
                events.append(event)
        assert exc.value.code == "upstream"
        assert events[-2]["exit_code"] == 1
        assert events[-2]["data"] == {"model": "test-vision", "done": 0, "total": 1}
        assert events[-1] == {"type": "tool_call.completed", "call_id": "observe0-vision", "result_count": 0}
        assert "diagnostic body" not in repr(events)

    asyncio.run(go())
