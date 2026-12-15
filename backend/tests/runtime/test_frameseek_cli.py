"""CLI contracts, local-only diagnostics and an interrupted import on an isolated HTTP server."""
import asyncio
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest
import uvicorn
from fastapi import FastAPI

from modules.agent_runtime import cli, desktop
from modules.study.recall.ai_import import AiImportService, create_ai_router
from modules.study.recall.import_progress import digest

ENTRY = Path(__file__).resolve().parents[2] / "frameseek"
HEALTH = {"ok": True, "public": False, "version": "fixture", "platforms": [], "ffmpeg": False,
          "model": "PRIVATE-MODEL-NAME", "agent_mode": "classic", "routing": {"hidden": "PRIVATE"}}


def run_cli(*args, code=0, isolated=False):
    result = subprocess.run([sys.executable, *(["-S"] if isolated else []), str(ENTRY), *map(str, args), "--json"],
                            timeout=15, text=True, capture_output=True)
    assert result.returncode == code, result.stderr
    assert not (result.stdout if code else result.stderr)
    output = result.stderr if code else result.stdout
    assert "PRIVATE" not in output
    return json.loads(output)


def test_direct_entrypoint_tools_skills_bank_and_usage(tmp_path):
    file = tmp_path / "练习.md"
    original = "填空题\n1. ____ 和 ____\n答案：PRIVATE"
    file.write_text(original, encoding="utf8")
    tools = run_cli("tools", "list", "--workspace", tmp_path)["tools"]
    assert [item["name"] for item in tools if item["available"]] == ["bank.inspect"]
    report = run_cli("bank", "inspect", file)["data"]
    assert report["blankWarnings"][0]["slots"] == 2
    assert run_cli("skills", "run", "study.bank", "--file", file)["data"] == report
    assert file.read_text("utf8") == original
    assert run_cli("skills", "show", "study.bank")["instructions"]
    assert run_cli("skills", "run", "study.tutor", "--file", file, code=2)["error"] == "invalid_skill"
    assert run_cli("skills", "run", "study.verify", "--query", "PRIVATE", code=3)["error"] == "network_disabled"
    assert run_cli("tasks", "resume", "abc", code=2)["error"] == "invalid_arguments"
    assert run_cli("tasks", "show", "../PRIVATE", "--port", "45678", code=2)["error"] == "invalid_arguments"
    assert run_cli("doctor", "--port", "PRIVATE", code=2)["error"] == "invalid_port"
    assert run_cli("bank", "inspect", file.with_name("missing.md"), code=1)["error"] == "not_found"
    assert run_cli("PRIVATE", code=2)["error"] == "invalid_arguments"


def test_cli_user_skill_and_damage_diagnostic(tmp_path):
    local = {"id": "local.test", "tools": ["bank.inspect"], "scenes": ["cli"],
             "description": "复查原文", "completion": "给出行号"}
    (tmp_path / "local.test.json").write_text(json.dumps(local), encoding="utf8")
    (tmp_path / "local.test.md").write_text("只读检查", encoding="utf8")
    (tmp_path / "broken.json").write_text("invalid", encoding="utf8")
    file = tmp_path / "test.md"
    file.write_text("1. 例题", encoding="utf8")
    directory = ["--skills-dir", tmp_path]
    result = run_cli("skills", "list", *directory)
    assert result["issues"][0]["file"] == "broken.json"
    assert [skill["id"] for skill in result["skills"] if not skill["builtin"]] == ["local.test"]
    assert run_cli("skills", "show", "local.test", *directory)["instructions"] == "只读检查"
    assert run_cli("skills", "run", "local.test", "--file", file, *directory)["audit"]["skill"] == "local.test"


def test_doctor_without_dependencies_or_service_does_not_create_directories(tmp_path, monkeypatch):
    monkeypatch.delenv("GONGJING_DATA_DIR", raising=False)
    monkeypatch.delenv("FRAMESEEK_PORT", raising=False)
    report = run_cli("doctor", "--desktop-dir", tmp_path, code=3, isolated=True)
    assert not report["dependencies"]["pydantic"] and report["hints"] and not report["dataDirExists"]
    assert report["service"]["port"] == 41890
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        report = run_cli("doctor", "--port", sock.getsockname()[1], "--desktop-dir", tmp_path, code=3)
    assert not report["service"]["connected"] and report["service"]["modelConfigured"] is None
    assert not list(tmp_path.iterdir())


def test_desktop_discovery_and_sanitized_doctor(monkeypatch, tmp_path):
    config = tmp_path / "desktop-config.json"
    config.write_text('{"preferredPort":41912,"local":"PRIVATE"}', encoding="utf8")
    monkeypatch.delenv("FRAMESEEK_PORT", raising=False)
    assert desktop.port_for(None, tmp_path) == (41912, "desktop")
    monkeypatch.setenv("FRAMESEEK_PORT", "43811")
    assert desktop.port_for(None, tmp_path) == (43811, "environment")
    assert desktop.port_for("42513", tmp_path) == (42513, "argument")
    mock = httpx.MockTransport(lambda _: httpx.Response(200, json={**HEALTH, "model": None}))
    monkeypatch.setattr(desktop, "_client", lambda _: httpx.Client(base_url="http://127.0.0.1", transport=mock))
    monkeypatch.setattr(desktop, "find_spec", lambda name: None if name in {"fitz", "PIL"} else True)
    report = desktop.doctor(41912, "desktop", tmp_path)
    assert report["ok"] and not report["service"]["modelConfigured"]
    assert not report["components"]["PIL"] and desktop.INSTALL in report["hints"]
    assert any("文本模型" in hint for hint in report["hints"])
    assert "PRIVATE" not in json.dumps(report)


@pytest.mark.parametrize("bad", [302, 403, 200])
def test_foreign_service_never_receives_task_request(monkeypatch, tmp_path, bad):
    requests = []

    def handler(request):
        requests.append(request.url.path)
        return httpx.Response(bad, headers={"Location": "http://example.invalid/"}, json={**HEALTH, "public": True})

    monkeypatch.setattr(desktop, "_client", lambda _: httpx.Client(base_url="http://127.0.0.1",
                                                                  transport=httpx.MockTransport(handler)))
    with pytest.raises(desktop.ClientError, match="本机帧寻"):
        desktop.tasks(12345, "resume", "abc", tmp_path / "missing.txt")
    assert requests == ["/api/health"]


def test_cancel_and_show_discard_private_content(monkeypatch, capsys):
    def handler(request):
        if request.url.path == "/api/health":
            return httpx.Response(200, json=HEALTH)
        status = "cancelled" if request.url.path.endswith("/cancel") else "processing"
        return httpx.Response(200, json={"id": "abc", "status": status, "error": "PRIVATE",
                                         "sourceFile": "PRIVATE", "result": {"questions": ["PRIVATE"]}})

    monkeypatch.setattr(desktop, "_client", lambda _: httpx.Client(base_url="http://127.0.0.1",
                                                                  transport=httpx.MockTransport(handler)))
    assert cli.main(["--json", "tasks", "cancel", "abc", "--port", "12345"]) == 0
    assert json.loads(capsys.readouterr().out)["task"] == {"id": "abc", "status": "cancelled", "canResume": False}


def test_cli_resume_after_restart_via_real_local_import_route(tmp_path, monkeypatch):
    # No external traffic, real deployment, user database, or saved credentials.
    monkeypatch.delenv("FRAMESEEK_PORT", raising=False)
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.invalid:8000")
    monkeypatch.setenv("NO_PROXY", "")
    path, source = tmp_path / "test.db", tmp_path / "PRIVATE.txt"
    content = "1. PRIVATE 的例子是什么？".encode()
    job_id = "job-1"
    previous = AiImportService(path)
    previous.put_job({"id": job_id, "status": "processing", "stage": "整理题目", "fileImport": True,
                      "createdAt": time.time(), "attempt": 1, "mode": "questions", "sourceFile": source.name,
                      "sourceDigest": digest(content), "requestedInspectionTools": ["organize_questions"]})
    calls = []

    def upstream(request):
        calls.append(request.url.path)
        question = {"type": "short", "stem": "PRIVATE 的例子是什么？", "answer": "文本",
                    "sourceLabel": "1", "answerSource": "source", "explanation": "依据原文"}
        result = json.dumps({"questions": [question], "hasMore": False})
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": result}}]})

    service = AiImportService(path, transport=httpx.MockTransport(upstream))
    service.store.save({"provider": "openai", "generator": "api", "baseUrl": "https://model.test/v1",
                        "model": "mock-model", "apiKey": "mock-test"})
    assert service.get_job(job_id)["errorKind"] == "interrupted"
    app = FastAPI()
    app.get("/api/health")(lambda: HEALTH)
    app.include_router(create_ai_router(service), prefix="/api/study/recall")

    async def run():
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
            (tmp_path / "desktop-config.json").write_text(json.dumps({"preferredPort": port}), encoding="utf8")
            config = uvicorn.Config(app, log_config=None, lifespan="off", ws="none", access_log=False)
            server = uvicorn.Server(config)
            running = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                async with asyncio.timeout(5):
                    while not server.started:
                        await asyncio.sleep(0.01)
                local = ["--desktop-dir", tmp_path]
                doctor = await asyncio.to_thread(run_cli, "doctor", *local)
                assert doctor["service"]["modelConfigured"] and doctor["service"]["portSource"] == "desktop"
                show = ["tasks", "show", job_id, *local]
                state = (await asyncio.to_thread(run_cli, *show))["task"]
                assert state["canResume"] and state["status"] == "failed"
                resume = ["tasks", "resume", job_id, "--file", source, *local]
                source.write_bytes(b"wrong")
                assert (await asyncio.to_thread(run_cli, *resume, code=1))["error"] == "wrong_original"
                assert not calls and service.get_job(job_id)["attempt"] == 1
                source.write_bytes(content)
                started = (await asyncio.to_thread(run_cli, *resume))["task"]
                assert started["id"] == job_id
                if task := service.tasks.get(job_id):
                    await asyncio.wait_for(task, 5)
                state = (await asyncio.to_thread(run_cli, *show))["task"]
                assert state["status"] == "complete" and state["questionCount"] == 1 and not state["canResume"]
                assert (await asyncio.to_thread(run_cli, *resume, code=1))["error"] == "not_resumable"
                assert len(calls) == 1 and service.get_job(job_id)["attempt"] == 2
            finally:
                server.should_exit = True
                await asyncio.wait_for(running, 5)

    asyncio.run(run())
