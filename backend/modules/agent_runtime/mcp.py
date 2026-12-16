"""A serial stdio MCP server. Each call gets one local, read-only tool invocation."""
from __future__ import annotations

import io
import json
import os
from contextlib import redirect_stdout
from pathlib import Path
from typing import BinaryIO

from .builtin import build_runtime

VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
MAX_LINE = 64 * 1024
TOOL = "bank.inspect"


def _failure(code: int, message: str, request_id=None, reason: str | None = None):
    error = {"code": code, "message": message}
    if reason:
        error["data"] = {"error": reason}
    return {"jsonrpc": "2.0", "id": request_id, "error": error}


def _tool(tool):
    return {"name": tool["name"], "description": tool["description"], "inputSchema": tool["inputSchema"],
            "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}}


class Session:
    def __init__(self, workspace: Path):
        if not workspace.is_dir() or workspace.is_symlink():
            raise NotADirectoryError()
        self.root = workspace.resolve(strict=True)
        self.identity = self.root.stat()
        self.version = None
        self.ready = False

    def _runtime(self):
        # A long-lived client must not follow a replaced workspace to another directory.
        if self.root.resolve(strict=True) != self.root or not os.path.samestat(self.identity, self.root.stat()):
            raise NotADirectoryError()
        return build_runtime(scene="mcp", workspace=self.root, max_steps=1, allow_network=False)

    async def dispatch(self, request):
        if (not isinstance(request, dict) or request.get("jsonrpc") != "2.0"
                or not isinstance(request.get("method"), str) or "result" in request or "error" in request):
            return _failure(-32600, "Invalid Request")
        method = request["method"]
        params = request.get("params", {})
        if "id" not in request:
            if method == "notifications/initialized" and self.version and isinstance(params, dict):
                self.ready = True
            return None
        request_id = request["id"]
        if type(request_id) not in (str, int):
            return _failure(-32600, "Invalid Request")
        if not isinstance(params, dict):
            return _failure(-32602, "Invalid params", request_id, "invalid_arguments")

        if method == "initialize":
            version = params.get("protocolVersion")
            if (self.version or not isinstance(version, str) or not isinstance(params.get("capabilities"), dict)
                    or not isinstance(params.get("clientInfo"), dict)):
                return _failure(-32602, "Invalid initialization", request_id, "invalid_arguments")
            self.version = version if version in VERSIONS else VERSIONS[0]
            result = {"protocolVersion": self.version, "capabilities": {"tools": {"listChanged": False}},
                      "serverInfo": {"name": "frameseek", "version": "0.1.0"}}
        elif method == "ping":
            result = {}
        elif not self.ready:
            return _failure(-32002, "Server not initialized", request_id)
        elif method in ("tools/list", "tools/call"):
            try:
                runtime = self._runtime()
            except (OSError, RuntimeError):
                return _failure(-32001, "Workspace unavailable", request_id, "permission_denied")
            allowed = [_tool(tool) for tool in runtime.describe()
                       if tool["name"] == TOOL and not tool["write"] and not tool["network"]]
            if method == "tools/list":
                result = {"tools": allowed}
            else:
                if not isinstance(params.get("name"), str) or not isinstance(params.get("arguments", {}), dict):
                    return _failure(-32602, "Invalid params", request_id, "invalid_arguments")
                if not allowed or params["name"] != TOOL:
                    return _failure(-32602, "Unknown tool", request_id, "unknown_tool")
                report = await runtime.call(TOOL, params.get("arguments", {}))
                payload = report.as_dict()
                result = {"isError": not report.ok,
                          "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}]}
                if self.version >= "2025-06-18":
                    result["structuredContent"] = payload
        else:
            return _failure(-32601, "Method not found", request_id)
        return {"jsonrpc": "2.0", "id": request_id, "result": result}


def _invalid_constant(_):
    raise ValueError()


async def serve(workspace: Path, reader: BinaryIO, writer: BinaryIO):
    session = Session(workspace)
    while line := reader.readline(MAX_LINE + 1):
        if len(line) > MAX_LINE:
            while line and not line.endswith(b"\n"):
                line = reader.readline(MAX_LINE + 1)
            response = _failure(-32600, "Request too large")
        else:
            try:
                request = json.loads(line.decode("utf8"), parse_constant=_invalid_constant)
            except (ValueError, RecursionError):
                response = _failure(-32700, "Parse error")
            else:
                # Keep Python diagnostics from optional document readers out of the protocol.
                with redirect_stdout(io.StringIO()):
                    response = await session.dispatch(request)
        if response is not None:
            writer.write(json.dumps(response, separators=(",", ":")).encode("ascii") + b"\n")
            writer.flush()
