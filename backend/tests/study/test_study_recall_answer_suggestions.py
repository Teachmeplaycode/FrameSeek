import json

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.study.recall import ai_import
from modules.study.recall.ai_import import AiImportService, create_ai_router, normalize_question_row


SECRET = "model-fixture-token"


@pytest.fixture
def suggestion_api(tmp_path):
    def create(upstream, **settings):
        service = AiImportService(tmp_path / "ai.sqlite", transport=httpx.MockTransport(upstream))
        service.store.save({
            "provider": "openai", "generator": "api", "baseUrl": "https://model.test/v1",
            "model": "fixture-model", "apiKey": SECRET, **settings,
        })
        app = FastAPI()
        app.include_router(create_ai_router(service))
        return TestClient(app)

    return create


def question(question_id, stem="3 和 5 哪个更大？"):
    return {"id": question_id, "stem": stem, "options": [{"label": "A", "text": "3"}, {"label": "B", "text": "5"}]}


def solve(client, *questions):
    return client.post("/api/ai/answers/suggest", json={"questions": list(questions)})


def model_response(repairs):
    return httpx.Response(200, json={"choices": [{
        "message": {"content": json.dumps({"repairs": repairs}, ensure_ascii=False)},
        "finish_reason": "stop",
    }]})


def test_solves_from_question_and_passage_without_rewriting_choices(suggestion_api):
    numeric = question("numeric")
    context = {**question("context", "表中显示的人数是多少？"), "passage": "选手共 5 人。"}
    missing_figure = question("missing-figure", "根据下图，哪一个值最大？")
    ambiguous = question("ambiguous", "哪一个选项是作者所说的数字？")
    edited = question("edited")

    def upstream(request):
        assert request.url.path == "/v1/chat/completions"
        assert request.headers["authorization"] == f"Bearer {SECRET}"
        body = json.loads(request.content)
        assert body["model"] == "fixture-model"
        system, user = body["messages"]
        assert "直接依据题干" in system["content"]
        assert "缺少必要图表" in system["content"]
        assert json.loads(user["content"][0]["text"]) == [numeric, context, ambiguous, edited]
        return model_response([
            {"id": "numeric", "answer": "Ｂ", "note": "5 大于 3。"},
            {"id": "context", "answer": "5", "note": "原文给出的总人数为 5。"},
            {"id": "missing-figure", "answer": "B"},
            {"id": "unsolicited", "answer": "A"},
            {"id": "edited", "answer": "B", "options": [{"label": "B", "text": "另一个数字"}]},
        ])

    with suggestion_api(upstream) as client:
        response = solve(client, numeric, context, missing_figure, ambiguous, edited)
    assert response.status_code == 200
    assert response.json() == {"suggestions": {
        "numeric": {"suggestedAnswer": "B", "answerRepairNote": "5 大于 3。"},
        "context": {"suggestedAnswer": "B", "answerRepairNote": "原文给出的总人数为 5。"},
    }}


def unexpected_upstream(_request):
    pytest.fail("Request must be handled before accessing the model")


def test_suggests_typed_answers_with_explanations_in_a_single_batch(suggestion_api):
    choice = {**question("choice"), "type": "choice"}
    judgment = {"id": "judgment", "stem": "LRU 会优先淘汰最近最少使用的页面。", "type": "true_false"}
    blank = {"id": "blank", "stem": "操作系统的两种工作状态是_____与_____。", "type": "blank"}
    short = {"id": "short", "stem": "说明分页为什么能消除外部碎片。", "type": "short"}
    calculation = {"id": "calculation", "stem": "页大小为 1024 B，地址 3076 的页号与偏移是多少？", "type": "calculation"}
    types = [choice, judgment, blank, short, calculation]
    note = "组成运行状态的关键条件、机器指令权限以及系统调用的转换作用。" * 11

    def upstream(request):
        system, user = json.loads(request.content)["messages"]
        assert "填空按题面空位顺序" in system["content"]
        assert json.loads(user["content"][0]["text"]) == [{"options": [], **item} for item in types]
        return model_response([
            {"id": "choice", "answer": "Ｂ", "note": "A（错误）：3 比 5 小。\nB（正确）：5 大于 3。"},
            {"id": "judgment", "answer": "正确。", "note": "LRU 依据页面最近的访问时间选择淘汰对象。"},
            {"id": "blank", "answer": "用户态；内核态", "note": note},
            {"id": "short", "answer": "任意空闲页框都可分配给进程。", "note": "等长页可分别映射，无需连续地址。"},
            {"id": "calculation", "answer": "页号 3，偏移 4 B", "note": "3076 = 3 × 1024 + 4。"},
        ])

    with suggestion_api(upstream) as client:
        response = solve(client, *types)
    assert response.status_code == 200
    assert response.json()["suggestions"] == {
        "choice": {"suggestedAnswer": "B", "answerRepairNote": "A（错误）：3 比 5 小。\nB（正确）：5 大于 3。"},
        "judgment": {"suggestedAnswer": "√", "answerRepairNote": "LRU 依据页面最近的访问时间选择淘汰对象。"},
        "blank": {"suggestedAnswer": "用户态；内核态", "answerRepairNote": note},
        "short": {"suggestedAnswer": "任意空闲页框都可分配给进程。", "answerRepairNote": "等长页可分别映射，无需连续地址。"},
        "calculation": {"suggestedAnswer": "页号 3，偏移 4 B", "answerRepairNote": "3076 = 3 × 1024 + 4。"},
    }


def test_typed_suggestions_reject_guesses_invalid_keys_and_missing_explanations(suggestion_api):
    questions = [
        {**question("bad-choice"), "type": "choice"},
        {**question("duplicate-keys"), "type": "choice"},
        {**question("brief"), "type": "choice"},
        {"id": "bad-judgment", "type": "true_false", "stem": "这是判断题。"},
        {"id": "wrong-shape", "type": "short", "stem": "说明。"},
        {"id": "no-rationale", "type": "blank", "stem": "缺字_____。"},
        {"id": "phrase", "type": "blank", "stem": "状态为_____和_____。"},
        {"id": "missing-slot", "type": "blank", "stem": "先（ ）再＿＿。"},
        {"id": "no-grounds", "type": "short", "stem": "解释。"},
        {"id": "diagram", "type": "calculation", "stem": "求结果。", "hasQuestionFigure": True},
    ]

    def upstream(request):
        _, user = json.loads(request.content)["messages"]
        assert [item["id"] for item in json.loads(user["content"][0]["text"])] == [
            item["id"] for item in questions if item["id"] != "diagram"
        ]
        return model_response([
            {"id": "bad-choice", "answer": "C", "note": "理由。"},
            {"id": "brief", "answer": "B", "note": "因为 5 更大。"},
            {"id": "duplicate-keys", "answer": "AA", "note": "理由。"},
            {"id": "bad-judgment", "answer": "B", "note": "理由。"},
            {"id": "wrong-shape", "answer": "文本", "note": "理由。", "options": []},
            {"id": "no-rationale", "answer": "操作系统"},
            {"id": "phrase", "answer": "user mode", "note": "两种工作状态。"},
            {"id": "missing-slot", "answer": "读；；写", "note": "先后顺序。"},
            {"id": "no-grounds", "answer": "无法确定。", "note": "题目条件不足。"},
            {"id": "diagram", "answer": "4", "note": "题图给出的值。"},
        ])

    with suggestion_api(upstream) as client:
        response = solve(client, *questions)
    assert response.status_code == 200
    assert response.json() == {"suggestions": {}}


def test_abstains_without_model_access_if_every_question_needs_a_figure(suggestion_api):
    with suggestion_api(unexpected_upstream, apiKey="") as client:
        response = solve(client, question("reference", "如图所示，哪一个结果正确？"),
                         question("docx-marker", "选择对应数值。〔DOCX 题图 F1〕"))
    assert response.status_code == 200
    assert response.json() == {"suggestions": {}}


@pytest.mark.parametrize("questions", [
    [],
    [question(f"q{i}") for i in range(13)],
    [question("repeat"), question("repeat")],
    [question(" ", "非空题干")],
    [question("empty-stem", "   ")],
    [{**question("single-option"), "options": [{"label": "A", "text": "3"}]}],
    [{**question("repeat-label"), "options": [{"label": "A", "text": "3"}, {"label": "Ａ", "text": "5"}]}],
    [{**question("blank-option"), "options": [{"label": "A", "text": "3"}, {"label": "B", "text": "  "}]}],
    [{"id": "missing-choice-options", "type": "choice", "stem": "请从选项中选择。"}],
    [{"id": "unknown-type", "type": "unexpected", "stem": "请回答。"}],
])
def test_rejects_incomplete_options_and_invalid_batches_before_model_access(suggestion_api, questions):
    with suggestion_api(unexpected_upstream) as client:
        response = solve(client, *questions)
    assert response.status_code == 422


def test_uses_the_saved_local_generator_without_an_api_key(suggestion_api):
    def upstream(request):
        assert request.url == httpx.URL("http://127.0.0.1:11435/api/chat")
        body = json.loads(request.content)
        assert body["model"] == "fixture-ollama"
        assert body["stream"] is False
        assert "authorization" not in request.headers
        return httpx.Response(200, json={"done_reason": "stop", "message": {
            "content": '{"repairs":[{"id":"local","answer":"B"}]}',
        }})

    with suggestion_api(upstream, apiKey="", generator="ollama",
                        ollamaUrl="http://127.0.0.1:11435", ollamaModel="fixture-ollama") as client:
        response = solve(client, question("local"))
    assert response.status_code == 200
    assert response.json() == {"suggestions": {"local": {"suggestedAnswer": "B"}}}


def test_does_not_return_upstream_error_content(suggestion_api):
    def upstream(_request):
        return httpx.Response(401, json={"error": {"message": f"Invalid token: {SECRET}"}})

    with suggestion_api(upstream) as client:
        response = solve(client, question("server-error"))
    assert response.status_code == 502
    assert SECRET not in response.text
    assert "Invalid token" not in response.text


def test_reports_model_timeout_without_returning_model_address(suggestion_api):
    def upstream(request):
        raise httpx.ReadTimeout("Private model transport error", request=request)

    with suggestion_api(upstream) as client:
        response = solve(client, question("timeout"))
    assert response.status_code == 504
    assert response.json() == {"detail": "AI 答案建议超时，请稍后重试"}



def test_explains_the_existing_key_without_returning_a_replacement(suggestion_api):
    existing = {"stem": "下列哪项表示多项作业同时驻留在主存？", "answer": "B",
                "options": [{"label": "A", "text": "实时处理"}, {"label": "B", "text": "多道程序设计"}],
                "passage": "多道程序通过共享处理器和外围设备提升资源利用率。"}
    rationale = "A（错误）：实时处理强调时限。\nB（正确）：多道程序设计让多项作业同时驻留在主存，通过调度共享系统资源。"

    def upstream(request):
        assert request.url.path == "/v1/chat/completions"
        system, user = json.loads(request.content)["messages"]
        assert "不得改写题目、选项或标准答案" in system["content"]
        assert json.loads(user["content"][0]["text"]) == existing
        return httpx.Response(200, json={"choices": [{
            "message": {"content": json.dumps({"explanation": f"  {rationale}  ", "answer": "A"})},
            "finish_reason": "stop",
        }]})

    with suggestion_api(upstream) as client:
        response = client.post("/api/ai/answers/explain", json=existing)
    assert response.status_code == 200
    assert response.json() == {"explanation": rationale}


@pytest.mark.parametrize("question", [
    {"stem": "选择连接符。", "answer": "×", "hasQuestionFigure": True},
    {"stem": "根据下图判断节点关系。", "answer": "不相邻"},
    {"stem": "根据图像求物体从起点到终点的平均速度。", "answer": "5 米/秒"},
    {"stem": "结合图像判断运动方向。", "answer": "向东"},
    {"stem": "Based on the graph, calculate the mean speed.", "answer": "3 m/s"},
    {"stem": "~~~\nprint('ok')", "answer": "A", "passage": "观察图像，求最大值。"},
    {"stem": "阅读原文再判断。", "answer": "成立", "passage": "资料：〔DOCX 题图 F1〕"},
])
def test_explanation_abstains_when_required_images_are_unavailable(suggestion_api, question):
    with suggestion_api(unexpected_upstream, apiKey="") as client:
        response = client.post("/api/ai/answers/explain", json=question)
    assert response.status_code == 200
    assert response.json() == {"explanation": ""}


def test_explanation_supports_open_answers_and_can_abstain(suggestion_api):
    existing = {"stem": "What was the author's motivation?", "options": [], "answer": "To help her sister."}

    def upstream(request):
        _, user = json.loads(request.content)["messages"]
        assert json.loads(user["content"][0]["text"]) == existing
        return httpx.Response(200, json={"choices": [{
            "message": {"content": '{"explanation":""}'}, "finish_reason": "stop",
        }]})

    with suggestion_api(upstream) as client:
        response = client.post("/api/ai/answers/explain", json=existing)
    assert response.status_code == 200
    assert response.json() == {"explanation": ""}


def test_explanation_rejects_invalid_choice_key_without_accessing_the_model(suggestion_api):
    existing = {"stem": "选择选项。", "answer": "C",
                "options": [{"label": "A", "text": "3"}, {"label": "B", "text": "5"}]}
    with suggestion_api(unexpected_upstream) as client:
        response = client.post("/api/ai/answers/explain", json=existing)
    assert response.status_code == 422


def test_batch_explanation_keeps_exact_keys_and_skips_invalid_rows(suggestion_api):
    choice = {**question("choice"), "type": "choice", "answer": "B"}
    short = {"id": "short", "type": "short", "stem": "为什么分页可消除外部碎片？", "answer": "页框等长。"}
    judgment = {"id": "judgment", "type": "true_false", "stem": "LRU 会淘汰最近最少访问的页面。", "answer": "√"}
    choice_note = "A（错误）：3 比 5 小。\nB（正确）：5 大于 3。"
    short_note = "页面与页框固定等长，进程无需取得一段连续的物理空间。"
    requests = []

    def upstream(request):
        system, user = json.loads(request.content)["messages"]
        assert "不得改写题目、选项或标准答案" in system["content"]
        requests.extend(json.loads(user["content"][0]["text"]))
        return httpx.Response(200, json={"choices": [{
            "message": {"content": json.dumps({"explanations": [
                {"id": "choice", "explanation": choice_note, "answer": "A"},
                {"id": "short", "explanation": short_note},
                {"id": "judgment", "explanation": ""},
                {"id": "invalid-key", "explanation": "不得接收未提交模型的题目。"},
            ]}, ensure_ascii=False)}, "finish_reason": "stop",
        }]})

    with suggestion_api(upstream) as client:
        response = client.post("/api/ai/answers/explain/batch", json={"questions": [
            choice,
            {**question("invalid-key"), "type": "choice", "answer": "C"},
            {**short, "id": "figure", "hasQuestionFigure": True},
            {**short, "id": "reference", "stem": "如下图所示，求值。"},
            {**short, "id": "invalid-type", "type": "not-supported"},
            {**short, "id": "duplicate"},
            {"id": "duplicate", "answer": "这条重复且缺题干。"},
            {**judgment, "id": "invalid-judgment", "answer": "A"},
            5,
            short,
            judgment,
        ]})
    assert response.status_code == 200
    assert requests == [choice, {"options": [], **short}, {"options": [], **judgment}]
    assert response.json() == {"explanations": {"choice": choice_note, "short": short_note}}


def test_batch_explanation_with_no_usable_rows_avoids_model_access(suggestion_api):
    with suggestion_api(unexpected_upstream, apiKey="") as client:
        response = client.post("/api/ai/answers/explain/batch", json={"questions": [
            {"id": "empty", "stem": "补齐题目。", "answer": "   "},
            {"id": "figure", "stem": "根据下图说明。", "answer": "结果相同。"},
        ]})
    assert response.status_code == 200
    assert response.json() == {"explanations": {}}


def test_batch_explanation_drops_gaps_and_accepts_intact_options_without_reordering(suggestion_api):
    def row(labels):
        return {"id": labels, "type": "choice", "stem": "选出最小项。", "answer": min(labels),
                "options": [{"label": label, "text": str(ord(label))} for label in labels]}

    def upstream(request):
        parts = json.loads(request.content)["messages"][1]["content"]
        assert json.loads(parts[0]["text"]) == [row("BA"), row("ABC")]
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"explanations":[]}'}}]})

    with suggestion_api(upstream) as client:
        response = client.post("/api/ai/answers/explain/batch", json={
            "questions": [row(labels) for labels in ("AC", "BA", "ABD", "BC", "ABC")],
        })
        assert response.status_code == 200
        assert solve(client, row("AC")).status_code == 422


@pytest.mark.parametrize("text", [
    "根据图像处理算法说明平滑的作用。", "结合图像中值滤波原理回答。", "根据图像分析算法分类。",
    "Explain the algorithm based on the graph theory definition.",
    "解释 `根据图像求和` 的含义。", "说明程序的输出。\n~~~\nprint('see diagram below')\n~~~",
])
def test_technical_terms_and_code_literals_need_no_diagram(text):
    assert not ai_import.references_unavailable_figure(text, [], "", "")


@pytest.mark.parametrize(("text", "accept"), [
    ("地球绕太阳运行，现有答案√不成立。", False),
    ("计算结果为 9π，现有答案 6π 不成立。", False),
    ("题目所给答案“B”有误，应该选 C。", False),
    ("标答不正确。", False),
    ("The provided answer (B) is incorrect.", False),
    ("The answer key is wrong.", False),
    ("The supplied answer is not supported by the passage.", False),
    ("标准答案是 B，A 选项错误。", True),
    ("该说法错误，因此标准答案为错误。", True),
    ("甲的做法有误，并非标准答案有误。", True),
    ("如果原答案错误，就需要重新核对。", True),
    ("Option B is incorrect, so the provided answer A is correct.", True),
    ("The given answer is false because the premise is false.", True),
    ("This does not mean the given answer is incorrect.", True),
    ("输出 `标准答案错误`。", True),
])
def test_single_and_batch_explanations_agree_on_explicit_key_conflicts(text, accept):
    row = {"id": "item", "explanation": text}
    assert ai_import.normalize_answer_explanation(json.dumps(row)) == (text if accept else "")
    batch = json.dumps({"explanations": [row, {"id": "ok", "explanation": "17+28=45"}]})
    expected = {"ok": "17+28=45", **({"item": text} if accept else {})}
    assert ai_import.normalize_import_explanations(batch, {"item": {}, "ok": {}}) == expected


@pytest.mark.parametrize("count", [0, 21])
def test_batch_explanation_rejects_out_of_range_batch_sizes(suggestion_api, count):
    with suggestion_api(unexpected_upstream) as client:
        response = client.post("/api/ai/answers/explain/batch", json={"questions": [
            {**question(str(index)), "answer": "B"} for index in range(count)
        ]})
    assert response.status_code == 422


def test_import_preserves_an_explicit_ai_explanation_source_only_for_present_explanations():
    row = {"type": "short", "stem": "说明作用。", "options": [], "answer": "减少处理时间。",
           "answerSource": "source", "explanation": "省去重复读取步骤。"}
    original = normalize_question_row(row, 0, False, False)
    generated = normalize_question_row({**row, "explanationSource": "ai"}, 0, False, False)
    empty = normalize_question_row({**row, "explanationSource": "ai", "explanation": " "}, 0, False, False)
    assert "explanationSource" not in original
    assert generated["explanationSource"] == "ai"
    assert generated["answerSource"] == "source"
    assert "explanationSource" not in empty


def test_ordinal_choice_preserves_order_in_source_and_explanation_requests(suggestion_api):
    row = {**question("ordered", "大的是①____，小的是②____。"), "type": "choice", "answer": "①b  ②Ａ"}
    repeated = {**row, "id": "repeated", "answer": "①：B；②B。"}
    source = normalize_question_row({**row, "answerSource": "source"}, 0, False, False)
    assert source["answer"] == row["answer"] and source["answerSource"] == "source"
    assert not source.get("answerNeedsReview")
    requests = []

    def upstream(request):
        system, user = json.loads(request.content)["messages"]
        assert "逐空" in system["content"]
        requests.extend(json.loads(user["content"][0]["text"]))
        return httpx.Response(200, json={"choices": [{
            "message": {"content": json.dumps({"explanations": [
                {"id": "ordered", "explanation": "①取较大值，②取较小值。"},
                {"id": "wrong", "explanation": "不应被收录。"},
            ]}, ensure_ascii=False)}, "finish_reason": "stop",
        }]})

    with suggestion_api(upstream) as client:
        response = client.post("/api/ai/answers/explain/batch", json={"questions": [
            row, repeated, {**row, "id": "wrong", "answer": "②B①A"},
            {**row, "id": "skipped", "answer": "①B③A"},
            {**row, "id": "bad-stem", "stem": "②____，①____。"},
            {**row, "id": "unmarked", "stem": "选出正确答案。"},
            {**row, "id": "extra", "answer": "①AB ②B"},
            {**row, "id": "out-of-range", "answer": "①A ②C"},
            {**row, "id": "language", "type": "reading"},
            {**row, "id": "flat", "answer": "AB"},
            {**row, "id": "short", "answer": "①A"},
            {**row, "id": "compact", "stem": "大的是①，小的是②。", "answer": "BA"},
            {**row, "id": "labels", "options": [{"label": "A", "text": "1"}, {"label": "C", "text": "3"}],
             "answer": "①C ②A"},
        ]})
    assert response.status_code == 200
    assert requests == [row, repeated]
    assert response.json() == {"explanations": {"ordered": "①取较大值，②取较小值。"}}


def test_ordinal_choice_rejects_flattened_keys_but_accepts_statement_lists():
    row = {**question("q", "较大①____，较小②____。"), "type": "choice", "answerSource": "source"}
    for invalid in ["①B②C", "①A①B", "AB", "②A①B", "①B ②"]:
        invalid_row = normalize_question_row({**row, "answer": invalid}, 0, False, False)
        assert invalid_row["answer"] == "" and invalid_row["answerNeedsReview"]
    normal = normalize_question_row({**row, "stem": "以下说法正确的有①甲、②乙。", "answer": "BA"}, 0, False, False)
    assert normal["answer"] == "BA" and normal["answerSource"] == "source"


def test_choice_reasons_normalize_heads_but_preserve_math_and_original_option_order():
    payload = {"stem": "选偶数。", "options": [{"label": "B", "text": "4"}, {"label": "A", "text": "3"}],
               "answer": "4"}
    body = {"explanation": r"Ａ项错误：$3=2+1$，除以 2 有余数；B(正确): $4=2\times2$ 是偶数。"}
    assert ai_import.normalize_answer_explanation(json.dumps(body), payload) == (
        "B（正确）：$4=2\\times2$ 是偶数。\nA（错误）：$3=2+1$，除以 2 有余数"
    )
    for token in ["答案是 B。", "所以选 B。", "符合题干条件。", "关键条件" * 800]:
        text = "A（错误）：3 除以 2 有余数。\nB（正确）：" + token
        assert ai_import.normalize_answer_explanation(json.dumps({"explanation": text}), payload) == ""


def test_missing_table_abstains_but_a_supplied_table_allows_text_explanations():
    table = "| 任务 | 耗时 |\n| --- | --- |\n| A | 4s |"
    needs = ai_import.references_unavailable_figure
    assert needs("依据下表求总耗时。", [], "4s", "")
    assert needs("根据表 1 计算。", [], table, "")
    assert needs("Refer to the table below.", [], "4s", "| 任务 | 耗时 |\n| --- | --- |")
    assert needs("见下表。", [], "4s", "~~~\n" + table + "\n~~~")
    assert not needs("依据下表求总耗时。", [], "4s", table)
    assert not needs("钢板下表面的摩擦系数是多少？", [], "0.5", "")
    assert needs("根据下图及下表计算。", [], "4s", table)
