"""One request's tool bindings, permissions, time budget and content-free audit trail."""
from __future__ import annotations

import asyncio
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Protocol

from pydantic import BaseModel, ValidationError

SCENES = frozenset({"study", "cli", "mcp"})
NAME = re.compile(r"[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+")
MESSAGES = {
    "unknown_tool": "没有注册该工具",
    "invalid_arguments": "工具参数不符合声明",
    "permission_denied": "当前任务无权使用该工具或资源",
    "network_disabled": "当前任务或系统设置未启用联网",
    "step_limit": "已达到本次任务的工具调用上限",
    "timeout": "工具调用超时",
    "empty_result": "没有可用的证据",
    "unavailable": "服务或可选组件暂不可用",
    "not_found": "找不到指定的题库文件",
    "invalid_file": "无法读取题库，请检查文件类型、编码、大小和文字层",
    "tool_error": "工具执行失败",
}


class SkillScope(Protocol):
    id: str
    tools: tuple[str, ...]
    scenes: tuple[str, ...]


class ToolFailure(Exception):
    """Expose only a fixed code, never a provider exception or the original input."""


@dataclass(frozen=True)
class Result:
    ok: bool
    data: object
    error: str | None
    message: str
    audit: dict

    def as_dict(self) -> dict:
        return {"ok": self.ok, "data": self.data, "error": self.error, "message": self.message,
                "audit": dict(self.audit)}


@dataclass(frozen=True)
class Tool:
    name: str
    arguments: type[BaseModel]
    handler: Callable[[BaseModel], Awaitable[object]]
    description: str
    scenes: frozenset[str]
    network: bool
    write: bool
    timeout: float
    needs_workspace: bool


class Runtime:
    """Trusted Python code registers handlers. Model input only selects a name and typed arguments."""

    def __init__(self, *, scene: str = "study", skill: SkillScope | None = None,
                 allow_network: bool = False, max_steps: int = 6, max_seconds: float = 45,
                 has_workspace: bool = False):
        if scene not in SCENES or type(max_steps) is not int or not (1 <= max_steps <= 100 and 0 < max_seconds <= 600):
            raise ValueError("工具运行场景或预算无效")
        self.scene = scene
        self.skill = skill
        self.allow_network = allow_network is True
        self.has_workspace = has_workspace
        self.max_steps = max_steps
        self._deadline = time.monotonic() + max_seconds
        self._tools: dict[str, Tool] = {}
        self.audit: list[dict] = []

    def register(self, name: str, arguments: type[BaseModel],
                 handler: Callable[[BaseModel], Awaitable[object]], *, description: str,
                 scenes=("study", "cli"), network: bool = False, write: bool = False,
                 timeout: float = 15, needs_workspace: bool = False) -> None:
        if name in self._tools or not NAME.fullmatch(name) or len(name) > 80:
            raise ValueError("工具名称无效或已注册")
        scopes = frozenset(scenes)
        if not scopes or not scopes <= SCENES or not 0 < timeout <= 600 or not issubclass(arguments, BaseModel):
            raise ValueError("工具声明无效")
        self._tools[name] = Tool(name, arguments, handler, description, scopes, network, write, timeout, needs_workspace)

    def _denied(self, tool: Tool) -> str | None:
        # No mutation authority in the first release. A skill can only narrow a task's scope.
        if tool.write or self.scene not in tool.scenes or (tool.needs_workspace and not self.has_workspace):
            return "permission_denied"
        if self.skill and (self.scene not in self.skill.scenes or tool.name not in self.skill.tools):
            return "permission_denied"
        if tool.network:
            if self.scene == "mcp" or not self.allow_network:
                return "network_disabled"
            from modules.agent.tools import web_enabled
            if not web_enabled():
                return "network_disabled"
        return None

    def describe(self, *, available_only: bool = True) -> list[dict]:
        items = []
        for tool in self._tools.values():
            denied = self._denied(tool)
            if denied and available_only:
                continue
            schema = tool.arguments.model_json_schema()
            schema["additionalProperties"] = False
            items.append({"name": tool.name, "description": tool.description, "inputSchema": schema,
                          "scenes": sorted(tool.scenes), "network": tool.network, "write": tool.write,
                          "needsWorkspace": tool.needs_workspace, "timeout": tool.timeout,
                          "available": not denied, "reason": denied})
        return items

    async def call(self, name: str, arguments: dict) -> Result:
        start = time.monotonic()
        tool = self._tools.get(name) if isinstance(name, str) else None
        event = {"step": len(self.audit) + 1, "tool": tool.name if tool else "unknown",
                 "skill": self.skill.id if self.skill else None, "stage": "validate", "status": "running",
                 "evidenceCount": 0, "durationMs": 0}

        def finish(error=None, data=None):
            event.update(status=error or "ok", durationMs=int((time.monotonic() - start) * 1000))
            if not error:
                event["evidenceCount"] = len(data) if isinstance(data, list) else 1
            return Result(not error, data, error, MESSAGES.get(error, ""), dict(event))

        if len(self.audit) >= self.max_steps:
            return finish("step_limit")
        # Reserve a slot before the first await so concurrent calls cannot overspend.
        self.audit.append(event)
        if not tool:
            return finish("unknown_tool")
        if denied := self._denied(tool):
            return finish(denied)
        if not isinstance(arguments, dict):
            return finish("invalid_arguments")
        try:
            args = tool.arguments.model_validate(arguments, strict=True, extra="forbid")
        except ValidationError:
            return finish("invalid_arguments")
        remaining = min(tool.timeout, self._deadline - time.monotonic())
        if remaining <= 0:
            return finish("timeout")
        event["stage"] = "execute"
        try:
            async with asyncio.timeout(remaining):
                data = await tool.handler(args)
        except asyncio.CancelledError:
            finish("cancelled")
            raise
        except TimeoutError:
            return finish("timeout")
        except ToolFailure as exc:
            return finish(str(exc) if str(exc) in MESSAGES else "tool_error")
        except Exception:
            return finish("tool_error")
        if data is None or data == [] or data == {} or (isinstance(data, str) and not data.strip()):
            return finish("empty_result")
        return finish(data=data)
