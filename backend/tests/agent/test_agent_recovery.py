"""The web account's answer keeps running when the SSE transport detaches."""
import asyncio
import json
import socket
from contextlib import asynccontextmanager
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
import uvicorn
from fastapi import HTTPException

from modules.accounts import visitors
from modules.frames import FrameJob
from modules.store import SessionStore
from modules.video_source import ResolvedVideo


@asynccontextmanager
async def server(tmp_path, monkeypatch, fake_answer):
    import app

    store = SessionStore(tmp_path / "sessions.sqlite3")
    monkeypatch.setattr(app, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(app, "answering", set())
    monkeypatch.setattr(app, "answering_sessions", {})
    monkeypatch.setattr(app, "run_agent", fake_answer)
    monkeypatch.setattr(app, "get_llm", lambda: SimpleNamespace(config=SimpleNamespace(model="test")))
    monkeypatch.setattr(app, "get_decider", lambda: None)
    if hasattr(app, "agent_runs"):
        monkeypatch.setattr(app, "agent_runs", type(app.agent_runs)())
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("VISITOR_SECRET", "test-key")
    monkeypatch.setenv("PUBLIC_PATH", "")
    monkeypatch.delenv("OWNER_ACCOUNTS", raising=False)
    monkeypatch.delenv("PLAN_LIMITS", raising=False)

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        base = f"http://127.0.0.1:{sock.getsockname()[1]}"
        runtime = uvicorn.Server(uvicorn.Config(app.app, log_level="warning", lifespan="off", timeout_graceful_shutdown=1))
        worker = asyncio.create_task(runtime.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(4):
                while not runtime.started:
                    await asyncio.sleep(0.01)
            yield app, store, base
        finally:
            if hasattr(app, "agent_runs"):
                await app.agent_runs.shutdown()
            runtime.should_exit = True
            await worker
            store.close()


def job(app, store, name, owner, *, parent_id=None):
    video = ResolvedVideo("bilibili", name, f"https://example.invalid/{name}", name, 6, [])
    result = FrameJob(name, video, None, app.DATA_DIR / name, count=2)
    result.transcript, result.screentext = app.Transcript(), app.ScreenText()
    app.jobs[name] = result
    store.create(result, video.canonical_url, owner=owner, parent_id=parent_id)
    return {"video_id": name, "request_id": str(uuid4()), "question": f"Summarize {name}"}


async def login(client, name):
    response = await client.post("/api/auth/register", json={"name": name, "password": "test-password"})
    assert response.status_code == 200
    return visitors.verify(client.cookies.get(visitors.COOKIE), b"test-key")


def events(response):
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


async def first_event(response, lines=None):
    assert response.status_code == 200
    async for line in (lines if lines is not None else response.aiter_lines()):
        if line.startswith("data: "):
            return json.loads(line[6:])
    raise AssertionError("Answer stream ended before its first event")


def test_same_account_answers_resume_without_repeating_work(tmp_path, monkeypatch):
    async def scenario():
        releases = {name: asyncio.Event() for name in ("alpha", "bravo")}
        running = {name: asyncio.Event() for name in releases}
        calls = []

        async def model(job, *_args, **_kwargs):
            calls.append(job.id)
            running[job.id].set()
            yield {"type": "assistant.message.delta", "delta": f"{job.id}/partial"}
            await releases[job.id].wait()
            yield {"type": "assistant.message.delta", "delta": f"{job.id}/finished"}
            yield {"type": "run.completed"}

        async with server(tmp_path, monkeypatch, model) as (app, store, base):
            async with (httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as first,
                        httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as second):
                owner = await login(first, "fixture")
                second.cookies.update(first.cookies)
                left, right = (job(app, store, name, owner) for name in releases)
                async with first.stream("POST", "/api/agent/runs", json=left) as response:
                    partial = await first_event(response)
                    assert partial["seq"] == 0 and partial["delta"] == "alpha/partial"
                    right_reply = asyncio.create_task(second.post("/api/agent/runs", json=right))
                    await asyncio.wait_for(running["bravo"].wait(), 3)
                # A has disconnected. B can finish before A reconnects.
                releases["bravo"].set()
                right_events = events(await right_reply)
                assert right_events[-1]["type"] == "run.completed"
                assert right_events[0]["delta"] == "bravo/partial"
                assert all(event["run_id"] != partial["run_id"] for event in right_events)

                releases["alpha"].set()
                resumed = await first.post("/api/agent/runs?resume=true&since=1", json=left)
                assert resumed.status_code == 200
                replay = events(resumed)
                assert [event["seq"] for event in replay] == [1, 2]
                assert replay[0]["delta"] == "alpha/finished"
                assert replay[-1]["type"] == "run.completed"
                assert {event["run_id"] for event in replay} == {partial["run_id"]}
                # A repeat of the initial POST safely replays it without rerunning work.
                repeat = await second.post("/api/agent/runs", json=left)
                assert [event["seq"] for event in events(repeat)] == [0, 1, 2]
                assert calls == ["alpha", "bravo"]
                assert [row["role"] for row in store.messages("alpha")] == ["user", "assistant"]
                assert store.messages("alpha")[-1]["content"] == "alpha/partialalpha/finished"
                assert store.messages("alpha")[-1]["status"] == "done"
                quota = (await first.get("/api/health")).json()["user"]["questions"]
                assert quota["used"] == 2

    asyncio.run(scenario())


def test_explicit_stop_and_owner_bound_replay(tmp_path, monkeypatch):
    async def scenario():
        canceled = asyncio.Event()

        async def model(*_args, **_kwargs):
            yield {"type": "assistant.message.delta", "delta": "partial"}
            try:
                await asyncio.Future()
            finally:
                canceled.set()

        async with server(tmp_path, monkeypatch, model) as (app, store, base):
            async with (httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as owner_client,
                        httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as other):
                owner = await login(owner_client, "owner_fixture")
                await login(other, "other_fixture")
                body = job(app, store, "alpha", owner)
                stop_path = f"/api/agent/runs/{body['request_id']}/stop"
                async with owner_client.stream("POST", "/api/agent/runs?resume=true", json=body) as missing:
                    assert missing.status_code == 404
                assert (await owner_client.post("/api/agent/runs", json={**body, "request_id": "bad"})).status_code == 422
                async with owner_client.stream("POST", "/api/agent/runs", json=body) as response:
                    lines = response.aiter_lines()
                    first = await first_event(response, lines)
                    assert not canceled.is_set()
                    assert (await other.post("/api/agent/runs?resume=true&since=1", json=body)).status_code == 404
                    assert (await other.post(stop_path)).status_code == 404
                    conflict = await owner_client.post("/api/agent/runs?resume=true", json={**body, "question": "changed"})
                    assert conflict.status_code == 409

                    assert (await owner_client.post(stop_path)).status_code == 200
                    assert (await owner_client.post(stop_path)).status_code == 200
                    assert canceled.is_set()
                    [live_terminal] = [json.loads(line[6:]) async for line in lines if line.startswith("data: ")]
                    assert live_terminal["code"] == "stopped"
                refreshed = await owner_client.post("/api/agent/runs?resume=true&since=1", json=body)
                assert refreshed.status_code == 200
                [terminal] = events(refreshed)
                assert (terminal["seq"], terminal["run_id"], terminal["code"]) == (1, first["run_id"], "stopped")
                assert [row["role"] for row in store.messages("alpha")] == ["user", "assistant"]
                assert store.messages("alpha")[-1]["status"] == "stopped"
                assert store.messages("alpha")[-1]["content"] == "partial"

    asyncio.run(scenario())


@pytest.mark.parametrize("stopped", [True, False])
def test_first_terminal_seals_answer_and_history(tmp_path, monkeypatch, stopped):
    """SOURCE-05: stop cancels further work, success permits cleanup, neither permits a second outcome."""
    async def scenario():
        late_work = []
        stop = {"type": "run.error", "code": "stopped", "message": "已停止"}
        done = {"type": "run.completed"}
        terminal = stop if stopped else done

        async def model(*_args, **_kwargs):
            yield {"type": "assistant.message.delta", "delta": "partial"}
            yield terminal
            if stopped:
                late_work.append("task after stop")
            yield {"type": "assistant.message.delta", "delta": "late"}
            late_work.append("task after late result")
            yield done if stopped else stop

        async with server(tmp_path, monkeypatch, model) as (app, store, base):
            async with httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as client:
                owner = await login(client, "fixture")
                body = job(app, store, "alpha", owner)
                live = events(await client.post("/api/agent/runs", json=body))
                assert [e["type"] for e in live] == ["assistant.message.delta", terminal["type"]]
                assert not late_work
                resumed = events(await client.post("/api/agent/runs?resume=true&since=1", json=body))
                assert resumed == live[1:]
                saved = (await client.get("/api/sessions/alpha")).json()["messages"]
                assert [m["role"] for m in saved] == ["user", "assistant"]
                assert saved[1]["content"] == "partial"
                assert saved[1]["status"] == ("stopped" if stopped else "done")
                assert [e["type"] for e in saved[1]["events"]] == [e["type"] for e in live]
                assert (await client.get("/api/health")).json()["user"]["questions"]["used"] == 1

    asyncio.run(scenario())


def test_replay_window_and_finished_run_expiration(monkeypatch):
    from modules.agent import recovery

    async def scenario():
        clock = [1000]
        monkeypatch.setattr(recovery, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        monkeypatch.setattr(recovery, "MAX_EVENTS", 3)
        monkeypatch.setattr(recovery, "MAX_BYTES", 360)
        runs = recovery.AgentRuns()
        request_id = uuid4()

        async def produce():
            for _ in range(10):
                yield {"type": "progress.update", "run_id": "answer", "step": "a" * 40}
            yield {"type": "run.completed", "run_id": "answer"}

        def connect(cursor=0, resume=False):
            return runs.attach("owner", request_id, "body", "answer", produce, cursor=cursor, resume=resume)

        active = connect()
        await active.task
        with pytest.raises(HTTPException) as gap:
            connect(resume=True)
        assert gap.value.status_code == 410
        assert gap.value.detail["code"] == "replay_expired"

        tail = connect(cursor=active.first_seq, resume=True)
        replay = [line async for line in tail.stream(active.first_seq)]
        assert len(replay) <= recovery.MAX_EVENTS
        assert sum(len(line) for line in replay) <= recovery.MAX_BYTES
        assert [json.loads(line[6:])["seq"] for line in replay] == list(range(active.first_seq, 11))
        await runs.stop("owner", request_id)  # A completed run is not rewritten on stop.
        assert json.loads(replay[-1][6:])["type"] == "run.completed"

        clock[0] += recovery.REPLAY_TTL
        with pytest.raises(HTTPException) as expired:
            connect(resume=True)
        assert expired.value.status_code == 404
        await runs.shutdown()

    asyncio.run(scenario())


def test_refresh_replays_grouped_runs_and_can_stop_from_new_connection(tmp_path, monkeypatch):
    async def scenario():
        from modules.agent import recovery

        # A small raw replay window must still preserve the earlier coalesced observations.
        monkeypatch.setattr(recovery, "MAX_EVENTS", 2)
        releases = {name: asyncio.Event() for name in ("primary", "attached")}
        started = {name: asyncio.Event() for name in releases}
        finishing = asyncio.Event()
        cleanup = asyncio.Event()
        calls = []

        async def model(job, *_args, **_kwargs):
            calls.append(job.id)
            yield {"type": "assistant.observation.delta", "id": "scene", "delta": "First "}
            yield {"type": "assistant.observation.delta", "id": "scene", "delta": job.id}
            yield {"type": "assistant.observation.completed", "id": "scene"}
            yield {"type": "progress.update", "step": "Continuing"}
            started[job.id].set()
            await releases[job.id].wait()
            yield {"type": "assistant.message.delta", "delta": f"Finished {job.id}"}
            yield {"type": "run.completed"}
            if job.id == "attached":
                finishing.set()
                await cleanup.wait()

        async with server(tmp_path, monkeypatch, model) as (app, store, base):
            async with (httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as first,
                        httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as refreshed,
                        httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as other):
                owner = await login(first, "refresh_fixture")
                refreshed.cookies.update(first.cookies)
                await login(other, "other_refresh")
                root = job(app, store, "primary", owner)
                child = job(app, store, "attached", owner, parent_id="primary")
                grouped = {"session_id": "primary", "turn_id": "one-turn", "question": "Compare both"}
                root, child = {**root, **grouped, "source_order": 0}, {**child, **grouped, "source_order": 1}

                async with first.stream("POST", "/api/agent/runs", json=root):
                    async with first.stream("POST", "/api/agent/runs", json=child):
                        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in started.values())), 3)
                # The original browser streams closed; a clean page needs only the session JSON.
                snapshot = (await refreshed.get("/api/sessions/attached")).json()
                [user] = snapshot["messages"]
                assert user["role"] == "user" and user["content"] == "Compare both"
                active = snapshot["active_runs"]
                assert [run["request_id"] for run in active] == [root["request_id"], child["request_id"]]
                for run, source in zip(active, releases):
                    assert run["user_message_id"] == user["id"]
                    assert run["turn_id"] == "one-turn" and run["source"]["id"] == source
                    assert run["since"] == 4
                    assert run["events"][0]["delta"] == f"First {source}"
                left, right = (f"/api/agent/runs/{body['request_id']}" for body in (root, child))
                assert (await other.get("/api/sessions/primary")).status_code == 404
                assert (await other.get(f"{left}/events?since=4")).status_code == 404
                assert (await other.post(f"{left}/stop")).status_code == 404

                # One source finishes between fetching the conversation and opening its stream.
                releases["attached"].set()
                await asyncio.wait_for(finishing.wait(), 3)
                boundary = (await refreshed.get("/api/sessions/primary")).json()
                finishing_answer = boundary["active_runs"][-1]
                assert finishing_answer["since"] == 5
                assert all(event["type"] != "run.completed" for event in finishing_answer["events"])
                assert (await refreshed.post(f"{right}/stop?pending=true")).json() == {"ok": True, "status": "finished"}
                cleanup.set()
                replay = await refreshed.get(f"{right}/events?since=4")
                assert replay.status_code == 200
                assert [event["type"] for event in events(replay)] == ["assistant.message.delta", "run.completed"]
                assert events(replay)[0]["delta"] == "Finished attached"
                assert (await refreshed.post(f"{left}/stop?pending=true")).json() == {"ok": True, "status": "stopped"}
                [terminal] = events(await refreshed.get(f"{left}/events?since=4"))
                assert (terminal["type"], terminal["code"]) == ("run.error", "stopped")
                saved = (await refreshed.get("/api/sessions/primary")).json()
                assert saved["active_runs"] == []
                assert [row["status"] for row in saved["messages"]] == ["done", "stopped", "done"]
                assert len(store.messages("primary")) == 3 and calls == ["primary", "attached"]

    asyncio.run(scenario())


def test_stop_intent_can_arrive_before_start_without_affecting_other_owner(tmp_path, monkeypatch):
    async def scenario():
        calls = []

        async def model(job, *_args, **_kwargs):
            calls.append(job.id)
            yield {"type": "run.completed"}

        async with server(tmp_path, monkeypatch, model) as (app, store, base):
            async with (httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as owner_client,
                        httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as other):
                owner = await login(owner_client, "early_stop_owner")
                body = job(app, store, "pending", owner)
                route = f"/api/agent/runs/{body['request_id']}/stop"
                assert (await other.post(f"{route}?pending=true")).status_code == 404
                await login(other, "early_stop_other")
                assert (await owner_client.post(f"{route}?pending=true")).json() == {"ok": True, "status": "pending"}
                for _ in range(2):
                    [terminal] = events(await owner_client.post("/api/agent/runs", json=body))
                    assert terminal["type"] == "run.error" and terminal["code"] == "stopped"
                assert calls == [] and store.messages("pending") == []
                quota = (await owner_client.get("/api/health")).json()["user"]["questions"]
                assert quota["used"] == 0

                independent = job(app, store, "independent", owner)
                route = f"/api/agent/runs/{independent['request_id']}/stop"
                assert (await other.post(f"{route}?pending=true")).status_code == 200
                [done] = events(await owner_client.post("/api/agent/runs", json=independent))
                assert done["type"] == "run.completed" and calls == ["independent"]

    asyncio.run(scenario())


def test_third_tab_queues_and_cancels_before_model_history_or_quota(tmp_path, monkeypatch):
    async def scenario():
        started = []
        release = asyncio.Event()

        async def model(job, *_args, **_kwargs):
            started.append(job.id)
            yield {"type": "assistant.message.delta", "delta": job.id}
            await release.wait()
            yield {"type": "run.completed", "elapsed_ms": 100}

        async with server(tmp_path, monkeypatch, model) as (app, store, base):
            async with httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as client:
                owner = await login(client, "queue_fixture")
                a, b, c, d = [job(app, store, name, owner) for name in ("one", "two", "three", "four")]
                async with (client.stream("POST", "/api/agent/runs", json=a) as left,
                            client.stream("POST", "/api/agent/runs", json=b) as right):
                    assert (await first_event(left))["delta"] == "one"
                    assert (await first_event(right))["delta"] == "two"
                    async with client.stream("POST", "/api/agent/runs", json=c) as queued:
                        try:
                            pending = await first_event(queued)
                            assert pending.get("type") == "progress.update" and "排队" in pending["step"]
                            assert started == ["one", "two"]
                            stopped = await client.post("/api/agent/runs/" + c["request_id"] + "/stop?pending=true")
                            assert stopped.json()["status"] == "stopped"
                            assert not store.messages("three")
                            assert (await client.get("/api/health")).json()["user"]["questions"]["used"] == 2
                        finally:
                            release.set()
                assert events(await client.post("/api/agent/runs", json=d))[-1]["type"] == "run.completed"
                assert started == ["one", "two", "four"]
    asyncio.run(scenario())


@pytest.mark.parametrize("late", ["delta", "completion", "exception"])
def test_explicit_stop_is_terminal_even_if_the_provider_suppresses_cancellation(tmp_path, monkeypatch, late):
    async def scenario():
        async def model(*_args, **_kwargs):
            yield {"type": "assistant.message.delta", "delta": "partial"}
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                if late == "exception":
                    raise RuntimeError("late provider error")
                if late == "delta":
                    yield {"type": "assistant.message.delta", "delta": "late"}
                yield {"type": "run.completed"}

        async with server(tmp_path, monkeypatch, model) as (app, store, base):
            async with httpx.AsyncClient(base_url=base, trust_env=False, timeout=5) as client:
                owner = await login(client, "late_fixture")
                body = job(app, store, "alpha", owner)
                async with client.stream("POST", "/api/agent/runs", json=body) as response:
                    assert (await first_event(response))["delta"] == "partial"
                    stop = await client.post(f"/api/agent/runs/{body['request_id']}/stop?pending=true")
                    assert stop.json()["status"] == "stopped"
                replay = events(await client.post("/api/agent/runs?resume=true&since=1", json=body))
                assert len(replay) == 1 and replay[0]["code"] == "stopped"
                user, answer = store.messages("alpha")
                assert user["role"] == "user"
                assert answer["status"] == "stopped" and answer["content"] == "partial"
                assert answer["events"][-1]["code"] == "stopped"
                assert (await client.get("/api/health")).json()["user"]["questions"]["used"] == 1

    asyncio.run(scenario())
