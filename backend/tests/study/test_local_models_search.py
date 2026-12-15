from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.study.recall.local_models import (
    LocalModelService,
    PullInput,
    create_local_models_router,
    parse_ollama_search_html,
)

SAMPLE_SEARCH_HTML = """
<a href="/library/deepseek-r1" class="group grid grid-cols-1 gap-x-4 px-4 py-6">
  <div class="flex min-w-0 items-baseline gap-2.5">
    <h2 title="deepseek-r1"><span>deepseek-r1</span></h2>
  </div>
  <div>
    <span class="bg-indigo-50">tools</span>
    <span class="bg-indigo-50">thinking</span>
  </div>
  <p>DeepSeek-R1 is a family of open reasoning models.</p>
  <div>
    <span title="95,715,936 downloads"><span>95.7M</span></span>
    <span class="bg-[#ddf4ff]">1.5b</span>
    <span class="bg-[#ddf4ff]">7b</span>
    <span class="bg-[#ddf4ff]">8b</span>
  </div>
</a>
<a href="/qwen/qwen3-vl" class="group grid grid-cols-1 gap-x-4 px-4 py-6">
  <div class="flex min-w-0 items-baseline gap-2.5">
    <h2><span>qwen/qwen3-vl</span></h2>
  </div>
  <div>
    <span class="bg-indigo-50">vision</span>
  </div>
  <p>Multimodal vision-language model &amp; tools.</p>
  <div>
    <span title="120,000 downloads"><span>120K</span></span>
    <span class="bg-[#ddf4ff]">4b</span>
    <span class="bg-[#ddf4ff]">8b</span>
  </div>
</a>
"""


@pytest.mark.parametrize(
    "valid_name",
    [
        "qwen3.5:9b",
        "deepseek-r1:8b",
        "phi4",
        "myuser/custom-model:latest",
        "hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M",
        "  gemma3:12b  ",
    ],
)
def test_pull_input_accepts_official_namespaced_and_hf_models(valid_name):
    parsed = PullInput(model=valid_name)
    assert parsed.model == valid_name.strip()


@pytest.mark.parametrize(
    "bad_name",
    [
        "../secret",
        "a/../../b",
        "hf.co/owner/repo/extra/segment",
        "https://ollama.com/library/qwen3",
        "model;rm -rf /",
        "name with spaces",
        ":onlytag",
    ],
)
def test_pull_input_rejects_invalid_or_unsafe_names(bad_name):
    with pytest.raises(Exception):
        PullInput(model=bad_name)


def test_parse_ollama_search_html_extracts_official_and_community_models():
    items = parse_ollama_search_html(SAMPLE_SEARCH_HTML)
    assert len(items) == 2
    assert items[0] == {
        "name": "deepseek-r1",
        "description": "DeepSeek-R1 is a family of open reasoning models.",
        "capabilities": ["tools", "thinking"],
        "sizes": ["1.5b", "7b", "8b"],
        "pulls": "95.7M",
        "url": "https://ollama.com/library/deepseek-r1",
    }
    assert items[1] == {
        "name": "qwen/qwen3-vl",
        "description": "Multimodal vision-language model & tools.",
        "capabilities": ["vision"],
        "sizes": ["4b", "8b"],
        "pulls": "120K",
        "url": "https://ollama.com/qwen/qwen3-vl",
    }


def test_search_route_uses_transport_and_enforces_local_only(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.params.get("q") == "fail":
            raise httpx.ConnectError("network down", request=request)
        assert request.url.path == "/search"
        return httpx.Response(200, text=SAMPLE_SEARCH_HTML)

    service = LocalModelService(root=tmp_path, transport=httpx.MockTransport(handler))
    app = FastAPI()
    app.include_router(create_local_models_router(service))

    local = TestClient(app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 5000))
    ok = local.get("/api/local-models/search", params={"q": "deepseek"})
    assert ok.status_code == 200
    assert ok.json()["query"] == "deepseek"
    assert [m["name"] for m in ok.json()["models"]] == ["deepseek-r1", "qwen/qwen3-vl"]

    down = local.get("/api/local-models/search", params={"q": "fail"})
    assert down.status_code == 502

    remote = TestClient(app, base_url="http://127.0.0.1:8000", client=("192.0.2.1", 5000))
    assert remote.get("/api/local-models/search", params={"q": "deepseek"}).status_code == 403
