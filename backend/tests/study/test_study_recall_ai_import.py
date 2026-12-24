import asyncio
import io
import json
import zipfile
from xml.sax.saxutils import escape

import httpx
import pytest
from fastapi import FastAPI

from modules.study.recall.ai_import import AiImportService, create_ai_router, normalize_batch


def choice(number, answer="B", texts=("计划", "协作", "反馈")):
    return {
        "type": "choice",
        "stem": f"练习题 {number} 的选项是什么？",
        "sourceLabel": f"选择题 {number}",
        "options": [{"label": label, "text": text} for label, text in zip("ABC", texts)],
        "answer": answer,
        "answerSource": "source",
        "explanation": "依原文作答。",
    }


def serialize(questions):
    return json.dumps({"questions": questions, "hasMore": False}, ensure_ascii=False)


def upload_docx(tmp_path, paragraphs, upstream, *, request_id=None, source_layout=None, inspect=None):
    docx = io.BytesIO()
    body = "".join(f"<w:p><w:r><w:t>{escape(text)}</w:t></w:r></w:p>" for text in paragraphs)
    with zipfile.ZipFile(docx, "w") as archive:
        archive.writestr("word/document.xml", (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            f"<w:body>{body}</w:body></w:document>"
        ))

    def route(request):
        system = json.loads(request.content)["messages"][0]["content"]
        if system.startswith("你负责在切题之前"):
            return inspect(request) if inspect else model_response('{"toolCalls":[{"name":"organize_questions"}]}')
        return upstream(request)

    service = AiImportService(tmp_path / "ai.sqlite", transport=httpx.MockTransport(route))
    service.store.save({
        "provider": "openai",
        "generator": "api",
        "baseUrl": "https://model.test/v1",
        "model": "mock-model",
        "apiKey": "mock-api-key",
    })
    app = FastAPI()
    app.include_router(create_ai_router(service))

    async def upload():
        files = {
            "file": ("test-bank.docx", docx.getvalue(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        }
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            if request_id is None:
                response = await client.post("/api/ai/imports", files=files, data={"source_layout": source_layout} if source_layout else {})
            else:
                async def submit():
                    return await client.post("/api/ai/imports", data={"request_id": request_id}, files=files)
                response, repeated = await asyncio.gather(submit(), submit())
                assert repeated.status_code == 202
                assert response.json()["id"] == repeated.json()["id"] == request_id
            assert response.status_code == 202
            job_id = response.json()["id"]
            if task := service.tasks.get(job_id):
                await task
            response = await client.get(f"/api/ai/imports/{job_id}")
            assert response.status_code == 200
            return response.json()

    return asyncio.run(upload())


def model_response(content):
    return httpx.Response(200, json={
        "choices": [{"finish_reason": "stop", "message": {"content": content}}],
    })


def test_repeated_docx_upload_with_request_id_runs_model_once(tmp_path):
    requests = []
    request_id = "51a70509-faaa-41aa-89e6-639767e32a4e"

    def upstream(request):
        requests.append(request)
        return model_response(serialize([choice(1)]))

    job = upload_docx(tmp_path, ["可保留的题干"], upstream, request_id=request_id)
    assert job["status"] == "complete", job["error"]
    assert job["id"] == request_id
    assert len(requests) == 1


@pytest.mark.parametrize(("answer", "expected"), [("Ｂ", "B"), ("Ａ、Ｃ", "AC"), ("协作", "B")])
def test_existing_bank_choice_answers_repair_unambiguous_representations(answer, expected):
    original = choice(1, answer)
    [question] = normalize_batch(serialize([original]))["questions"]

    assert question["answer"] == expected
    assert question["answerSource"] == "source"
    assert question["options"] == original["options"]
    assert not question.get("answerNeedsReview")


@pytest.mark.parametrize(("answer", "texts"), [
    ("D", ("D", "协作", "反馈")),
    ("I", ("计划", "I", "反馈")),
    ("Z", ("计划", "协作", "Z")),
    ("重复选项", ("重复选项", "协作", "重复选项")),
])
def test_existing_bank_never_guesses_an_ambiguous_or_conflicting_answer(answer, texts):
    original = choice(1, answer, texts)
    [question] = normalize_batch(serialize([original]))["questions"]

    assert question["answer"] == ""
    assert question["answerSource"] == "missing"
    assert question["answerNeedsReview"] is True
    assert question["options"] == original["options"]
    assert question["warnings"][0].startswith("答案与选项不匹配")
    assert answer in question["warnings"][0]


def test_newly_generated_choice_still_rejects_a_conflicting_answer():
    with pytest.raises(ValueError, match="第 1 题答案与选项不匹配"):
        normalize_batch(serialize([choice(1, "D")]), generated=True)


@pytest.mark.parametrize(("options", "readable_texts"), [
    pytest.param([], [], id="no-options"),
    pytest.param([{"label": "A", "text": "计划"}], ["计划"], id="one-option"),
    pytest.param(
        [{"label": "A", "text": "计划"}, {"label": "A", "text": "协作"}],
        ["计划", "协作"],
        id="duplicate-label",
    ),
    pytest.param(
        [{"label": "A", "text": "计划"}, {"label": "B", "text": None}, None, {"label": "C", "text": "反馈"}],
        ["计划", "反馈"],
        id="malformed-options",
    ),
])
def test_existing_bank_keeps_siblings_and_readable_options_for_review(options, readable_texts):
    originals = [choice(1), {**choice(2), "options": options}, choice(3)]
    raw = serialize(originals)
    questions = normalize_batch(raw)["questions"]

    assert [row["stem"] for row in questions] == [row["stem"] for row in originals]
    assert [row["sourceLabel"] for row in questions] == [row["sourceLabel"] for row in originals]
    assert [row["answer"] for row in questions] == ["B", "", "B"]
    assert [row["answerSource"] for row in questions] == ["source", "missing", "source"]
    assert [row["sourceLabel"] for row in questions if row.get("optionNeedsReview")] == ["选择题 2"]
    assert [row["sourceLabel"] for row in questions if row.get("answerNeedsReview")] == ["选择题 2"]
    assert [option["text"] for option in questions[1]["options"]] == readable_texts
    assert [questions[index]["options"] for index in (0, 2)] == [originals[index]["options"] for index in (0, 2)]
    with pytest.raises(ValueError, match="第 2 题"):
        normalize_batch(raw, generated=True)


@pytest.mark.parametrize("repair_outcome", ["suggested", "invalid", "upstream_error", "not_needed"])
def test_recall_docx_import_rechecks_only_conflicting_answers(tmp_path, repair_outcome):
    source = "选择题库。第 68 题原文参考答案为 B。"
    upstream_calls = []
    has_conflict = repair_outcome != "not_needed"
    originals = [choice(number, "D" if has_conflict and number == 68 else "B") for number in range(1, 70)]
    repair_note = "原文参考答案为 B，且对应题目的选项 B。"

    def upstream(request):
        upstream_calls.append(request)
        assert request.url.path == "/v1/chat/completions"
        parts = json.loads(request.content)["messages"][1]["content"]
        assert parts[0] == {"type": "text", "text": source}
        if len(upstream_calls) == 1:
            content = serialize(originals)
        else:
            assert has_conflict
            [target] = json.loads(parts[-2]["text"])
            original = originals[67]
            assert target["stem"] == original["stem"]
            assert target["sourceLabel"] == original["sourceLabel"]
            assert target["options"] == original["options"]
            if repair_outcome == "upstream_error":
                return httpx.Response(502, json={"error": {"message": "模拟服务故障"}})
            content = json.dumps({"repairs": [{
                "id": target["id"], "answer": "B" if repair_outcome == "suggested" else "D", "note": repair_note,
            }]}, ensure_ascii=False)
        return model_response(content)

    job = upload_docx(tmp_path, [source], upstream)
    assert job["status"] == "complete", job["error"]
    assert job["questionCount"] == 69
    assert job["completedBatches"] == 1
    questions = job["result"]["questions"]
    assert [row["stem"] for row in questions] == [row["stem"] for row in originals]
    assert [row["sourceLabel"] for row in questions] == [row["sourceLabel"] for row in originals]
    assert [row["options"] for row in questions] == [row["options"] for row in originals]
    assert [row["answer"] for row in questions] == ["B"] * 67 + ["" if has_conflict else "B", "B"]
    assert [row["answerSource"] for row in questions] == ["source"] * 67 + [
        "missing" if has_conflict else "source", "source",
    ]
    assert [row["sourceLabel"] for row in questions if row.get("answerNeedsReview")] == (
        ["选择题 68"] if has_conflict else []
    )
    expectations = [("选择题 68", "B")] if repair_outcome == "suggested" else []
    assert [(row["sourceLabel"], row["suggestedAnswer"]) for row in questions if row.get("suggestedAnswer")] == expectations
    if has_conflict:
        conflict = questions[67]
        assert conflict["answerSource"] == "missing"
        if repair_outcome == "suggested":
            assert conflict["answerRepairNote"] == repair_note
        [warning] = job["result"]["importWarnings"]
        assert warning.startswith("1 道题的答案与选项不匹配")
        assert "核对题目" in warning
    else:
        assert not job["result"].get("importWarnings")
    assert len(upstream_calls) == (2 if has_conflict else 1)


@pytest.mark.parametrize("repair_outcome", ["usable", "duplicate_labels", "invalid_answer"])
def test_recall_repairs_only_deficient_choices_without_replacing_source_options(tmp_path, repair_outcome):
    # The first paragraph crosses the chunk target. The next numbered item starts a new batch.
    chapters = ["1. 第一批。" + "正文" * 3400, "2. 第二批。原文列出 A. 计划 B. 协作 C. 反馈。"]
    deficient = [{"label": "A", "text": "计划"}, {"label": "A", "text": "协作"}]
    originals = [choice(1), choice(2), {**choice(3), "options": deficient}, choice(4)]
    repaired = choice(3)["options"]
    proposal_options = deficient if repair_outcome == "duplicate_labels" else repaired
    proposal_answer = "D" if repair_outcome == "invalid_answer" else "B"
    requests = []

    def upstream(request):
        requests.append(request)
        assert request.url.path == "/v1/chat/completions"
        parts = json.loads(request.content)["messages"][1]["content"]
        if parts[0]["text"] == chapters[0]:
            return model_response(serialize(originals[:1]))
        assert parts[0]["text"] == chapters[1]
        if len(parts) == 2:
            return model_response(serialize(originals[1:]))
        [target] = json.loads(parts[-2]["text"])
        assert target["sourceLabel"] == originals[2]["sourceLabel"]
        assert target["stem"] == originals[2]["stem"]
        assert [option["text"] for option in target["options"]] == ["计划", "协作"]
        return model_response(json.dumps({"repairs": [{
            "id": target["id"], "answer": proposal_answer, "options": proposal_options, "note": "按原文件的选项恢复",
        }]}, ensure_ascii=False))

    job = upload_docx(tmp_path, chapters, upstream)
    assert job["status"] == "complete", job["error"]
    assert job["completedBatches"] == 2
    assert job["questionCount"] == 4
    questions = job["result"]["questions"]
    assert [row["stem"] for row in questions] == [row["stem"] for row in originals]
    assert [row["answer"] for row in questions] == ["B", "B", "", "B"]
    assert [row["sourceLabel"] for row in questions if row.get("optionNeedsReview")] == ["选择题 3"]
    assert [row["sourceLabel"] for row in questions if row.get("answerNeedsReview")] == ["选择题 3"]
    assert [option["text"] for option in questions[2]["options"]] == ["计划", "协作"]
    if repair_outcome == "usable":
        assert questions[2]["suggestedOptions"] == repaired
        assert questions[2]["suggestedAnswer"] == "B"
    else:
        assert not questions[2].get("suggestedOptions")
        assert not questions[2].get("suggestedAnswer")
    assert len(requests) == 3


def test_recall_docx_keeps_readable_rows_when_a_later_batch_fails_validation(tmp_path):
    chapters = ["1. 第一批。" + "正文" * 3400, "2. 无法解析。" + "正文" * 3400, "3. 第三批。"]
    requested = []

    def upstream(request):
        parts = json.loads(request.content)["messages"][1]["content"]
        chapter = chapters.index(parts[0]["text"])
        requested.append(chapter)
        if chapter == 0:
            return model_response(serialize([choice(1), None]))
        if chapter == 1:
            return model_response(serialize([{}]))
        return model_response(json.dumps({"questions": [choice(3)], "hasMore": True}, ensure_ascii=False))

    job = upload_docx(tmp_path, chapters, upstream)
    assert job["status"] == "complete", job["error"]
    assert job["totalBatches"] == 3
    # A usable row alongside one unreadable row is still a partial batch.
    assert job["completedBatches"] == 0
    assert job["canResume"] and job["incompleteBatches"] == [1, 2, 3]
    assert job["questionCount"] == 2
    assert [row["sourceLabel"] for row in job["result"]["questions"]] == ["选择题 1", "选择题 3"]
    batch_warning, row_warning = job["result"]["importWarnings"]
    assert "第 1、2、3 批未完整整理" in batch_warning
    assert "1 个整理结果缺少可用题目字段" in row_warning
    assert requested == [0, 1, 1, 2]



def test_recall_import_backfills_a_missing_explanation_using_the_existing_key(tmp_path):
    original = "原文已经提供的解析。"
    generated = ("A（错误）：实时处理强调时限。\nB（正确）：多道程序设计允许多项作业同时驻留在内存，通过调度共享系统资源。"
                 "\nC（错误）：多重处理强调多个处理器的使用。")
    target = {**choice(1, texts=("实时处理", "多道程序设计", "多重处理")), "explanation": "",
              "stem": "多个作业同时放在主存并共享系统资源，属于哪种技术？"}
    preserved = {**choice(2), "explanation": original}
    figure_only = {**choice(3), "stem": "根据下图判断连接关系。", "explanation": ""}
    requests = []

    def upstream(request):
        system, user = json.loads(request.content)["messages"]
        requests.append(system["content"])
        if len(requests) == 1:
            return model_response(serialize([target, preserved, figure_only]))
        [candidate] = json.loads(user["content"][0]["text"])
        assert candidate["answer"] == "B"
        assert candidate["stem"] == target["stem"]
        assert candidate["options"] == target["options"]
        return model_response(json.dumps({"explanations": [
            {"id": "model-invented-id", "explanation": "不得写入。"},
            {"id": candidate["id"], "explanation": generated, "answer": "A"},
        ]}, ensure_ascii=False))

    job = upload_docx(tmp_path, [target["stem"]], upstream)
    assert job["status"] == "complete", job["error"]
    assert len(requests) == 2
    assert "只输出 JSON 对象" in requests[-1] and "explanations" in requests[-1]
    repaired, unchanged, skipped = job["result"]["questions"]
    assert repaired["answer"] == "B"
    assert repaired["answerSource"] == "source"
    assert repaired["options"] == target["options"]
    assert repaired["explanation"] == generated
    assert repaired["explanationSource"] == "ai"
    assert unchanged["explanation"] == original
    assert "explanationSource" not in unchanged
    assert skipped["explanation"] == ""


def test_recall_import_explanations_stop_soft_after_a_provider_rejection(tmp_path):
    originals = [{**choice(index), "explanation": ""} for index in range(1, 42)]
    requested_batches = []

    def upstream(request):
        system, user = json.loads(request.content)["messages"]
        if '"explanations"' not in system["content"]:
            return model_response(serialize(originals))
        candidates = json.loads(user["content"][0]["text"])
        requested_batches.append(len(candidates))
        if len(requested_batches) == 2:
            return httpx.Response(503, json={"error": {"message": "模拟解析模型暂时不可用"}})
        return model_response(json.dumps({"explanations": [
            {"id": question["id"], "explanation": "A（错误）：计划侧重事前安排。\nB（正确）：协作需要共同参与。\nC（错误）：反馈侧重结果回传。"}
            for question in candidates
        ]}, ensure_ascii=False))

    job = upload_docx(tmp_path, ["已保存题库"], upstream)
    assert job["status"] == "complete", job["error"]
    assert requested_batches == [20, 20]
    questions = job["result"]["questions"]
    assert len(questions) == 41
    assert all(question["answer"] == "B" for question in questions)
    assert all(question["explanationSource"] == "ai" for question in questions[:20])
    assert all(not question["explanation"] for question in questions[20:])


def test_ai_inspects_before_batched_extraction_and_repairs_checked_source_lines(tmp_path):
    events = []

    def inspect(request):
        preview = json.loads(json.loads(request.content)["messages"][1]["content"][0]["text"])
        assert json.loads(request.content)["max_tokens"] == 512
        assert preview["可修复位置数"] == {"join_detached_stems": 1, "normalize_numbered_options": 1,
                                         "join_detached_keys": 1}
        events.append("inspect")
        return model_response(json.dumps({"toolCalls": [{"name": name} for name in
            ("join_detached_stems", "normalize_numbered_options", "join_detached_keys", "organize_questions")]}))

    def extract(request):
        events.append("extract")
        text = json.loads(request.content)["messages"][1]["content"][0]["text"]
        assert "1．选出正确选项？" in text and "A. 甲\nB. 乙\n答：B" in text and "答：\nA" not in text
        safe = {**choice(1), "stem": "选出正确选项？"}
        orphan = {**safe, "stem": "2．"}
        return model_response(serialize([safe, orphan]))

    job = upload_docx(tmp_path, ["一．选择题", "1", "选出正确选项？", "(1)甲 (2)乙", "答：(2)",
                                 "2．二选一？", "A. 甲 B. 乙", "答：", "A"], extract, inspect=inspect)
    assert job["status"] == "complete", job.get("error")
    assert events == ["inspect", "extract"]
    row, = job["result"]["questions"]
    assert row["sourceSection"] == "选择题" and row["sourceLabel"] == "选择题 1"
    assert "只有题号" in job["result"]["importWarnings"][0]


def test_annotated_docx_tool_is_selected_by_ai_and_explicitly_negotiated(tmp_path):
    paragraphs = ["一、选择题", "1. 选出正确项？", "(1)甲 (2)乙 (3)丙", "答：(1)、(3)",
                  "2. 哪个是选项？", "A. 甲 B. 乙", "答：B", "二、简答题", "1. 简述理由。", "答：原文。"]
    def inspect(request):
        preview = json.loads(json.loads(request.content)["messages"][1]["content"][0]["text"])
        assert "extract_annotated_bank" in preview["可用工具"]
        return model_response('{"toolCalls":[{"name":"normalize_numbered_options"},{"name":"extract_annotated_bank"}]}')
    def extract(_):
        pytest.fail("Structured source does not need remote re-transcription")
    job = upload_docx(tmp_path, paragraphs, extract, inspect=inspect, source_layout="annotated-docx")
    assert job["status"] == "complete"
    assert job["inspectionTools"] == ["normalize_numbered_options", "extract_annotated_bank"]
    result = job["result"]
    assert "questions" not in result and "答：AC" in result["text"]
    assert result["sourceLayout"] == {"kind": "annotated-docx", "edits": [{
        "before": ["(1)甲 (2)乙 (3)丙", "答：(1)、(3)"], "after": ["A. 甲", "B. 乙", "C. 丙", "答：AC"],
    }]}


def test_visual_or_table_numbers_and_ambiguous_keys_are_not_rewritten():
    from modules.study.recall.bank_intake import SourceInspection, unusable_question, tool_plan
    text = "三．简答题\n1\n〔DOCX 题图 F003〕\n2．计算\n进程\n2\n等待时间\n3\n4\n答：可见原图"
    section = SourceInspection(text, allow_annotated=True)
    assert not section.fast and not section.edits
    assert unusable_question("1", []) and not unusable_question("1", ["real-image"])
    assert not unusable_question("2+2=?", [])
    with pytest.raises(ValueError):
        tool_plan('{"toolCalls":[{"name":"extract_annotated_bank"}]}', section.tools)
    with pytest.raises(ValueError):
        tool_plan('{"toolCalls":[{"name":"arbitrary_file_write"}]}', section.tools)


def test_inspection_can_move_verified_trailing_answer_keys_back_to_their_source_questions():
    from modules.study.recall.bank_intake import SourceInspection
    source = "一、选择题\n1. 哪两个？\nA. 甲 B. 乙 C. 丙\n2. 什么颜色？\nA. 青 B. 红 C. 蓝\n参考答案\n1. AC 2. B"
    inspected = SourceInspection(source, allow_annotated=True)
    assert "link_answer_table" in inspected.tools
    text, edits, applied = inspected.apply(["link_answer_table", "organize_questions"])
    assert applied == ["link_answer_table"]
    assert len(edits) == 3
    assert text == "一、选择题\n1. 哪两个？\nA. 甲 B. 乙 C. 丙\n答：AC\n2. 什么颜色？\nA. 青 B. 红 C. 蓝\n答：B"
    for unsafe in (source.replace("2. 什么颜色", "1. 什么颜色"), source.replace("2. B", "2. Z"),
                   source.replace("2. B", "2. B\n图示参考"), source.replace("2. 什么颜色", "答：B\n2. 什么颜色")):
        checked = SourceInspection(unsafe)
        assert "link_answer_table" not in checked.tools
        assert checked.apply([]) == (unsafe, [], [])


def test_empty_rows_require_a_bound_prompt_figure_not_a_model_claim():
    from modules.study.recall.bank_intake import unusable_question
    from modules.study.recall.docx_import import bind_docx_figures, limit_docx_figure_claims
    rows = [{"type": "short", "stem": "", "answer": "", "figureRefs": [ref]} for ref in ("F001", "F002", "F999")]
    questions = normalize_batch(serialize(rows), allow_figures=True)["questions"]
    source = "〔DOCX 题图 F001〕\n〔DOCX 参考图 F002〕"
    limit_docx_figure_claims(questions, source)
    bind_docx_figures(questions, source, {"F001": "real-prompt-image"}, {"F002": "explanation-image"})
    kept = [q for q in questions if not unusable_question(q["stem"], q.get("figureAssetIds"))]
    assert len(kept) == 1 and kept[0]["figureAssetIds"] == ["real-prompt-image"]
    assert unusable_question("2．答：B", []) and unusable_question("（ ）", [])


@pytest.mark.parametrize("bad_plan", ["[]", "null", '[{"name":"organize_questions"}]', "true"])
def test_non_object_inspection_plan_can_be_repaired(bad_plan):
    from modules.study.recall.bank_intake import tool_plan
    with pytest.raises(ValueError, match="可用工具"):
        tool_plan(bad_plan, {"organize_questions"})


def test_native_layout_includes_exact_key_repairs_even_when_planner_omits_them(tmp_path):
    source = ["一．选择题", "1. 选出两项。", "(1)甲 (2)乙 (3)丙", "答：(1)、(3)",
              "2. 应选择哪一项？", "A. 甲 B. 乙", "答：", "B"]
    selected = ["normalize_numbered_options", "extract_annotated_bank"]
    def inspect(_):
        return model_response(json.dumps({"toolCalls": [{"name": name} for name in selected]}))
    job = upload_docx(tmp_path, source, lambda _: pytest.fail("unexpected extra model call"),
                      inspect=inspect, source_layout="annotated-docx")
    assert job["status"] == "complete", job["error"]
    assert job["requestedInspectionTools"] == selected
    assert job["inspectionTools"] == ["normalize_numbered_options", "join_detached_keys", "extract_annotated_bank"]
    assert "答：AC" in job["result"]["text"] and "答：B" in job["result"]["text"]
    assert len(job["result"]["sourceLayout"]["edits"]) == 2

    from modules.study.recall.bank_intake import SourceInspection
    original = "\n".join(source)
    assert SourceInspection(original).apply(["organize_questions"]) == (original, [], [])


def test_ai_import_splits_glued_options_and_normalizes_multi_blank_stems_and_docx_underlines():
    from modules.study.recall.ai_import import normalize_question_row
    from modules.study.recall.docx_import import extract_docx_text

    # 1. Glued option D inside option C ("等待时间   D触发时间") is deterministically split
    choice_row = normalize_question_row({
        "type": "choice",
        "stem": "作业从进入后备队列到被调度程序选中的时间间隔称为 。",
        "options": [
            {"label": "A", "text": "周转时间"},
            {"label": "B", "text": "响应时间"},
            {"label": "C", "text": "等待时间   D触发时间"},
        ],
        "answer": "C",
        "answerSource": "source",
    }, 0, generated=False, allow_figures=False)
    assert [(o["label"], o["text"]) for o in choice_row["options"]] == [
        ("A", "周转时间"),
        ("B", "响应时间"),
        ("C", "等待时间"),
        ("D", "触发时间"),
    ]
    assert choice_row["answer"] == "C"

    # 2. Multi-blank stem with space gaps normalizes to 6 ______ slots & splits 6-part answer
    blank_row = normalize_question_row({
        "type": "blank",
        "stem": (
            "根据服务对象不同，常用的单处理机OS可以分为如下三种类型："
            "允许多个用户在其终端上同时交互地使用计算机的OS称为    系统，它通常采用    策略为用户服务；"
            "允许用户把若干个作业提交计算机系统集中处理的OS称为    系统，衡量这种系统性能的一个主要指标是系统的    ；"
            "在    系统控制下，计算机系统能及时处理由过程控制反馈的数据并做出响应。设计这种系统时应首先考虑系统的    。"
        ),
        "answer": "分时、时间片轮转、批处理、吞吐量、实时、可靠性",
        "answerSource": "source",
    }, 1, generated=False, allow_figures=False)
    assert blank_row["stem"].count("______") == 6
    assert blank_row["blankAnswers"] == [["分时"], ["时间片轮转"], ["批处理"], ["吞吐量"], ["实时"], ["可靠性"]]

    # 3. DOCX underlined whitespace runs extract directly as ______ blanks
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("word/document.xml", (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:p>'
            '<w:r><w:t>OS称为</w:t></w:r>'
            '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">    </w:t></w:r>'
            '<w:r><w:t>系统，它采用</w:t></w:r>'
            '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r>'
            '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r>'
            '<w:r><w:t>策略。</w:t></w:r>'
            '</w:p>'
            '</w:body></w:document>'
        ))
    extracted = extract_docx_text(buf.getvalue())
    assert extracted == "OS称为______系统，它采用______策略。"


def test_multi_blank_edge_cases_uncollapse_and_pdf_span_gaps():
    from modules.study.recall.ai_import import normalize_question_row
    from modules.study.recall.docx_import import extract_docx_text
    from modules.study.recall.pdf_text import join_pdf_line_spans

    # 1. Mixed stem (1 explicit ______ + spaces/NBSP/fullwidth/empty-paren) + collapsed single-string blankAnswers
    mixed = normalize_question_row({
        "type": "blank",
        "stem": (
            "OS称为______系统，它通常采用\u00a0\u00a0\u00a0策略；"
            "集中处理的OS称为（ ）系统，指标是系统的\u3000；"
            "在\t系统控制下，首先考虑系统的   。"
        ),
        "answer": "分时、时间片轮转、批处理、吞吐量、实时、可靠性",
        "blankAnswers": [["分时、时间片轮转、批处理、吞吐量、实时、可靠性"]],
        "answerSource": "source",
    }, 0, generated=False, allow_figures=False)
    assert mixed["stem"].count("______") == 6
    assert mixed["blankAnswers"] == [["分时"], ["时间片轮转"], ["批处理"], ["吞吐量"], ["实时"], ["可靠性"]]

    # 2. Small-model flat-group mistake [["a", "b", "c", "d", "e", "f"]] unwraps to 6 groups
    flat_group = normalize_question_row({
        "type": "blank",
        "stem": "OS称为 系统，它采用 策略，集中处理称为 系统，指标是 ；在 系统控制下，首先考虑 。",
        "answer": "(1)分时 (2)时间片轮转 (3)批处理 (4)吞吐量 (5)实时 (6)可靠性",
        "blankAnswers": [["分时", "时间片轮转", "批处理", "吞吐量", "实时", "可靠性"]],
        "answerSource": "source",
    }, 1, generated=False, allow_figures=False)
    assert flat_group["stem"].count("______") == 6
    assert flat_group["blankAnswers"] == [["分时"], ["时间片轮转"], ["批处理"], ["吞吐量"], ["实时"], ["可靠性"]]

    # 3. Stem completely missing blank markers still yields multi-blank blankAnswers from numbered/delimited answer
    no_markers = normalize_question_row({
        "type": "blank",
        "stem": "操作系统的四个基本特征分别是并发、共享、虚拟和异步。",
        "answer": "第一空：并发；第二空：共享；第三空：虚拟；第四空：异步",
        "blankAnswers": [],
        "answerSource": "source",
    }, 2, generated=False, allow_figures=False)
    assert no_markers["blankAnswers"] == [["并发"], ["共享"], ["虚拟"], ["异步"]]

    # 4. DOCX underlined run mixing blank spaces and punctuation (e.g. <u>   ，</u>) preserves blank
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("word/document.xml", (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:p>'
            '<w:r><w:t>主要指标是</w:t></w:r>'
            '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   ，</w:t></w:r>'
            '<w:r><w:t>首先考虑</w:t></w:r>'
            '<w:r><w:rPr><w:bdr w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r>'
            '<w:r><w:t>。</w:t></w:r>'
            '</w:p></w:body></w:document>'
        ))
    assert extract_docx_text(buf.getvalue()) == "主要指标是______，首先考虑______。"

    # 5. PDF horizontal span gaps with vector underline become ______; plain wide gaps stay spaced
    spans = [
        {"text": "OS称为", "bbox": [50, 100, 90, 112], "size": 12},
        {"text": "系统，采用", "bbox": [150, 100, 210, 112], "size": 12},
        {"text": "策略。", "bbox": [270, 100, 305, 112], "size": 12},
    ]
    underlines = [(92.0, 148.0, 113.0), (212.0, 268.0, 113.0)]
    joined = join_pdf_line_spans(spans, underlines)
    assert joined.count("______") == 2
    assert "OS称为 ______ 系统，采用 ______ 策略。" == joined


def test_docx_tables_and_flattened_table_and_pseudocode_code_blocks():
    from modules.study.recall.ai_import import normalize_question_row
    from modules.study.recall.docx_import import extract_docx_text

    # 1. Word <w:tbl> extracts as a GFM Markdown table in both stem and answer
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("word/document.xml", (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:p><w:r><w:t>1. 假定在单 CPU 条件下有下列要执行的作业：</w:t></w:r></w:p>'
            '<w:tbl>'
            '<w:tr><w:tc><w:p><w:r><w:t>作业</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>运行时间</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>优先级</w:t></w:r></w:p></w:tc></w:tr>'
            '<w:tr><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>10</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc></w:tr>'
            '<w:tr><w:tc><w:p><w:r><w:t>2</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>4</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>3</w:t></w:r></w:p></w:tc></w:tr>'
            '</w:tbl>'
            '</w:body></w:document>'
        ))
    extracted = extract_docx_text(buf.getvalue())
    assert "| 作业 | 运行时间 | 优先级 |" in extracted
    assert "| --- | --- | --- |" in extracted
    assert "| 1 | 10 | 2 |" in extracted
    assert "| 2 | 4 | 3 |" in extracted

    # 2. Flattened numeric tables in stem & answer reconstruct to GFM Markdown tables, and PV pseudocode wraps in ```text
    row = normalize_question_row({
        "type": "short",
        "stem": (
            "假定在单CPU条件下有下列要执行的作业：\n"
            "作业\n运行时间\n优先级\n1\n10\n2\n2\n4\n3\n3\n3\n0\n"
            "求各作业的周转时间。"
        ),
        "answer": (
            "(1)非抢占式优先级算法作业的执行情况如下：\n"
            "作业\n到达时间\n运行时间\n完成时间\n周转时间\n带权周转时间\n"
            "1\n0\n10\n10\n10\n1.0\n"
            "2\n1\n4\n17\n16\n4.0"
        ),
        "answerSource": "source",
    }, 0, generated=False, allow_figures=False)
    assert "| 作业 | 运行时间 | 优先级 |" in row["stem"]
    assert "| 3 | 3 | 0 |" in row["stem"]
    assert "| 作业 | 到达时间 | 运行时间 | 完成时间 | 周转时间 | 带权周转时间 |" in row["answer"]
    assert "| 1 | 0 | 10 | 10 | 10 | 1.0 |" in row["answer"]

    pv_row = normalize_question_row({
        "type": "short",
        "stem": (
            "用PV操作解决读者写者问题的正确程序如下：\n"
            "begin S, Sr: Semaphore; rc: integer;\n"
            "S:=1; Sr:=1; rc:=0;\n"
            "cobegin PROCESS Reader i (i=1,2...)\n"
            "begin P(Sr)\n"
            "rc:=rc+1;\n"
            "if rc=1 then P(S);\n"
            "V(Sr);\n"
            "end;"
        ),
        "answer": "使用互斥信号量 Sr 保护读者计数 rc，S 互斥读写。",
        "answerSource": "source",
    }, 1, generated=False, allow_figures=False)
    assert pv_row["stem"].startswith("用PV操作解决读者写者问题的正确程序如下：\n```text\nbegin S, Sr: Semaphore;")
    assert pv_row["stem"].endswith("end;\n```")


def test_docx_nested_table_and_sdt_inside_cell_are_preserved():
    from modules.study.recall.docx_import import extract_docx_figures, extract_docx_text

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("word/document.xml", (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:tbl>'
            '<w:tr>'
            '<w:tc><w:p><w:r><w:t>题目</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>嵌套信息</w:t></w:r></w:p></w:tc>'
            '</w:tr>'
            '<w:tr>'
            '<w:tc><w:sdt><w:sdtContent><w:p><w:r><w:t>进程调度</w:t></w:r></w:p></w:sdtContent></w:sdt></w:tc>'
            '<w:tc>'
            '<w:p><w:r><w:t>外层说明</w:t></w:r></w:p>'
            '<w:tbl><w:tr>'
            '<w:tc><w:p><w:r><w:t>子键</w:t></w:r></w:p></w:tc>'
            '<w:tc><w:p><w:r><w:t>子值</w:t></w:r></w:p></w:tc>'
            '</w:tr></w:tbl>'
            '</w:tc>'
            '</w:tr>'
            '</w:tbl>'
            '</w:body></w:document>'
        ))

    extracted = extract_docx_text(buf.getvalue())
    assert "| 题目 | 嵌套信息 |" in extracted
    assert "进程调度" in extracted
    assert "外层说明" in extracted
    assert "子键" in extracted and "子值" in extracted

    fig_extracted = extract_docx_figures(buf.getvalue()).text
    assert "| 题目 | 嵌套信息 |" in fig_extracted
    assert "进程调度" in fig_extracted
    assert "子键" in fig_extracted and "子值" in fig_extracted


def test_flat_table_header_detection_stops_before_process_identifiers():
    from modules.study.recall.ai_import import normalize_question_row

    row = normalize_question_row({
        "type": "short",
        "stem": (
            "某系统有三个进程：\n"
            "进程\n到达时间\n运行时间\n"
            "P1\n0\n5\n"
            "P2\n1\n3\n"
            "P3\n2\n4\n"
            "求平均周转时间。"
        ),
        "answer": "平均周转时间为 6。",
        "answerSource": "source",
    }, 0, generated=False, allow_figures=False)
    assert "| 进程 | 到达时间 | 运行时间 |" in row["stem"]
    assert "| P1 | 0 | 5 |" in row["stem"]
    assert "| P2 | 1 | 3 |" in row["stem"]
    assert "| P3 | 2 | 4 |" in row["stem"]


@pytest.mark.parametrize("generated", [True, False])
def test_a_blank_answered_only_in_blank_answers_keeps_that_answer(generated):
    # A generated CET-4 question came back with the word in blankAnswers and "answer" empty: it was
    # stored as having no answer ("提交后需自评") although the key was right there.
    row = {
        "type": "blank",
        "stem": "We should welcome AI's benefits while staying aware of its ______ problems.",
        "sourceLabel": "人工智能的恰当使用",
        "options": [],
        "answer": "",
        "blankAnswers": [["potential"]],
        "answerSource": "ai",
        "explanation": "空处应填 potential。",
    }
    [question] = normalize_batch(serialize([row]), generated=generated)["questions"]

    assert question["answer"] == "potential"
    assert question["blankAnswers"] == [["potential"]]
    assert question["answerSource"] == "ai"
    assert not any("标准答案" in warning for warning in question["warnings"])


def test_a_multi_blank_answer_lists_each_blank_and_its_synonyms():
    row = {
        "type": "blank", "stem": "The ______ industry grew ______.", "options": [], "answer": "",
        "blankAnswers": [["short video", "short-video"], ["rapidly"]], "answerSource": "ai", "explanation": "",
    }
    [question] = normalize_batch(serialize([row]), generated=True)["questions"]

    assert question["answer"] == "short video / short-video；rapidly"
    assert question["answerSource"] == "ai"


@pytest.mark.parametrize(("stem", "answer", "blanks", "slots", "groups"), [
    ("调度分为______和______。", "抢占式", [], 2, 1),
    ("算法有（ ）和＿＿。", "标准化（归一化）", [["标准化", "归一化"]], 2, 1),
    ("方法为______和______。", "标准化 / 归一化", [["标准化", "归一化"]], 2, 1),
    ("先______再______。", "读；写", [["读", "阅读"]], 2, 1),
    ("三种状态为______、______和______。", "就绪；等待", [], 3, 2),
    ("三种状态为______、______和______。", "(1) 就绪 (2) 等待", [], 3, 2),
    ("两种状态是______和______。", "用户态；内核态；空闲", [], 2, 3),
    ("状态是______。", "用户态；内核态", [["用户态"], ["内核态"]], 1, 2),
])
def test_blank_mismatch_keeps_original_key_and_reports_group_count(stem, answer, blanks, slots, groups):
    original = {"type": "blank", "stem": stem, "answer": answer, "answerSource": "source", "blankAnswers": blanks}
    [row] = normalize_batch(serialize([original]))["questions"]
    assert row["answer"] == answer
    assert row["answerSource"] == "source"
    assert row["answerNeedsReview"] is True
    assert not row.get("optionNeedsReview")
    assert row["warnings"] == [f"填空答案待核对：题干有 {slots} 个空，答案有 {groups} 组。请按空位顺序用分号分隔答案。"]
    if blanks:
        assert row["blankAnswers"] == blanks


@pytest.mark.parametrize(("stem", "answer", "blanks", "expected"), [
    ("算法是______。", "标准化 / 归一化", [["标准化", "归一化"]], [["标准化", "归一化"]]),
    ("坐标是______。", "(1,2)", [], []),
    ("两种状态是______和______。", "用户态；内核态", [["用户态", "内核态"]], [["用户态"], ["内核态"]]),
    ("两种状态是______和______。", "", [], []),
    ("请列举状态。", "用户态；内核态", [], [["用户态"], ["内核态"]]),
])
def test_blank_review_preserves_aligned_synonymous_missing_and_implicit_keys(stem, answer, blanks, expected):
    original = {"type": "blank", "stem": stem, "answer": answer, "answerSource": "source", "blankAnswers": blanks}
    [row] = normalize_batch(serialize([original]))["questions"]
    assert not row.get("answerNeedsReview")
    assert row["blankAnswers"] == expected
    assert row["answerSource"] == ("source" if answer or blanks else "missing")


def test_blank_aliases_without_answer_text_cannot_prove_slot_order():
    original = {"type": "blank", "stem": "两种方法为____和____。", "answer": "",
                "blankAnswers": [["标准化", "归一化"]], "answerSource": "source"}
    [row] = normalize_batch(serialize([original]))["questions"]
    assert row["answerNeedsReview"] is True
    assert row["blankAnswers"] == original["blankAnswers"]
    assert row["answer"] == "标准化 / 归一化"


@pytest.mark.parametrize("proposal", [
    "用户态；内核态", "用户态", "用户态；内核态；空闲", "用户态；未知",
    "用户态；；内核态", "用户态 / 目态", "user mode", None,
])
def test_import_only_suggests_aligned_blank_repairs_and_keeps_the_batch(tmp_path, proposal):
    original = {"type": "blank", "stem": "两种状态为______和______。", "answer": "用户态", "answerSource": "source"}
    aligned = {**original, "stem": "正常题______。", "explanation": "原稿已有解析。"}
    requests = []

    def upstream(request):
        system, user = json.loads(request.content)["messages"]
        requests.append(system["content"])
        if len(requests) == 1:
            return model_response(serialize([aligned, original, choice(3)]))
        assert "repairs" in system["content"]
        [target] = json.loads(user["content"][-2]["text"])
        assert target["type"] == "blank" and target["stem"] == original["stem"]
        assert target["answer"] == "用户态" and target["slotCount"] == 2
        if proposal is None:
            raise httpx.ReadTimeout("模拟复核超时")
        return model_response(json.dumps({"repairs": [
            {"id": target["id"], "answer": proposal, "note": "按原文顺序分组。"},
        ]}))

    job = upload_docx(tmp_path, ["两种状态为______和______。答案：用户态；内核态"], upstream)
    assert job["status"] == "complete", job["error"]
    assert len(requests) == 2  # No explanatory follow-up for an unverified key.
    first, target, last = job["result"]["questions"]
    assert first["answer"] == "用户态" and last["answer"] == "B"
    assert target["answer"] == "用户态" and target["answerSource"] == "source"
    assert target["answerNeedsReview"] is True and not target["explanation"]
    assert target["blankAnswers"] == []
    [warning] = job["result"]["importWarnings"]
    assert "1 道填空题" in warning and "选项" not in warning
    if proposal == "用户态；内核态":
        assert target["suggestedAnswer"] == proposal
        assert target["answerRepairNote"] == "按原文顺序分组。"
    else:
        assert "suggestedAnswer" not in target and "answerRepairNote" not in target


def test_invalid_blank_repair_keeps_independent_choice_suggestion(tmp_path):
    def upstream(request):
        system, user = json.loads(request.content)["messages"]
        if "repairs" not in system["content"]:
            return model_response(serialize([choice(1, "D"), {
                "type": "blank", "stem": "两种状态为______和______。", "answer": "用户态", "answerSource": "source",
            }]))
        first, second = json.loads(user["content"][-2]["text"])
        return model_response(json.dumps({"repairs": [
            {"id": second["id"], "answer": ["错误格式"]}, {"id": first["id"], "answer": "B"},
        ]}))

    job = upload_docx(tmp_path, ["两道题的原稿。"], upstream)
    assert job["status"] == "complete", job["error"]
    first, second = job["result"]["questions"]
    assert first["suggestedAnswer"] == "B"
    assert "suggestedAnswer" not in second
    assert len(job["result"]["importWarnings"]) == 2


def test_inspection_protects_examples_during_real_tool_dispatch(tmp_path):
    example = "~~~text\n二、选择题\n9. 假题\n答案：\nB\n~~~"

    def inspect(request):
        preview = json.loads(json.loads(request.content)["messages"][1]["content"][0]["text"])
        assert preview["章节"] == ["一、简答题"]
        assert "extract_annotated_bank" not in preview["可用工具"]
        assert preview["可修复位置数"] == {"join_detached_keys": 1}
        return model_response('{"toolCalls":[{"name":"join_detached_keys"},{"name":"organize_questions"}]}')

    def extract(request):
        source = json.loads(request.content)["messages"][1]["content"][0]["text"]
        assert example in source and "答案：A" in source
        return model_response(serialize([{"type": "short", "stem": "说明代码。", "answer": "A",
                                          "answerSource": "source", "explanation": "原文给出。"}]))

    job = upload_docx(tmp_path, ["一、简答题", "1. 说明代码。", *example.splitlines(), "答案：", "A",
                                 "2. 第二题。", "答案：正确"], extract, inspect=inspect, source_layout="annotated-docx")
    assert job["status"] == "complete", job.get("error")
    assert job["inspectionTools"] == ["join_detached_keys", "organize_questions"]
    assert job["result"]["questions"][0]["sourceLabel"] == "简答题 1"


def test_inspection_keeps_review_notice_even_on_the_annotated_path(tmp_path):
    def inspect(request):
        preview = json.loads(json.loads(request.content)["messages"][1]["content"][0]["text"])
        assert preview["待核对公式行"] == [2]
        return model_response('{"toolCalls":[{"name":"extract_annotated_bank"}]}')

    job = upload_docx(tmp_path, ["计算题", "1. 求【公式待核对】23。", "答案：5", "2. 求和。", "答案：4"],
                      lambda _: pytest.fail("unexpected transcription"), inspect=inspect, source_layout="annotated-docx")
    assert job["status"] == "complete"
    assert "1 处 Word 公式待核对" in job["result"]["importWarnings"][0]
    assert "【公式待核对】23" in job["result"]["text"]


def test_empty_middle_batch_is_retryable_not_a_checkpoint(tmp_path):
    chapters = ["1. 第一批。" + "正文" * 3400, "2. 无法解析。" + "正文" * 3400, "3. 第三批。"]

    def upstream(request):
        parts = json.loads(request.content)["messages"][1]["content"]
        index = chapters.index(parts[0]["text"])
        return model_response(serialize([] if index == 1 else [choice(index + 1)]))

    job = upload_docx(tmp_path, chapters, upstream)
    assert job["canResume"] and job["incompleteBatches"] == [2]
    assert job["completedBatches"] == job["questionCount"] == 2
    service = AiImportService(tmp_path / "ai.sqlite")
    with service.connect() as db:
        assert db.execute("SELECT position FROM import_batches ORDER BY position").fetchall() == [(0,), (2,)]


def test_malformed_formula_in_model_result_quarantines_only_that_question(tmp_path):
    def upstream(request):
        rows = [choice(1), choice(2)]
        rows[0]["stem"] = r"选择 \(x\] 的结果"
        rows[1]["stem"] = r"选择 \(x\) 的结果"
        return model_response(serialize(rows))

    job = upload_docx(tmp_path, ["1. 第一道", "2. 第二道"], upstream)
    assert job["status"] == "complete"
    bad, good = job["result"]["questions"]
    assert bad["answerNeedsReview"] and bad["verification"]["status"] == "needs_review"
    assert bad["answer"] == "B" and not good.get("answerNeedsReview")
    assert any("1 道题的公式待核对" in s for s in job["result"]["importWarnings"])


def test_local_text_pdf_mixed_scan_surfaces_affected_page_in_job(tmp_path):
    pdf = pytest.importorskip("pymupdf")
    with pdf.open() as document:
        page = document.new_page()
        page.insert_text((32, 60), "1. Which queue should we use when ordering by first arrival time?")
        page.insert_text((32, 90), "A. first-in first-out  B. last-in first-out")
        page.insert_text((32, 120), "Answer: A")
        document.new_page()
        content = document.tobytes()

    def route(request):
        body = json.loads(request.content)
        if body["messages"][0]["content"].startswith("你负责在切题之前"):
            return model_response('{"toolCalls":[{"name":"organize_questions"}]}')
        return model_response(serialize([choice(1)]))

    service = AiImportService(tmp_path / "job.sqlite", transport=httpx.MockTransport(route))
    service.store.save({"provider": "openai", "generator": "api", "baseUrl": "https://model.test/v1",
                        "model": "mock-model", "apiKey": "fixture"})

    async def import_pdf():
        job = await service.create_job("mock.pdf", content)
        if task := service.tasks.get(job["id"]):
            await task
        return service.get_job(job["id"])

    job = asyncio.run(import_pdf())
    assert job["status"] == "complete", job.get("error")
    assert any("第 2 页" in item and "扫描" in item for item in job["result"]["importWarnings"])


@pytest.mark.parametrize("stem", [
    "（原题缺失/乱码，略）", "第 59 题：（原题缺失／乱码，略）", "59. 原题缺失", "题干乱码",
    "（略）", "略", "见原卷", "【原题无法识别，已省略】", "原题内容缺失", "乱码", "���",
])
def test_missing_stem_is_never_a_ready_question(stem):
    from modules.study.recall.bank_intake import unusable_question
    assert unusable_question(stem, [])
    raw = serialize([{"type": "short", "stem": stem, "answer": "猜测"}])
    [row] = normalize_batch(raw)["questions"]
    assert row["answerNeedsReview"] and "题干" in row["warnings"][0]
    with pytest.raises(ValueError, match="题干"):
        normalize_batch(raw, generated=True)


def test_placeholder_detection_preserves_real_questions_and_rich_passage():
    from modules.study.recall.bank_intake import unusable_question
    passage = "变量 | 值\n:--- | ---:\n$x$ | 1\n$y$ | 2"
    for stem in ("为什么会发生乱码？", "简述策略（证明略）。", "请补充原题缺失的条件。", "略述下表的规律。"):
        assert not unusable_question(stem, [])
        [row] = normalize_batch(serialize([{"type": "short", "stem": stem, "passage": passage}]))["questions"]
        assert row["passage"] == passage and not row.get("answerNeedsReview")


def test_figure_placeholder_requires_actual_prompt_image_and_never_uses_solution(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from modules.study.recall import ai_import
    source = "〔DOCX 题图 F001〕\n〔DOCX 参考图 F002〕"
    doc = SimpleNamespace(text=source, question_refs={"F001": "prompt"}, explanation_refs={"F002": "solution"},
                          assets=[{"id": "prompt"}, {"id": "solution"}], missing=0)
    monkeypatch.setattr(ai_import, "extract_docx_figures", lambda _: doc)
    rows = [{"type": "short", "stem": "（原题缺失/乱码，略）", "figureRefs": [ref]}
            for ref in ("F001", "F002", "F999")]
    job = upload_docx(tmp_path, ["图片"], lambda _: model_response(serialize(rows)))
    assert job["status"] == "complete", job.get("error")
    [row] = job["result"]["questions"]
    assert row["stem"] == row["raw"] == "题目见原图" and row["figureAssetIds"] == ["prompt"]
    assert row["answerNeedsReview"] and "题干" in row["warnings"][0]
    assert any("2 条" in warning for warning in job["result"]["importWarnings"])
    assert all("选项" not in warning for warning in job["result"]["importWarnings"])


@pytest.mark.parametrize("heading", ["四、简答题", "综合应用题", "分析题", "计算题", ""])
def test_trailing_letter_data_in_open_question_is_not_an_answer_key(heading):
    from modules.study.recall.bank_intake import SourceInspection
    source = f"{heading}\n59. 比较以下两种方案。\n| A. 方案 | B. 方案 |\n| --- | --- |\n| 1 | 2 |\n参考答案\n59.A"
    assert SourceInspection(source).apply(["link_answer_table"]) == (source, [], [])


@pytest.mark.parametrize("model_stem", ["（原题缺失/乱码，略）", "根据下表计算。", "根据下表计算。\n|x|y|\n|---|---|\n|9|9|"])
def test_short_import_recovers_unique_source_table_formula_and_excludes_answer(tmp_path, model_stem):
    prompt = "根据下表计算。\n| 变量 | 值 |\n| :--- | ---: |\n| $x$ | 3 |\n求 $x^2$。"
    original = ["三、简答题", *("59. " + prompt).splitlines(), "答：9", "60. 下一题。", "答：10"]
    row = {"type": "short", "stem": model_stem, "sourceLabel": "简答题 59", "answer": "", "explanation": "平方。"}
    job = upload_docx(tmp_path, original, lambda _: model_response(serialize([row])))
    assert job["status"] == "complete", job.get("error")
    [result] = job["result"]["questions"]
    assert result["stem"] == result["raw"] == prompt and result["sourceLabel"] == "简答题 59"
    assert result["answer"] == "9" and result["answerSource"] == "source"


def test_ambiguous_or_conflicting_source_numbers_never_transplant_a_table():
    original = "简答题\n1. 甲？\n|a|b|\n|---|---|\n|1|2|\n2. 乙？\n|c|d|\n|---|---|\n|3|4|"
    row = {"type": "short", "stem": "乙？", "sourceLabel": "简答题 1"}
    [result] = normalize_batch(serialize([row]), source_text=original)["questions"]
    assert result["stem"] == "乙？"
    ambiguous = original.replace("2. 乙", "1. 乙")
    [result] = normalize_batch(serialize([{**row, "stem": "（略）"}]), source_text=ambiguous)["questions"]
    assert result["answerNeedsReview"] and "|" not in result["stem"]


def test_unnumbered_short_source_keeps_prompt_and_answer_tables_separate():
    prompt = "根据下表计算。\n|变量|值|\n|---|---|\n|x|1|"
    answer = "|变量|结果|\n|---|---|\n|y|$x+1$|"
    original = prompt + "\n答案：\n" + answer
    row = {"type": "short", "stem": "根据下表计算。", "answer": "2"}
    [result] = normalize_batch(serialize([row]), source_text=original)["questions"]
    assert result["stem"] == prompt and result["answer"] == answer and result["answerSource"] == "source"


def test_open_prompt_keeps_code_examples_and_excludes_inline_key():
    prompt = "说明 $x$。\n~~~text\n答案：示例\n2. 示例\n~~~\n求值。"
    original = "简答题\n59. " + prompt + "答案：不能展示\n60. 下一题。"
    raw = serialize([{"type": "short", "stem": "见原卷", "sourceLabel": "简答题 59"}])
    [result] = normalize_batch(raw, source_text=original)["questions"]
    assert result["stem"] == prompt and "不能展示" not in result["raw"]


def test_unresolved_visual_dependency_is_flagged_without_inventing_an_answer(tmp_path):
    rows = [{"type": "short", "stem": f"根据{visual}求和。"} for visual in ("下表", "题图")]
    job = upload_docx(tmp_path, ["未识别出图表"], lambda _: model_response(serialize(rows)))
    assert job["status"] == "complete"
    for row in job["result"]["questions"]:
        assert row["answerNeedsReview"] and "图表" in row["warnings"][0] and row["answer"] == ""
