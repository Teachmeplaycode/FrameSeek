import json
import time

import pytest

from modules.runtime import log


@pytest.fixture(autouse=True)
def detach(tmp_path, monkeypatch):
    monkeypatch.setenv("GONGJING_DATA_DIR", str(tmp_path / "data"))
    yield
    log.logger.handlers.clear()  # later tests must not write into this test's folder


def records(folder):
    return [json.loads(line) for path in folder.glob("*.jsonl") for line in path.read_text().splitlines()]


def test_events_are_json_lines_with_a_console_summary(tmp_path, capsys, monkeypatch):
    old = tmp_path / "2020-01-01.jsonl"
    old.write_text("{}\n")
    import os
    os.utime(old, (0, 0))
    log.setup(tmp_path)
    assert not old.exists()  # older than KEEP_DAYS
    # A real clock may still be just below the next millisecond after a
    # rounded timestamp has been written. Exercise this exact CI boundary.
    monkeypatch.setattr(log.time, "time", lambda: 1797321551.147941)
    log.event("answer", status="done", elapsed_ms=12300, prompt_tokens=35000, completion_tokens=800,
              tools=[{"name": "audience.danmaku", "ms": 40, "ok": True, "count": 3}])
    try:
        raise ValueError("坏了")
    except ValueError as exc:
        log.error("link.frames", exc, job_id="j1")
    rows = records(tmp_path)
    assert rows[0]["event"] == "answer" and rows[0]["prompt_tokens"] == 35000
    assert rows[0]["ts"] == 1797321551.148
    assert rows[1] == rows[1] | {"event": "error", "where": "link.frames", "type": "ValueError", "message": "坏了", "job_id": "j1"}
    assert "raise ValueError" in rows[1]["trace"]
    err = capsys.readouterr().err
    assert "[log] answer status=done 12.3s 35.0k→0.8k tokens tools=audience.danmaku" in err


def test_track_times_each_tool_call():
    from app import track

    calls = {}
    for e in [{"type": "tool_call.started", "call_id": "t1", "tool_name": "web.search", "t": 1.0},
              {"type": "tool_call.output", "call_id": "t1", "exit_code": 1, "t": 2.0},
              {"type": "tool_call.completed", "call_id": "t1", "result_count": 0, "t": 2.5},
              {"type": "tool_call.started", "call_id": "t2", "tool_name": "frames.view", "t": 3.0},
              {"type": "tool_call.completed", "call_id": "t2", "result_count": 4, "t": 3.2}]:
        track(calls, e)
    assert calls["t1"] == calls["t1"] | {"name": "web.search", "ms": 1500, "ok": False, "count": 0}
    assert calls["t2"] == calls["t2"] | {"ms": 200, "ok": True, "count": 4}


def test_stats_report_summarizes():
    from scripts.operations.log_stats import report

    now = time.time()
    rows = [
        {"ts": now, "event": "answer", "status": "done", "elapsed_ms": 10000, "prompt_tokens": 30000, "completion_tokens": 500,
         "model": "m", "tools": [{"name": "web.search", "ms": 2000, "ok": True}]},
        {"ts": now, "event": "answer", "status": "error", "code": "timeout", "elapsed_ms": 60000, "prompt_tokens": 10000,
         "completion_tokens": 0, "tools": [{"name": "web.search", "ms": 4000, "ok": False}]},
        {"ts": now, "event": "link.resolve", "ok": False, "code": "login_expired"},
        {"ts": now, "event": "error", "where": "/api/x", "type": "KeyError", "message": "k", "trace": "tb"},
    ]
    text = report(rows, show_errors=True)
    assert "## 回答  2 次" in text and "done 1" in text and "timeout 1" in text
    assert "web.search" in text and "失败原因：login_expired 1" in text
    assert "1 个未处理" in text and "tb" in text


def test_partial_answer_usage_survives_logging_and_stats(tmp_path, monkeypatch, capsys):
    import asyncio
    from types import SimpleNamespace
    import app
    from scripts.operations.log_stats import report

    job = SimpleNamespace(id="job", video=SimpleNamespace(platform="test"))
    monkeypatch.setattr(app, "find_job", lambda _: job)
    monkeypatch.setattr(app, "get_llm", lambda: object())
    monkeypatch.setattr(app, "get_decider", lambda: None)
    monkeypatch.setattr(app, "store", SimpleNamespace(history=lambda _: [], framed=lambda _: [], add_message=lambda *a, **kw: None))

    async def run(*args, **kwargs):
        yield {"type": "assistant.message.delta", "delta": "answer"}
        yield {"type": "run.completed", "model": "test", "usage": {
            "prompt": None, "completion": 20, "known_prompt": 1234, "known_completion": 20, "complete": False}}

    monkeypatch.setattr(app, "run_agent", run)
    monkeypatch.setattr(app, "with_evidence", lambda gen, *args: gen)
    log.setup(tmp_path)

    async def consume():
        response = await app.agent_run(app.AgentRequest(video_id="job", question="test"))
        return [item async for item in response.body_iterator]

    assert asyncio.run(consume())
    row = next(r for r in records(tmp_path) if r["event"] == "answer")
    assert row["prompt_tokens"] is None and row["known_prompt_tokens"] == 1234
    assert row["known_completion_tokens"] == 20 and row["usage_complete"] is False
    assert "未知（已知 1.2k）" in capsys.readouterr().err
    text = report([row], False)
    assert "输入已知共 1234 tokens" in text and "不完整 1/1" in text
    assert "完整字段均值 未知" in text and "输出已知共 20 tokens" in text


def test_stats_never_double_adds_known_counts_or_zero_fills_unknown():
    from scripts.operations.log_stats import report
    rows = [{"event": "answer", "status": "error", "prompt_tokens": 1000, "known_prompt_tokens": 1000,
             "completion_tokens": None, "known_completion_tokens": 5, "usage_complete": False},
            {"event": "answer", "status": "error", "prompt_tokens": None, "completion_tokens": None}]
    text = report(rows, False)
    assert "输入已知共 1000 tokens" in text and "输出已知共 5 tokens" in text
    assert "完整字段均值 1.0k，完整 1/2" in text and "不完整 2/2" in text


def test_console_emit_tolerates_broken_closed_or_missing_stderr(tmp_path, monkeypatch):
    import errno
    import io
    import sys

    log.setup(tmp_path)

    class BrokenStderr:
        closed = False

        def write(self, _text):
            raise OSError(errno.EINVAL, "Invalid argument")

    monkeypatch.setattr(sys, "stderr", BrokenStderr())
    log.event("upload", job_id="j-broken", size=1024, duration=12.5)

    closed_stream = io.StringIO()
    closed_stream.close()
    monkeypatch.setattr(sys, "stderr", closed_stream)
    log.event("upload", job_id="j-closed", size=2048, duration=5.0)

    monkeypatch.setattr(sys, "stderr", None)
    log.event("upload", job_id="j-none", size=4096, duration=8.0)

    rows = records(tmp_path)
    assert [r["job_id"] for r in rows] == ["j-broken", "j-closed", "j-none"]
    assert all(r["event"] == "upload" for r in rows)


def test_upload_video_succeeds_when_stderr_write_fails(tmp_path, monkeypatch):
    import errno
    import sys
    from types import SimpleNamespace
    from fastapi.testclient import TestClient
    import app

    log.setup(tmp_path / "logs")
    monkeypatch.setattr(app, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(app, "prune", lambda *_a, **_kw: None)
    monkeypatch.setattr(app.visitors, "check_platform", lambda _p: None)
    monkeypatch.setattr(app.visitors, "owner", lambda: "local")
    monkeypatch.setattr(app.member_service, "charge", lambda _k: None)

    async def fake_resolve_file(path, name):
        return SimpleNamespace(
            platform=app.LOCAL,
            video_id="local-1",
            title=name,
            duration=15.0,
            url="",
            description="",
            author="",
            cover="",
            public=lambda: {"platform": app.LOCAL, "title": name, "duration": 15.0},
        )

    async def noop(*_args, **_kwargs):
        return None

    def fake_start_sampling(job, _plan):
        job.screentext = SimpleNamespace(summary=lambda: {})
        return noop()

    monkeypatch.setattr(app, "resolve_file", fake_resolve_file)
    monkeypatch.setattr(app, "start_sampling", fake_start_sampling)
    monkeypatch.setattr(app, "transcribe", noop)
    monkeypatch.setattr(app, "find_cuts", noop)
    monkeypatch.setattr(app, "read_screen", noop)
    monkeypatch.setattr(app.chapter_service, "start", lambda _job: None)
    from modules.store.sessions import SessionStore
    store = SessionStore(tmp_path / "db.sqlite3")
    monkeypatch.setattr(store, "create", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(app, "store", store)

    class BrokenStderr:
        closed = False

        def write(self, _text):
            raise OSError(errno.EINVAL, "Invalid argument")

    monkeypatch.setattr(sys, "stderr", BrokenStderr())

    with TestClient(app.app) as client:
        resp = client.post("/api/videos", files={"file": ("demo.mp4", b"fake-mp4-bytes", "video/mp4")})

    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload.get("job_id")
    rows = records(tmp_path / "logs")
    upload_rows = [r for r in rows if r["event"] == "upload"]
    assert len(upload_rows) == 1
    assert upload_rows[0]["job_id"] == payload["job_id"]
    assert upload_rows[0]["size"] == len(b"fake-mp4-bytes")
