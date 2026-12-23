"""Data-only adaptive practice, mounted locally and through the Recall app."""
import base64
import io
import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError
from PIL import Image

from modules.llm import LLMError
from modules.study import router, workbench as wb


TABLE = {"kind": "table", "label": "示例", "columns": ["id", "name"], "rows": [["1", "李青"]]}
SOURCE = {"name": "Student.java", "content": "// TODO\n", "editable": True}
FILES = {"kind": "files", "label": "补全代码", "files": [SOURCE]}
TREE = {"kind": "tree", "label": "插入", "values": [4, 2, 7]}
SHEET = {"title": "按班级查询", "task": "完成查询", "layout": "side", "blocks": [TABLE, FILES]}
REVIEW = {"score": 80, "summary": "考虑空集合", "referenceAnswer": "return List.of()", "issues": []}
WRITTEN = {"kind": "text", "label": "题一", "placeholder": "过程"}
MIXED = {**SHEET, "blocks": [WRITTEN, TABLE, {**WRITTEN, "label": "题二"}]}
FIRST = {"block": 1, "expected": "2", "observed": "2.0", "verdict": "correct", "maxScore": 50, "score": 50, "reason": "正确"}
SECOND = {"block": 3, "expected": "1", "observed": "3", "verdict": "incorrect", "maxScore": 50, "score": 0, "reason": "末项求和有误"}
VISUAL = {"referenceAnswer": "参考过程", "parts": [SECOND, FIRST]}

INTERVAL = {"key": "文件", "length": "长度", "start": "首块", "unit": "块", "limit": 10}
DISK = {"kind": "table", "label": "磁盘区间", "columns": ["首块", "长度", "文件"],
        "rows": [[None, "4", "A"], [None, "3", "B"]], "interval": INTERVAL}
FOLLOW = {"kind": "text", "label": "还剩多少块？", "placeholder": "写下计算过程"}
LINKED = {"title": "文件分配", "task": "按序从零开始紧凑放置文件。", "layout": "top",
          "blocks": [DISK], "followUp": FOLLOW}


def photo(color):
    output = io.BytesIO()
    Image.new("RGB", (30, 15), color=color).save(output, "PNG")
    return "data:image/png;base64," + base64.b64encode(output.getvalue()).decode()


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


def test_generated_sheet_uses_one_real_field_and_reserves_the_last_photo_slot(api):
    client, model = api
    model.reply = LINKED
    url = "/api/study/workbench"
    assert client.post(url, json={"prompt": "磁盘区间分配"}).json() == LINKED
    assert "interval" in model.calls[0][0]["content"] and "followUp" in model.calls[0][0]["content"]
    assert "首块号" in model.calls[0][0]["content"] and "禁止辅助图" in model.calls[0][0]["content"]
    # Keep-task, mixed banks and submissions never gain a new question implicitly.
    frozen = {k: v for k, v in LINKED.items() if k != "followUp"}
    assert client.post(url, json={"prompt": "原题", "keepTask": True}).json() == {**frozen, "task": "原题"}
    q = {"type": "short", "stem": frozen["task"]}
    wb.attach_to_question(q, LINKED)
    assert q["workbench"] == frozen
    assert client.post(url, json={"sheet": LINKED, "answer": "A=0"}).status_code == 422
    model.reply = REVIEW
    assert client.post(url, json={"sheet": frozen, "answer": "A=0"}).status_code == 200
    assert json.loads(model.calls[-1][1]["content"])["sheet"] == frozen
    submission = wb.ReviewRequest(sheet={**frozen, "blocks": [DISK, FOLLOW]},
                                  answer="A=0，B=4", images=[{"block": 1, "image": photo("green")}])
    assert wb.answer_numbers(submission.sheet) == [1, 2]
    assert "还剩多少块" in wb.messages(submission)[1]["content"][1]["text"]


@pytest.mark.parametrize("bad", [
    {"key": "首块"}, {"start": "未提供"}, {"start": "长度", "length": "首块"}, {"limit": 6},
    {"unit": " "}, {"limit": True}, {"limit": 1_000_001}, {"onInput": "run"},
    {"initial": {"A": 0}}, {"initial": {"A": 0, "B": 4}}, {"initial": {"A": 7, "B": 7}},
    {"initial": {"A": False, "B": 1}}, {"initial": {"A": -1, "B": 2}},
])
def test_reject_broken_references_and_never_rewrite_cells(bad):
    table = {**DISK, "interval": {**INTERVAL, **bad}}
    data = {**LINKED, "blocks": [table]}
    with pytest.raises(ValidationError):
        wb.Workbench.model_validate(data)
    if "initial" in bad:
        with pytest.raises(ValidationError):
            wb.generated_sheet(data, original=False)
        return
    fallback = wb.generated_sheet(data, original=False).model_dump()
    assert fallback["blocks"] == [{k: v for k, v in DISK.items() if k != "interval"}]
    assert fallback["followUp"] == FOLLOW
    assert data["blocks"][0]["interval"] == {**INTERVAL, **bad}


@pytest.mark.parametrize("table", [
    {"columns": ["首块", "首块", "文件"]},
    {"rows": [[None, "2", "B"], [None, "3", "B"]]},
    {"rows": [[None, "0", "A"], [None, "3", "B"]]},
    {"rows": [[None, "-1", "A"], [None, "3", "B"]]},
    {"rows": [[None, "1.5", "A"], [None, "3", "B"]]},
    {"rows": [["0", "4", "A"], [None, "3", "B"]]},
    {"rows": [[None, None, "A"], [None, "3", "B"]]},
])
def test_interval_needs_fixed_positive_lengths_unique_row_keys_and_editable_starts(table):
    with pytest.raises(ValidationError):
        wb.Table.model_validate({**DISK, **table})


def test_optional_question_and_conflicting_draft_are_bounded_and_data_only():
    linked = {**LINKED, "blocks": [{**DISK, "interval": {**INTERVAL, "initial": {"B": 3, "A": 0}}}]}
    assert wb.Workbench.model_validate(linked).model_dump() == linked
    for extra in ({"followUp": FILES}, {"followUp": {**FOLLOW, "label": DISK["label"]}},
                  {"followUp": {**FOLLOW, "answer": "3"}}, {"blocks": [DISK] * 7}):
        with pytest.raises(ValidationError):
            wb.Workbench.model_validate({**linked, **extra})
    with pytest.raises(ValidationError):
        wb.generated_sheet({**linked, "script": "execute"}, original=False)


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
    with_key = {**review, "reference": "标准答案"}
    assert client.post(url, json=with_key).status_code == 200
    assert json.loads(model.calls[2][1]["content"]) == with_key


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


def test_review_routes_multiple_photos_in_block_order_with_no_text_fallback(api):
    client, model = api
    a, b = photo("red"), photo("blue")
    data = {"sheet": MIXED, "images": [{"block": 2, "image": b}, {"block": 0, "image": a}]}
    request = wb.ReviewRequest.model_validate(data)
    assert wb.visual(request)
    assert wb.messages(request)[1]["content"] == [
        {"type": "text", "text": request.model_dump_json(exclude={"images", "reference"})},
        {"type": "text", "text": "学生作答图 · 第 1 个区块【题一】"},
        {"type": "image_url", "image_url": {"url": a}},
        {"type": "text", "text": "学生作答图 · 第 3 个区块【题二】"},
        {"type": "image_url", "image_url": {"url": b}},
    ]
    assert "[1, 3]" in wb.messages(request)[0]["content"]
    review = wb.parse_workbench(json.dumps(VISUAL), request)
    assert review["model"] == "AI 视觉评阅"
    assert review["score"] == 50
    assert review["summary"].index("题一") < review["summary"].index("题二")
    assert "3" in review["summary"].splitlines()[1]
    assert review["issues"] == [{"original": "", "reason": "【题二】末项求和有误", "suggestion": ""}]
    response = client.post("/api/study/workbench", json=data)
    assert response.status_code == 422 and "视觉模型" in response.json()["detail"]
    assert not model.calls


@pytest.mark.parametrize("invalid", [
    REVIEW, {**VISUAL, "score": 100}, {"parts": [], "referenceAnswer": "略"},
    {**VISUAL, "parts": [FIRST, FIRST]}, {**VISUAL, "parts": [FIRST, {**SECOND, "block": 2}]},
    {**VISUAL, "parts": [FIRST, {**SECOND, "maxScore": 40}]},
    {**VISUAL, "parts": [FIRST, {**SECOND, "score": 20}]},
    {**VISUAL, "parts": [FIRST, {**SECOND, "verdict": "partial", "score": 51}]},
    {**VISUAL, "parts": [FIRST, {**SECOND, "verdict": "correct", "score": 50}]},
    {**VISUAL, "parts": [FIRST, {**SECOND, "verdict": "correct", "observed": "未作答", "score": 50}]},
])
def test_no_score_for_omitted_duplicate_or_contradictory_marks(invalid):
    request = wb.ReviewRequest(sheet=MIXED, images=[{"block": 2, "image": photo("green")}])
    with pytest.raises(HTTPException) as exc:
        wb.parse_workbench(json.dumps(invalid), request)
    assert exc.value.status_code == 502
    assert "未计分" in exc.value.detail


def test_all_writable_blocks_and_only_those_are_scored_with_photos():
    block_list = [TABLE, {**TABLE, "rows": [["1", None]]}, {**FILES, "files": [{**SOURCE, "editable": False}]},
                  FILES, {**FILES, "kind": "terminal", "files": [{**SOURCE, "editable": False}]}, TREE, WRITTEN]
    assert wb.answer_numbers(wb.Workbench.model_validate({**SHEET, "blocks": block_list})) == [2, 4, 5, 6, 7]
    request = wb.ReviewRequest(sheet=MIXED, images=[{"block": 2, "image": photo("green")}])
    mixed = {**VISUAL, "parts": [FIRST, {**SECOND, "score": 24, "verdict": "partial"}]}
    assert wb.parse_workbench(json.dumps(mixed), request)["score"] == 74
    with pytest.raises(HTTPException) as exc:
        wb.parse_workbench('{"cannotGrade":true}', request)
    assert exc.value.status_code == 422


def test_rejects_invalid_photos_duplicates_and_non_writing_destinations(api):
    client, model = api
    image = photo("white")
    for images in ([], [{"block": 0, "image": "data:image/png;base64,broken"}],
                   [{"block": i, "image": image} for i in (0, 0)],
                   [{"block": 1, "image": image}], [{"block": 3, "image": image}]):
        response = client.post("/api/study/workbench", json={"sheet": MIXED, "images": images})
        assert response.status_code == 422
    assert not model.calls


def test_recall_standalone_picks_vision_grader_only_for_photos(monkeypatch):
    from modules.study.recall import main, language_review

    async def settings(kind, has_image):
        assert kind == "short" and has_image
        return {"generator": "api"}, "vision"

    async def answer(client, config, system, content, instruction, parse, **kwargs):
        assert "直接依据原图" in system
        assert content[-1]["image_url"]["url"] == image
        assert content[-2]["text"].endswith("【题二】")
        return parse(json.dumps(VISUAL))

    image = photo("green")
    monkeypatch.setattr(language_review, "language_reviewer_settings", settings)
    monkeypatch.setattr(language_review.ai_import, "chat_json", answer)
    response = TestClient(main.app).post("/api/workbench", json={
        "sheet": MIXED, "answer": "补充文字", "images": [{"block": 2, "image": image}],
    })
    assert response.status_code == 200
    assert response.json()["model"] == "AI 视觉评阅"
    assert response.json()["score"] == 50
