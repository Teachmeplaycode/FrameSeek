"""Exercise the packaged stdio command through pipes without a model, IDE, or network."""
import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from modules.agent_runtime.mcp import MAX_LINE, Session

ENTRY = Path(__file__).resolve().parents[1] / "frameseek"


def rpc(request_id, method, **params):
    return {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}


def initialize(version="2025-11-25"):
    return rpc(1, "initialize", protocolVersion=version, capabilities={}, clientInfo={"name": "test", "version": "1"})


READY = {"jsonrpc": "2.0", "method": "notifications/initialized"}


def call(request_id, **args):
    return rpc(request_id, "tools/call", name="bank.inspect", arguments=args)


def exchange(tmp_path, *messages):
    root = tmp_path / "papers"
    root.mkdir(exist_ok=True)
    guard = tmp_path / "sitecustomize.py"
    guard.write_text(
        "import os, sys, socket\n"
        "def check(event, args):\n"
        # Only the standard library's Windows asyncio wakeup pair can bind/connect.
        "    if event in ('socket.connect', 'socket.bind') and sys._getframe(1).f_code is socket.socketpair.__code__:\n"
        "        return\n"
        "    if event in ('socket.connect', 'socket.bind', 'socket.getaddrinfo', 'sqlite3.connect'):\n"
        "        os._exit(77)\n"
        "    if event == 'open' and isinstance(args[0], str):\n"
        "        name = os.path.basename(args[0])\n"
        "        if name.startswith('.env') or name in ('desktop-config.json', 'PRIVATE.txt'):\n"
        "            os._exit(78)\n"
        "        if isinstance(args[1], str) and any(c in args[1] for c in 'wax+'):\n"
        "            os._exit(79)\n"
        "sys.addaudithook(check)\n", encoding="utf8",
    )
    env = dict(os.environ, PYTHONPATH=str(tmp_path), PYTHONDONTWRITEBYTECODE="1",
               GONGJING_CONFIG_DIR=str(tmp_path), GONGJING_DATA_DIR=str(tmp_path / "data"),
               REVIEW_RUNTIME_ROOT=str(tmp_path / "review"))
    lines = [m if isinstance(m, bytes) else json.dumps(m, ensure_ascii=False).encode("utf8") for m in messages]
    result = subprocess.run([sys.executable, str(ENTRY), "mcp", "--workspace", str(root)],
                            env=env, input=b"\n".join(lines) + b"\n", capture_output=True, timeout=15)
    assert result.returncode == 0, result.stderr
    assert not result.stderr and b"PRIVATE" not in result.stdout
    assert not (tmp_path / "data").exists() and not (tmp_path / "review").exists()
    return [json.loads(line) for line in result.stdout.splitlines()]


def test_real_stdio_negotiation_and_only_read_only_tool(tmp_path):
    directory = tmp_path / "papers" / "nested"
    directory.mkdir(parents=True)
    source = directory / "习题.md"
    content = "填空题\n1. ____和____\n答案：PRIVATE"
    source.write_text(content, encoding="utf8")
    (tmp_path / ".env.accounts").write_text("PRIVATE", encoding="utf8")
    hello, listing, response, pong = exchange(
        tmp_path, initialize(), READY, rpc(2, "tools/list"), call("item", path="nested/习题.md"), rpc(4, "ping"),
    )
    assert hello["result"]["protocolVersion"] == "2025-11-25"
    assert hello["result"]["capabilities"] == {"tools": {"listChanged": False}}
    [tool] = listing["result"]["tools"]
    assert tool["name"] == "bank.inspect" and tool["annotations"]["readOnlyHint"]
    assert tool["inputSchema"]["required"] == ["path"] and not tool["inputSchema"]["additionalProperties"]
    assert response["id"] == "item"
    result = response["result"]
    assert not result["isError"]
    data = result["structuredContent"]
    assert data == json.loads(result["content"][0]["text"])
    assert data["audit"]["tool"] == "bank.inspect" and data["data"]["blankWarnings"][0]["slots"] == 2
    assert pong == {"jsonrpc": "2.0", "id": 4, "result": {}}
    assert source.read_text("utf8") == content


def test_unknown_tools_bad_arguments_and_outside_paths_are_rejected(tmp_path):
    outside = tmp_path / "PRIVATE.txt"
    outside.write_text("PRIVATE", encoding="utf8")
    _, unknown, malformed, *reports = exchange(
        tmp_path, initialize(), READY,
        rpc(2, "tools/call", name="web.search", arguments={"query": "PRIVATE"}),
        rpc(3, "tools/call", name="bank.inspect", arguments=[]),
        call(4), call(5, path=123), call(6, path="file.txt", workspace="PRIVATE"),
        call(7, path="unknown.txt"), call(8, path="../PRIVATE.txt"), call(9, path=str(outside)),
        call(10, path=".env.accounts"), call(11, path="C:\\PRIVATE.txt"),
    )
    assert unknown["error"]["data"]["error"] == "unknown_tool"
    assert malformed["error"]["code"] == -32602
    assert all(row["result"]["isError"] for row in reports)
    errors = [row["result"]["structuredContent"]["error"] for row in reports]
    assert errors == ["invalid_arguments"] * 3 + ["not_found"] + ["permission_denied"] * 4


def test_symlink_and_replaced_root_do_not_widen_access(tmp_path):
    root = tmp_path / "papers"
    root.mkdir()
    try:
        (root / "outside").symlink_to(tmp_path, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("Creating test directory symlinks is not supported")
    _, reply = exchange(tmp_path, initialize(), READY, call(2, path="outside/PRIVATE.txt"))
    assert reply["result"]["structuredContent"]["error"] == "permission_denied"
    session = Session(root)
    asyncio.run(session.dispatch(initialize()))
    asyncio.run(session.dispatch(READY))
    root.rename(tmp_path / "before")
    root.mkdir()
    assert asyncio.run(session.dispatch(call(3, path="unknown.txt")))["error"]["code"] == -32001


def test_oversized_broken_and_uninitialized_requests_do_not_break_next_message(tmp_path):
    rows = exchange(
        tmp_path, b"{" + b"x" * (MAX_LINE * 2), b"broken-PRIVATE", b'{"id":NaN}', [], rpc(True, "ping"),
        rpc(0, "tools/list"), initialize("future"), rpc(2, "tools/list"), READY,
        {"jsonrpc": "2.0", "method": "tools/call", "params": {"name": "bank.inspect", "arguments": {}}},
        rpc(3, "PRIVATE"), rpc(4, "ping"),
    )
    assert [row["error"]["code"] for row in rows[:6]] == [-32600, -32700, -32700, -32600, -32600, -32002]
    assert rows[6]["result"]["protocolVersion"] == "2025-11-25"
    assert [row["error"]["code"] for row in rows[7:-1]] == [-32002, -32601]
    assert rows[-1]["id"] == 4 and rows[-1]["result"] == {}


def test_previous_mcp_version_receives_text_and_cli_requires_explicit_directory(tmp_path):
    hello, reply = exchange(tmp_path, initialize("2024-11-05"), READY, call(2, path="missing.txt"))
    assert hello["result"]["protocolVersion"] == "2024-11-05"
    assert "structuredContent" not in reply["result"]
    assert json.loads(reply["result"]["content"][0]["text"])["error"] == "not_found"
    for args in ([], ["--workspace", str(tmp_path / "missing")]):
        result = subprocess.run([sys.executable, str(ENTRY), "mcp", *args, "--json"],
                                input=b"", capture_output=True, timeout=10)
        assert result.returncode == 2 and not result.stdout
        assert not json.loads(result.stderr)["ok"]
