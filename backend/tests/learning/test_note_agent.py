"""Exercise the actual streaming tool protocol with synthetic messages and no network."""
from types import SimpleNamespace
import json

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.accounts import visitors
from modules.learning.note_agent import create_router
from modules.llm import ChatClient, LLMConfig

URL = "/api/learning/note-agent"
INPUT = {"instruction": "找出鸟巢", "has_note": False, "has_video": False}


@pytest.fixture
def agent(monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "off")
    state = SimpleNamespace(calls=[("search_notes", {"query": "鸟巢"})], requests=[], charges=[], status=200)

    def respond(request):
        state.requests.append(json.loads(request.content))
        calls = [{"index": i, "function": {"name": name, "arguments": json.dumps(args)}}
                 for i, (name, args) in enumerate(state.calls)]
        chunks = [{"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]}]
        return httpx.Response(state.status, text="".join("data: " + json.dumps(c) + "\n\n" for c in chunks) +
                              "data: [DONE]\n\n")

    state.model = ChatClient(LLMConfig("https://mock.invalid", "test", ""), transport=httpx.MockTransport(respond))
    service = SimpleNamespace(users={1: {"plan": "guest"}, 2: {"plan": "member"}}, charge=state.charges.append)
    app = FastAPI()
    app.include_router(create_router(lambda: state.model, lambda: service, lambda: "scope-b"))
    state.client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 3000))
    return state


def test_limits_tools_to_current_context_and_only_forwards_user_intent(agent):
    result = agent.client.post(URL, json=INPUT)
    assert result.status_code == 200 and "no-store" in result.headers["cache-control"]
    assert result.json() == {"name": "search_notes", "args": {"query": "鸟巢"}}
    body, = agent.requests
    assert [t["function"]["name"] for t in body["tools"]] == ["search_notes"]
    assert body["messages"][1:] == [{"role": "user", "content": "找出鸟巢"}]
    assert not agent.charges
    agent.calls = [("cite_video", {"seconds": 12})]
    assert agent.client.post(URL, json={**INPUT, "has_note": True}).status_code == 422
    assert agent.client.post(URL, json={**INPUT, "has_note": True, "has_video": True}).status_code == 200


@pytest.mark.parametrize("calls", [
    [], [("shell", {"command": "whoami"})],
    [("append_note", {"text": "hello", "rootId": "other"})],
    [("search_notes", {"query": "hello", "path": "/tmp"})],
    [("replace_text", {"before": "", "after": "hello"})],
    [("batch_move", {"query": "x"})],
    [("search_notes", {"query": "hello"}), ("retry_mistakes", {"scope": "current"})],
])
def test_refuse_ambiguous_unknown_or_invalid_calls(agent, calls):
    agent.calls = calls
    response = agent.client.post(URL, json={**INPUT, "has_note": True})
    assert response.status_code == 422
    assert "hello" not in response.text


def test_does_not_forward_documents_or_charge_bad_requests_and_denies_cross_origin(agent):
    reply = agent.client.post(URL, json={**INPUT, "text": "private"})
    assert reply.status_code == 422 and "private" not in reply.text
    assert agent.client.post(URL, json={**INPUT, "instruction": "x" * 17000}).status_code == 413
    assert agent.client.post(URL, json=INPUT, headers={"origin": "https://other.example"}).status_code == 403
    assert not agent.requests


def test_enforces_public_membership_scope_and_charging(agent, monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    for visitor, code in [("", 401), ("u1", 401), ("u2", 409)]:
        monkeypatch.setattr(visitors, "owner", lambda: visitor)
        assert agent.client.post(URL, json=INPUT, headers={"X-Study-Scope": "scope-a"}).status_code == code
    agent.client.headers["X-Study-Scope"] = "scope-b"
    assert agent.client.post(URL, json={**INPUT, "instruction": ""}).status_code == 422
    agent.model.config.tools_supported = False
    assert agent.client.post(URL, json=INPUT).status_code == 503
    assert not agent.requests and not agent.charges
    agent.model.config.tools_supported = True
    assert agent.client.post(URL, json=INPUT).status_code == 200
    assert agent.charges == ["questions"]
    agent.status = 502
    assert agent.client.post(URL, json=INPUT).status_code == 503


def test_disconnect_cancels_in_flight_model(monkeypatch):
    import asyncio
    from fastapi import HTTPException
    from modules.learning import note_agent

    async def exercise():
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def slow_plan(client, intent):
            try:
                started.set()
                await asyncio.sleep(60)
            finally:
                cancelled.set()

        async def disconnect():
            await started.wait()
            return {"type": "http.disconnect"}

        monkeypatch.setattr(note_agent, "plan", slow_plan)
        with pytest.raises(HTTPException) as exc:
            async with asyncio.timeout(2):
                await note_agent._while_connected(SimpleNamespace(receive=disconnect), None, None)
        assert exc.value.status_code == 499
        assert cancelled.is_set()

    asyncio.run(exercise())


def test_actual_host_uses_chat_model_and_loopback_guard(agent, isolated_app, monkeypatch):
    def task(name):
        assert name == "chat"
        return agent.model

    monkeypatch.setattr(isolated_app, "get_task_llm", task)
    local = TestClient(isolated_app.app, base_url="http://localhost", client=("127.0.0.1", 3000))
    remote = TestClient(isolated_app.app, base_url="http://localhost", client=("192.0.2.1", 3000))
    try:
        assert remote.post(URL, json=INPUT).status_code == 403
        result = local.post(URL, json=INPUT)
        assert result.status_code == 200 and result.json()["name"] == "search_notes"
    finally:
        isolated_app.store.close()
