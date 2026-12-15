"""Tests for model routing & local-to-cloud fallback observability (#196)."""
from __future__ import annotations

import asyncio
from contextlib import aclosing

import httpx
import pytest
from fastapi.testclient import TestClient

import app as app_module
from modules.agent.active_run import run_active_agent
from modules.llm import ChatClient, LLMConfig, OllamaClient
from modules.llm.routing import FallbackClient
from tests.agent.test_active_video_agent import make_video_job, text_sse


def test_health_exposes_routing_summary_when_local_and_hides_in_public_demo(monkeypatch):
    monkeypatch.setattr(app_module.visitors, "enabled", lambda: False)
    monkeypatch.setattr(
        app_module,
        "all_settings",
        lambda: {
            "LLM_PROVIDER": "deepseek",
            "ROUTE_CHAT": "cloud",
            "ROUTE_NOTES": "local",
            "ROUTE_QUIZ": "local",
            "ROUTE_VISION": "off",
            "ROUTE_LIGHT": "auto",
            "ROUTE_FALLBACK_CLOUD": "on",
            "VISION_MODE": "off",
        },
    )
    client = TestClient(app_module.app)
    res = client.get("/api/health")
    assert res.status_code == 200
    body = res.json()
    assert body["public"] is False
    assert body["routing"] == {
        "chat": "cloud",
        "notes": "local",
        "quiz": "local",
        "light": "cloud",
        "vision": "off",
        "fallback_cloud": True,
        "custom": ["chat", "notes", "quiz"],
    }

    monkeypatch.setattr(app_module.visitors, "enabled", lambda: True)
    monkeypatch.setattr(app_module.member_service, "status", lambda: {"user": None, "oauth": []})
    pub = client.get("/api/health")
    assert pub.status_code == 200
    assert pub.json()["public"] is True
    assert "routing" not in pub.json()


def test_active_run_emits_fallback_metadata_on_completed(tmp_path):
    job = make_video_job(tmp_path, duration=9.0, n_slots=6)

    def fail_local(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    def ok_cloud(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=text_sse("第 1 步先打开修改器面板。"))

    primary = OllamaClient(
        LLMConfig("http://127.0.0.1:11434", "qwen3.5:9b", "", provider="ollama", tools_supported=True),
        transport=httpx.MockTransport(fail_local),
    )
    fallback = ChatClient(
        LLMConfig("https://api.example.com/v1", "deepseek-chat", "sk-test", provider="deepseek", tools_supported=True),
        transport=httpx.MockTransport(ok_cloud),
    )
    client = FallbackClient(primary, fallback)

    async def collect():
        events = []
        async with aclosing(
            run_active_agent(
                job,
                client,
                "下一步点哪里？",
                mode="progressive",
            )
        ) as stream:
            async for ev in stream:
                events.append(ev)
        return events

    events = asyncio.run(collect())
    completed = next(ev for ev in events if ev["type"] == "run.completed")
    assert completed["model"] == "deepseek-chat"
    assert completed["fallback"] == {"from": "qwen3.5:9b", "to": "deepseek-chat"}
    assert "qwen3.5:9b → deepseek-chat（本地回退云端）" in completed["summary"]
