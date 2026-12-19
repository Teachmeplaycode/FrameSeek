"""Per-answer reporting for the model calls observed by the agent, independent of daily billing."""
from time import perf_counter

from modules.llm import Usage


def token_text(usage: Usage | dict) -> str:
    """Render either one model step or the terminal aggregate, never a bare partial count."""
    def show(key):
        if not isinstance(usage, dict):
            value = getattr(usage, key + "_tokens")
            return value if type(value) is int and value >= 0 else "未知"
        value = usage[key]
        return value if value is not None else f"未知（已知 {usage['known_' + key]}）"

    cache = f"（命中缓存 {usage['cached']}）" if isinstance(usage, dict) and usage["cached"] else ""
    return f"输入 {show('prompt')}{cache} · 输出 {show('completion')} tokens"


class AnswerUsage:
    """One instance per run. Record each attempt once, including retries and partial results."""

    def __init__(self):
        self.started = perf_counter()
        self.prompt = self.completion = self.cached = 0
        self.prompt_known = self.completion_known = True
        self.fallback_from = self.fallback_to = ""

    def record(self, usage: Usage | dict | None) -> None:
        if usage is None:  # No routing request. An attempted call with missing counts is different.
            return
        get = usage.get if isinstance(usage, dict) else lambda key: getattr(usage, key, None)
        prompt, completion, cached = get("prompt_tokens"), get("completion_tokens"), get("cached_tokens")
        if type(prompt) is int and prompt >= 0:
            self.prompt += prompt
        else:
            self.prompt_known = False
        if type(completion) is int and completion >= 0:
            self.completion += completion
        else:
            self.completion_known = False
        if type(cached) is int and cached >= 0:
            self.cached += cached
        if get("fallback_to"):
            self.fallback_from = get("fallback_from") or self.fallback_from
            self.fallback_to = get("fallback_to")

    def snapshot(self) -> dict:
        return {
            "prompt": self.prompt if self.prompt_known else None,
            "completion": self.completion if self.completion_known else None,
            "cached": self.cached,
            "known_prompt": self.prompt,
            "known_completion": self.completion,
            "complete": self.prompt_known and self.completion_known,
        }

    def fields(self, model: str) -> dict:
        result = {"model": self.fallback_to or model, "usage": self.snapshot(),
                  "elapsed_ms": round((perf_counter() - self.started) * 1000)}
        if self.fallback_to:
            result["fallback"] = {"from": self.fallback_from or model, "to": self.fallback_to}
        return result

    def completed(self, model: str, summary: str, *, steps: int, tool_calls: int,
                  agent_state: dict | None = None, worker_model: str | None = None) -> dict:
        event = {"type": "run.completed", "steps": steps, "tool_calls": tool_calls, **self.fields(model)}
        if agent_state is not None:
            event["agent_state"] = agent_state
        label = model
        if self.fallback_to:
            label = f"{self.fallback_from or model} → {self.fallback_to}（本地回退云端）"
        if worker_model and worker_model != model:
            label += f"（子代理 {worker_model}）"
        event["summary"] = f"{summary} · {label} · {token_text(event['usage'])}"
        return event
