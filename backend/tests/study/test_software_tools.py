"""Tools of professional software. The browser checks the same cases (software.spec.ts)."""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from modules.study import router, workbench as wb

CASES = json.loads((Path(__file__).parents[3] / "front/study/src/services/workbench/software.cases.json").read_text())
SHEET = {"title": "软件实操", "task": "完成操作", "layout": "top"}


@pytest.mark.parametrize("block", CASES["valid"], ids=lambda b: b["kind"])
def test_accepts_and_returns_the_block_unchanged(block):
    sheet = wb.Workbench.model_validate({**SHEET, "blocks": [block]})
    assert sheet.model_dump(exclude_none=True)["blocks"] == [block]
    assert wb.accepts_answer(sheet.blocks[0])
    question = {"type": "short", "stem": "完成操作"}
    wb.attach_to_question(question, {**SHEET, "blocks": [block]})
    assert question["workbench"]["blocks"] == [block]


@pytest.mark.parametrize("reason,block", CASES["invalid"], ids=lambda v: v if isinstance(v, str) else "")
def test_rejects_what_cannot_be_shown_or_answered(reason, block):
    with pytest.raises(ValidationError):
        wb.Workbench.model_validate({**SHEET, "blocks": [block]})


def test_the_prompt_shows_only_blocks_that_pass_the_rules():
    """A model copies the examples. Every one of them has to be acceptable."""
    examples = [json.loads(line[:line.rindex("}") + 1]) for line in wb.SOFTWARE_GUIDANCE.splitlines() if line.startswith("{")]
    assert [e["kind"] for e in examples] == ["nodes", "keys", "params", "curve", "match"]
    for block in examples:
        wb.Workbench.model_validate({**SHEET, "blocks": [block]})
    assert wb.SOFTWARE_GUIDANCE in wb.SYSTEM


def replies(*texts, size=7):
    """A model that answers with these texts, a few characters at a time."""
    waiting, model = list(texts), SimpleNamespace(calls=[])

    async def stream(messages, usage, *, max_tokens):
        model.calls.append(messages)
        reply = waiting.pop(0)
        for i in range(0, len(reply), size):
            yield reply[i:i + size]

    model.stream = stream
    return model


@pytest.fixture
def post(monkeypatch):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)

    def send(model, body, accept="text/event-stream"):
        app = FastAPI()
        app.include_router(router.create_router(get_job=None, conversation_id=None, children=None, messages=None,
                                                get_client=lambda: model, vision_enabled=lambda: False))
        response = TestClient(app).post("/api/study/workbench", json=body, headers={"Accept": accept})
        if "event-stream" not in response.headers["content-type"]:
            return response
        rows = [part.split("\n") for part in response.text.split("\n\n") if part.startswith("event")]
        return [(event[7:], json.loads(data[6:])) for event, data in rows]
    return send


WHOLE = {"title": "接线", "task": "说明\n第二行，含 \"引号\" 和 {括号}", "layout": "top",
         "blocks": [wb.playable(block) for block in CASES["valid"][:5]]}


@pytest.mark.parametrize("size", [1, 7, 10_000])
@pytest.mark.parametrize("wrap", ["{}", "```json\n{}\n```"])
def test_every_part_is_handed_over_once_and_in_order(size, wrap):
    reader, seen = wb.SheetReader(), []
    raw = wrap.replace("{}", json.dumps(WHOLE, ensure_ascii=False, indent=size % 3 or None))
    for i in range(0, len(raw), size):
        seen += reader.feed(raw[i:i + size])
    assert seen == [{"title": WHOLE["title"]}, {"task": WHOLE["task"]}, *({"block": b} for b in WHOLE["blocks"])]


def test_the_page_is_told_about_each_part_and_gets_the_checked_sheet_last(post):
    events = post(replies(json.dumps(WHOLE, ensure_ascii=False)), {"prompt": "接线"})
    assert [name for name, _ in events] == ["piece"] * 7 + ["result"]
    assert events[-1][1] == WHOLE
    # The words of a kept question are the student's. They are not repeated while the model writes.
    kept = post(replies(json.dumps(WHOLE, ensure_ascii=False)), {"prompt": "原题", "keepTask": True})
    assert not any("task" in data for name, data in kept if name == "piece")
    assert kept[-1][1]["task"] == "原题"
    # Whoever does not ask for events gets the sheet as before.
    assert post(replies(json.dumps(WHOLE)), {"prompt": "接线"}, "application/json").json() == WHOLE


def test_a_broken_sheet_goes_back_once_with_the_reason(post):
    refused = next(block for reason, block in CASES["invalid"] if block["kind"] == "keys")
    broken = {**WHOLE, "blocks": [CASES["valid"][0], refused]}
    model = replies(json.dumps(broken), json.dumps(WHOLE))
    events = post(model, {"prompt": "接线"})
    names = [name for name, _ in events]
    assert names[:4] == ["piece", "piece", "piece", "again"] and names[-1] == "result"
    assert "blocks.1.keys.actions" in model.calls[1][-1]["content"]
    assert post(replies("好的", "{}"), {"prompt": "接线"})[-1] == ("error", {
        "status": 502, "detail": "生成的题目两次都没有通过检查，请换个说法再试"})


def graph(links, count=6):
    """A chain: each node hands its output to the next one, which also has a second input nobody needs."""
    nodes = [{"name": f"节点{i}", "inputs": ["入", "备用"] if i else [], "outputs": ["出"] if i < count - 1 else []} for i in range(count)]
    return {"kind": "nodes", "label": "连接节点", "nodes": nodes, "links": links}


def test_a_solved_graph_is_not_given_away():
    chain = [[f"节点{i}", "出", f"节点{i + 1}", "入"] for i in range(5)]
    assert wb.playable(graph(chain))["links"] == [chain[0], chain[-1]]
    assert wb.playable(graph(chain[:4]))["links"] == [chain[0], chain[3]]
    assert wb.playable(graph(chain[:3]))["links"] == chain[:3], "two nodes still lead nowhere"
    assert wb.playable(graph(chain[:3], 4))["links"] == [], "too short to hint at anything"
    assert wb.playable(graph([]))["links"] == []


def test_wires_that_cannot_exist_are_left_out_instead_of_refusing_the_exercise():
    good = [["节点0", "出", "节点1", "入"], ["节点1", "出", "节点2", "入"]]
    unknown, rival, loop = ["节点0", "没有", "节点2", "备用"], ["节点3", "出", "节点1", "入"], ["节点2", "出", "节点1", "备用"]
    block = graph([unknown, good[0], rival, [f" {name} " for name in good[1]], loop, ["节点0", "出"], "节点0", [1, 2, 3, 4]])
    assert wb.playable(block)["links"] == good
    wb.Workbench.model_validate({**SHEET, "blocks": [wb.playable(block)]})
    assert wb.playable({"kind": "nodes", "links": [["a"]]}) == {"kind": "nodes", "links": [["a"]]}, "left to the rules"


def test_pairs_never_stand_in_matching_order_and_look_the_same_in_draft_and_result(post):
    pairs = {"kind": "match", "label": "配对", "left": ["LINE", "CIRCLE", "TRIM"], "right": ["画直线", "画圆", "修剪"]}
    sheet = {**SHEET, "blocks": [pairs]}
    events = post(replies(json.dumps(sheet, ensure_ascii=False)), {"prompt": "AutoCAD 命令"})
    shown = [data["block"] for event, data in events if event == "piece" and "block" in data]
    assert shown == events[-1][1]["blocks"]
    assert sorted(shown[0]["right"]) == sorted(pairs["right"]) and shown[0]["right"] != pairs["right"]


def test_generated_match_retries_when_extra_unmatched_right_nodes_appear(post):
    extra = {**SHEET, "blocks": [{"kind": "match", "label": "配对", "left": ["LINE", "CIRCLE"], "right": ["画直线", "画圆", "多余干扰项"]}]}
    clean = {**SHEET, "blocks": [{"kind": "match", "label": "配对", "left": ["LINE", "CIRCLE"], "right": ["画直线", "画圆"]}]}
    events = post(replies(json.dumps(extra, ensure_ascii=False), json.dumps(clean, ensure_ascii=False)), {"prompt": "AutoCAD 命令"})
    assert [e for e, _ in events if e == "again"]
    assert events[-1][0] == "result"
    assert len(events[-1][1]["blocks"][0]["right"]) == len(events[-1][1]["blocks"][0]["left"]) == 2


def test_the_students_own_exercise_keeps_its_wires_and_order(post):
    chain = [[f"节点{i}", "出", f"节点{i + 1}", "入"] for i in range(5)]
    pairs = {"kind": "match", "label": "配对", "left": ["LINE", "CIRCLE"], "right": ["画直线", "画圆"]}
    sheet = {**SHEET, "blocks": [graph(chain), pairs]}
    events = post(replies(json.dumps(sheet, ensure_ascii=False)), {"prompt": "原题：把最后一条线接上", "keepTask": True})
    assert events[-1][0] == "result" and events[-1][1]["blocks"] == sheet["blocks"]
    assert [data["block"] for event, data in events if event == "piece" and "block" in data] == sheet["blocks"]


def test_adapt_request_streams_playable_workbench_and_strips_followup(post):
    pairs = {"kind": "match", "label": "状态与触发条件", "left": ["就绪→运行", "运行→阻塞", "运行→就绪"], "right": ["获得CPU", "等待IO", "时间片用完"]}
    raw = {**SHEET, "title": "进程状态转换", "task": "将状态转换与触发事件配对", "blocks": [pairs],
           "followUp": {"kind": "text", "label": "附加追问", "placeholder": "不要保留"}}
    model = replies(json.dumps(raw, ensure_ascii=False))
    events = post(model, {
        "adapt": True,
        "stem": "下列哪项会导致进程从运行态转为阻塞态？",
        "type": "choice",
        "options": [{"label": "A", "text": "时间片用完"}, {"label": "B", "text": "等待 I/O 完成"}],
        "answer": "B",
        "explanation": "等待 I/O 会阻塞当前进程。",
        "avoidKinds": ["select"],
    })
    assert events[-1][0] == "result"
    result = events[-1][1]
    assert "followUp" not in result
    assert sorted(result["blocks"][0]["right"]) == sorted(pairs["right"])
    assert result["blocks"][0]["right"] != pairs["right"]
    assert "题库原题动态考法改编模式" in model.calls[0][0]["content"]
    assert "avoidKinds" in model.calls[0][1]["content"]


def test_dynamic_ui_quiz_request_adds_guidance_and_applies_playable():
    req = router.QuestionRequest(question_count=5, instruction="根据这份 Blender 资料出题", dynamic_ui=True)
    sources = router.Sources("Blender 笔记", {"E1": router.Evidence("讲义", "几何节点用于程序化建模")}, [])
    msgs = router.question_prompt(req, sources, 5)
    assert "动态生成式交互界面模式" in msgs[0]["content"]
    assert "动态交互界面模式" in msgs[1]["content"][0]["text"]
    q = {"type": "short", "stem": "连接几何节点"}
    chain = [[f"节点{i}", "出", f"节点{i + 1}", "入"] for i in range(5)]
    wb.attach_to_question(q, {"title": "连线", "layout": "top", "blocks": [graph(chain)]}, original=False)
    assert q["workbench"]["blocks"][0]["links"] == [chain[0], chain[-1]]
