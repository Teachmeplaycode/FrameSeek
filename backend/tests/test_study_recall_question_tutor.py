import json

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from modules.study.recall import answer_assist, settings_store


@pytest.fixture
def tutor_client(tmp_path, monkeypatch):
    store = settings_store.SettingsStore(tmp_path / "ai.sqlite")
    store.save({
        "provider": "openai",
        "generator": "api",
        "assistProvider": "api",
        "baseUrl": "https://model.test/v1",
        "model": "fixture-model",
        "assistApiModel": "fixture-tutor-model",
        "apiKey": "fixture-key",
    })
    monkeypatch.setattr(answer_assist, "default_store", lambda: store)
    app = FastAPI()
    app.include_router(answer_assist.router)
    return TestClient(app), store


def test_tutor_revealed_mode_includes_answer_and_preserves_markdown_table(tutor_client, monkeypatch):
    client, _ = tutor_client
    captured = {}

    async def fake_interactive_text(settings, role, local_generate, cloud_payload, *, cloud_timeout):
        captured["messages"] = cloud_payload["messages"]
        captured["max_tokens"] = cloud_payload["max_tokens"]
        captured["cloud_timeout"] = cloud_timeout
        raw = "<think>step check</think>\n| 步骤 | 页号 | 是否缺页 |\n| --- | --- | --- |\n| 1 | 1 | 是 |\n\n公式：$N = 10$。"
        return raw, "api", "fixture-tutor-model"

    monkeypatch.setattr(answer_assist, "interactive_text", fake_interactive_text)

    response = client.post("/api/assist/ask", json={
        "type": "choice",
        "stem": "采用FIFO页面淘汰算法，访问序列1,2,3,4...将产生多少次缺页中断？",
        "options": ["A. 7", "B. 8", "C. 9", "D. 10"],
        "reference": "D",
        "explanation": "按FIFO模拟共10次缺页，故选D。",
        "userAnswer": "B. 8",
        "isCorrect": False,
        "revealAnswer": True,
        "context": "页面淘汰算法",
        "question": "为什么我选的 B 错了？",
        "history": [],
    })

    assert response.status_code == 200
    body = response.json()
    assert body["model"] == "fixture-tutor-model"
    assert body["provider"] == "api"
    assert "<think>" not in body["answer"]
    assert "| 步骤 | 页号 | 是否缺页 |" in body["answer"]
    assert "$N = 10$" in body["answer"]

    msgs = captured["messages"]
    assert msgs[0]["role"] == "system"
    assert "错在哪一步" in msgs[0]["content"]
    ctx = json.loads(msgs[1]["content"].split("\n", 1)[1])
    assert ctx["标准答案"] == "D"
    assert ctx["作答状态"] == "有误"
    assert ctx["学生当前作答"] == "B. 8"
    assert msgs[-1] == {"role": "user", "content": "为什么我选的 B 错了？"}


def test_tutor_guided_mode_uses_non_spoiler_prompt_and_forwards_recent_history(tutor_client, monkeypatch):
    client, _ = tutor_client
    captured = {}

    async def fake_interactive_text(settings, role, local_generate, cloud_payload, *, cloud_timeout):
        captured["messages"] = cloud_payload["messages"]
        return "先用一个长度为 3 的队列按顺序模拟进出。", "ollama", "qwen3:8b"

    monkeypatch.setattr(answer_assist, "interactive_text", fake_interactive_text)

    history = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"turn-{i}"} for i in range(12)]
    response = client.post("/api/assist/ask", json={
        "type": "choice",
        "stem": "FIFO 页面淘汰缺页次数",
        "options": ["A. 7", "B. 8", "C. 9", "D. 10"],
        "reference": "D",
        "userAnswer": "",
        "revealAnswer": False,
        "question": "第 4 步访问 4 时怎么淘汰？",
        "history": history,
    })

    assert response.status_code == 200
    assert response.json()["answer"] == "先用一个长度为 3 的队列按顺序模拟进出。"
    msgs = captured["messages"]
    assert "绝对不要直接说出标准答案" in msgs[0]["content"]
    ctx = json.loads(msgs[1]["content"].split("\n", 1)[1])
    assert "标准答案" not in ctx
    assert ctx["内部参考答案（严禁直接说出或剧透）"] == "D"
    # system + context + ack + 10 recent turns + latest question = 14
    assert len(msgs) == 14
    assert msgs[3]["content"] == "turn-2"
    assert msgs[-1]["content"] == "第 4 步访问 4 时怎么淘汰？"


def test_tutor_validation_and_missing_api_key_error(tutor_client):
    client, store = tutor_client

    blank_q = client.post("/api/assist/ask", json={"stem": "题干", "question": "   "})
    assert blank_q.status_code == 422

    bad_model = client.post("/api/assist/ask", json={"stem": "题干", "question": "怎么算", "model": "bad model!;"})
    assert bad_model.status_code == 422

    store.save({"provider": "openai", "generator": "api", "assistProvider": "api", "apiKey": ""})
    no_key = client.post("/api/assist/ask", json={"stem": "题干", "question": "怎么算"})
    assert no_key.status_code == 503
    assert "API Key" in no_key.json()["detail"]


def test_cloud_app_serves_html_entrypoints_without_store(tmp_path):
    from fastapi import FastAPI
    import cloud_app

    (tmp_path / "index.html").write_text("<html>root</html>", encoding="utf-8")
    (tmp_path / "study").mkdir()
    (tmp_path / "study" / "index.html").write_text("<html>study</html>", encoding="utf-8")
    (tmp_path / "study" / "app.js").write_text("console.log(1)", encoding="utf-8")

    mini = FastAPI()

    @mini.get("/{path:path}", include_in_schema=False)
    async def frontend(path: str):
        dist_root = tmp_path.resolve()
        target = (dist_root / path).resolve()
        if target.is_file():
            return cloud_app._serve_file(target)
        index_in_dir = target / "index.html"
        if target.is_dir() and index_in_dir.is_file():
            return cloud_app._serve_file(index_in_dir)
        return cloud_app._serve_file(dist_root / "index.html")

    c = TestClient(mini)
    assert "no-store" in c.get("/").headers.get("cache-control", "")
    assert "no-store" in c.get("/study/").headers.get("cache-control", "")
    assert "no-store" in c.get("/study/index.html").headers.get("cache-control", "")
    assert "no-store" not in c.get("/study/app.js").headers.get("cache-control", "")
