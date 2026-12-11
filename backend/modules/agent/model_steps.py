"""Expose the separate vision model's work without emitting its private model text."""
from contextlib import aclosing

from ..llm.client import LLMError
from ..llm.vision import VisionRouter


async def stream_with_model_steps(client, messages, usage, *, call_id, max_tokens, tools=None, tool_choice=None):
    extra = {"tool_choice": tool_choice} if tool_choice is not None else {}
    if not isinstance(client, VisionRouter):
        async with aclosing(
            client.stream(messages, usage, max_tokens=max_tokens, tools=tools, **extra)
        ) as deltas:
            async for delta in deltas:
                yield delta
        return

    def tool(kind, **fields):
        return {"type": f"tool_call.{kind}", "call_id": f"{call_id}-vision", **fields}

    active = None
    try:
        async with aclosing(
            client.stream_with_progress(messages, usage, max_tokens=max_tokens, tools=tools, **extra)
        ) as events:
            async for item in events:
                if isinstance(item, str):
                    yield item
                    continue
                first = active is None
                active = {"model": item.model, "done": item.done, "total": item.total}
                if first:
                    yield tool("started", tool_name="vision.describe")
                yield tool("input", input={"kind": "params", "params": active})
                if item.done == item.total:
                    yield tool("output", stdout=f"已识读 {item.done} 帧画面", data=active, exit_code=0)
                    yield tool("completed", result_count=item.done)
                    active = None
    except LLMError:
        if active is not None:
            yield tool("output", stdout="视觉识读暂未完成", data=active, exit_code=1)
            yield tool("completed", result_count=active["done"])
        raise
