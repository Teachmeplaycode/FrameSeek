import asyncio
import json
from types import SimpleNamespace

import pytest
from pydantic import BaseModel, Field

from modules.agent_runtime import Runtime, ToolFailure, build_runtime


class Lookup(BaseModel):
    number: int = Field(ge=1, le=5)


async def lookup(args):
    return {"answer": args.number, "private": "never log this"}


def test_declared_and_effective_tools_respect_scene_and_network_switch(monkeypatch, tmp_path):
    monkeypatch.setenv("LLM_WEB", "off")
    rt = build_runtime(workspace=tmp_path, allow_network=True)
    assert [item["name"] for item in rt.describe()] == ["bank.inspect"]
    bank, web = rt.describe(available_only=False)
    assert bank["needsWorkspace"] and bank["inputSchema"]["required"] == ["path"]
    assert not bank["write"] and not bank["network"]
    assert web["network"] and not web["available"] and web["reason"] == "network_disabled"
    assert web["inputSchema"]["additionalProperties"] is False
    assert asyncio.run(rt.call("web.search", {"query": "no call"})).error == "network_disabled"
    monkeypatch.setenv("LLM_WEB", "on")
    assert len(rt.describe()) == 2
    assert build_runtime(scene="mcp", allow_network=True).describe() == []
    assert build_runtime().describe() == []


def test_typed_custom_handlers_are_scoped_and_unknown_commands_are_not_executed():
    rt = Runtime(max_steps=8)
    rt.register("study.lookup", Lookup, lookup, description="单题只读核查")
    rt.register("study.edit", Lookup, lookup, description="编辑", write=True)
    rt.register("study.other", Lookup, lookup, description="仅命令行", scenes=["cli"])
    with pytest.raises(ValueError):
        rt.register("study.lookup", Lookup, lookup, description="覆盖")
    for value in [{"number": True}, {"number": "2"}, {"number": 0}, {"number": 2, "run": "unsupported"}]:
        assert asyncio.run(rt.call("study.lookup", value)).error == "invalid_arguments"
    assert asyncio.run(rt.call("study.edit", {"number": 1})).error == "permission_denied"
    assert asyncio.run(rt.call("study.other", {"number": 1})).error == "permission_denied"
    assert asyncio.run(rt.call("arbitrary private request", {})).error == "unknown_tool"
    result = asyncio.run(rt.call("study.lookup", {"number": 3}))
    assert result.ok and result.data["answer"] == 3 and result.audit["evidenceCount"] == 1
    assert result.audit["step"] == 8 and result.audit["stage"] == "execute"
    assert "private" not in json.dumps(rt.audit) and "never log" not in json.dumps(rt.audit)
    assert asyncio.run(rt.call("study.lookup", {"number": 3})).error == "step_limit"


def test_call_reserves_a_step_before_await_and_records_cancellation():
    async def scenario():
        started = asyncio.Event()

        async def wait(args):
            started.set()
            await asyncio.Event().wait()

        runtime = Runtime(max_steps=1)
        runtime.register("study.block", Lookup, wait, description="等待")
        task = asyncio.create_task(runtime.call("study.block", {"number": 1}))
        await asyncio.wait_for(started.wait(), 1)
        assert (await runtime.call("study.block", {"number": 1})).error == "step_limit"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert runtime.audit[0]["status"] == "cancelled"
    asyncio.run(scenario())


@pytest.mark.parametrize("per_tool,total", [(0.02, 2), (2, 0.02)])
def test_total_and_individual_time_limits(per_tool, total):
    async def blocked(args):
        await asyncio.Event().wait()
    rt = Runtime(max_seconds=total)
    rt.register("study.wait", Lookup, blocked, description="等待", timeout=per_tool)
    assert asyncio.run(rt.call("study.wait", {"number": 2})).error == "timeout"


@pytest.mark.parametrize("error,code", [(ValueError("private"), "tool_error"), (ToolFailure("private"), "tool_error"),
                                        (ToolFailure("unavailable"), "unavailable")])
def test_handler_exceptions_are_redacted(error, code):
    async def broken(args):
        raise error
    rt = Runtime()
    rt.register("study.fail", Lookup, broken, description="失败")
    result = asyncio.run(rt.call("study.fail", {"number": 1}))
    assert not result.ok and result.error == code
    assert "private" not in json.dumps(result.as_dict())


def test_bank_tool_reuses_offline_inspection_and_rejects_unbound_files(tmp_path):
    root = tmp_path / "input"
    root.mkdir()
    path = root / "bank.md"
    text = "填空题\n1. ____ 与 ____\n答案：第一个"
    path.write_text(text, encoding="utf8")
    runtime = build_runtime(workspace=root, scene="cli", max_steps=12)
    result = asyncio.run(runtime.call("bank.inspect", {"path": path.name}))
    assert result.ok and result.data["blankWarnings"][0]["slots"] == 2
    assert path.read_text(encoding="utf8") == text
    assert "bank.md" not in json.dumps(runtime.audit)
    assert asyncio.run(runtime.call("bank.inspect", {"path": "missing.txt"})).error == "not_found"
    (root / "bad.pdf").write_bytes(b"")
    assert asyncio.run(runtime.call("bank.inspect", {"path": "bad.pdf"})).error == "invalid_file"
    for forbidden in [str(path), "../bank.md", "C:/bank.md", ".env", "a/.hidden.md", "."]:
        assert asyncio.run(runtime.call("bank.inspect", {"path": forbidden})).error == "permission_denied"
    assert asyncio.run(build_runtime().call("bank.inspect", {"path": path.name})).error == "permission_denied"


def test_directory_symlinks_do_not_expand_workspace(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    (tmp_path / "private.md").write_text("not a question bank")
    try:
        (root / "linked").symlink_to(tmp_path, target_is_directory=True)
    except OSError:
        pytest.skip("Cannot create test symlink on this platform")
    runtime = build_runtime(workspace=root)
    assert asyncio.run(runtime.call("bank.inspect", {"path": "linked/private.md"})).error == "permission_denied"


def test_web_search_checks_arguments_filters_unusable_hits_and_does_not_log_input(monkeypatch):
    from modules.agent import web
    monkeypatch.setenv("LLM_WEB", "on")
    calls = []

    async def search(query, limit):
        calls.append((query, limit))
        return [web.SearchResult("empty", "https://example.org", "  "),
                web.SearchResult("bad", "other", "summary"),
                web.SearchResult("ok", "https://example.org", "snippet", 3),
                web.SearchResult("again", "https://example.org", "other")]

    monkeypatch.setattr(web, "search", search)
    rt = build_runtime(allow_network=True)
    for args in [{"query": " "}, {"query": "q", "limit": 11}, {"query": "q", "extra": "x"}]:
        assert asyncio.run(rt.call("web.search", args)).error == "invalid_arguments"
    assert not calls
    result = asyncio.run(rt.call("web.search", {"query": "private query", "limit": 4}))
    assert result.data == [{"title": "ok", "url": "https://example.org", "snippet": "snippet",
                            "site": "", "date": "", "authority": 3}]
    assert result.audit["evidenceCount"] == 1
    assert calls == [("private query", 4)]
    assert "private" not in json.dumps(rt.audit)
    assert asyncio.run(rt.call("web.search", {"query": "x", "limit": 1})).error == "empty_result"

    async def failed(query, limit):
        raise web.WebError("private")
    monkeypatch.setattr(web, "search", failed)
    assert asyncio.run(rt.call("web.search", {"query": "x"})).error == "unavailable"


def test_skill_can_only_narrow_permissions(monkeypatch):
    scope = SimpleNamespace(id="study.tutor", tools=("web.search",), scenes=("study",))
    assert build_runtime(skill=scope).describe() == []
    monkeypatch.setenv("LLM_WEB", "on")
    assert build_runtime(skill=scope, allow_network=True, scene="cli").describe() == []
    assert [t["name"] for t in build_runtime(skill=scope, allow_network=True).describe()] == ["web.search"]
