"""Data-only adaptive practice, mounted locally and through the Recall app."""
import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from modules.llm import LLMError
from modules.study import router, workbench as wb


TABLE = {"kind": "table", "label": "示例", "columns": ["id", "name"], "rows": [["1", "李青"]]}
SOURCE = {"name": "Student.java", "content": "// TODO\n", "editable": True}
FILES = {"kind": "files", "label": "补全代码", "files": [SOURCE]}
TREE = {"kind": "tree", "label": "插入", "values": [4, 2, 7]}
SHEET = {"title": "按班级查询", "task": "完成查询", "layout": "side", "blocks": [TABLE, FILES]}
REVIEW = {"score": 80, "summary": "考虑空集合", "referenceAnswer": "return List.of()", "issues": []}


@pytest.fixture
def api(monkeypatch):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)
    model = SimpleNamespace(reply=SHEET, calls=[])

    async def stream(messages, usage, *, max_tokens):
        model.calls.append(messages)
        if isinstance(model.reply, Exception):
            raise model.reply
        data = json.dumps(model.reply, ensure_ascii=False)
        yield data[:15]
        yield data[15:]

    model.stream = stream
    app = FastAPI()
    app.include_router(router.create_router(
        get_job=None, conversation_id=None, children=None, messages=None,
        get_client=lambda: model, vision_enabled=lambda: False,
    ))
    return TestClient(app), model


def test_supports_composing_tools_and_retaining_exact_stem():
    request = wb.WorkbenchRequest(prompt="列出等待时间\n补充计算过程", keepTask=True)
    sheet = {**SHEET, "blocks": [
        {**TABLE, "rows": [["P1", None]]}, FILES, TREE,
        {"kind": "order", "label": "顺序", "items": ["b", "a"]},
        {"kind": "select", "label": "选择", "items": ["x", "y"]},
        {"kind": "text", "label": "解释", "placeholder": "输入计算过程"},
        {"kind": "terminal", "label": "筛选日志", "files": [{**SOURCE, "editable": False}]},
    ]}
    assert wb.parse_workbench("```json\n" + json.dumps(sheet) + "\n```", request) == {**sheet, "task": request.prompt}


@pytest.mark.parametrize("blocks", [
    [], [TABLE], [{**FILES, "files": [{**SOURCE, "editable": False}]}],
    [{**FILES, "kind": "terminal"}], [{**FILES, "files": [{**SOURCE, "name": "../a.java"}]}],
    [{**FILES, "files": [SOURCE, {**SOURCE, "name": "student.java"}]}],
    [{**FILES, "files": [{**SOURCE, "content": "x" * 6001}]}],
    [{**TABLE, "rows": [[None]]}], [{**TABLE, "rows": [[3, None]]}],
    [{**TREE, "values": [1, 1]}], [{**TREE, "values": [False, 4]}],
    [{**TREE, "values": [0, 1000]}], [{**TREE, "onClick": "handler"}],
    [{"kind": "select", "label": "选择", "items": ["a", "a "]}],
    [{"kind": "html", "label": "额外页面", "content": "<p>bad</p>"}], [TREE] * 8,
])
def test_invalid_plan_is_never_returned(blocks):
    with pytest.raises(ValidationError):
        wb.Workbench.model_validate({**SHEET, "blocks": blocks})


def test_original_and_user_file_are_kept_separate(api):
    client, model = api
    url = "/api/study/workbench"
    sheet = client.post(url, json={"prompt": "保留题目", "keepTask": True})
    assert sheet.status_code == 200
    assert sheet.json() == {**SHEET, "task": "保留题目"}
    assert json.loads(model.calls[0][1]["content"]) == {"prompt": "保留题目", "keepTask": True}
    model.reply = REVIEW
    review = {"sheet": sheet.json(), "answer": "return List.of()"}
    result = client.post(url, json=review)
    assert result.status_code == 200
    assert result.json() == {**REVIEW, "model": "AI 静态评阅"}
    assert json.loads(model.calls[1][1]["content"]) == review
    assert "不运行代码" in model.calls[1][0]["content"]


def test_bad_inputs_never_call_model_and_failures_are_recoverable(api):
    client, model = api
    url = "/api/study/workbench"
    for data in ({"prompt": " "}, {"prompt": "x" * 4001}, {"prompt": "a", "keepTask": "true"},
                 {"prompt": "a", "answer": "b"}, {"sheet": SHEET, "answer": "x" * 12001},
                 {"sheet": {**SHEET, "work": []}, "answer": "b"}):
        assert client.post(url, json=data).status_code == 422
    assert not model.calls
    for value, expected in (({**SHEET, "secret": "sample"}, 502), (LLMError("upstream", "private detail"), 503), (TimeoutError(), 504)):
        model.reply = value
        response = client.post(url, json={"prompt": "测试"})
        assert response.status_code == expected
        assert "private detail" not in response.text and "secret" not in response.text
    model.reply = {"cannotGrade": True}
    assert client.post(url, json={"sheet": SHEET, "answer": "答"}).status_code == 422


def test_recall_standalone_uses_configured_generator(monkeypatch):
    from modules.study.recall import main

    async def fake(data, system, instruction, parse, action):
        assert data["prompt"] == "完整原题"
        return parse(json.dumps(SHEET))

    monkeypatch.setattr(main.ai_service, "request_answer_model", fake)
    response = TestClient(main.app).post("/api/workbench", json={"prompt": "完整原题", "keepTask": True})
    assert response.status_code == 200
    assert response.json() == {**SHEET, "task": "完整原题"}
