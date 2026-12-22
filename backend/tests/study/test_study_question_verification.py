"""Tests for multi-layer generative quiz verification (Issue #198)."""
from __future__ import annotations

import asyncio
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.study import question_verifier as qv
from modules.study import router
from modules.study.evidence import Evidence
from modules.transcript import Transcript
from modules.transcript.asr import Segment
from modules.video_source import ResolvedVideo


class SequencedModel:
    def __init__(self, replies):
        self.replies = iter(replies)
        self.prompts = []

    async def stream(self, prompt, _usage, *, max_tokens, **kwargs):
        self.prompts.append(prompt)
        reply = next(self.replies)
        yield json.dumps(reply, ensure_ascii=False) if not isinstance(reply, str) else reply

    async def aclose(self):
        return None


def _stream_events(response):
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    return [
        (packet.splitlines()[0].removeprefix("event: "), json.loads(packet.splitlines()[1].removeprefix("data: ")))
        for packet in response.text.strip().split("\n\n")
        if packet.startswith("event: ")
    ]


# ---------------------------------------------------------------------------
# Layer 1: Deterministic heuristics
# ---------------------------------------------------------------------------

def test_heuristics_catch_missing_context_missing_figure_and_mvt_hypotheses():
    q_ctx = {
        "type": "short",
        "stem": "请根据老师刚才讲的第二个案例，写出最终结论。",
        "answer": "结论如下",
        "options": [],
    }
    hard, _ = qv.analyze_question_heuristics(q_ctx)
    assert any("不自足" in msg for msg in hard)

    q_fig = {
        "type": "choice",
        "stem": "如图所示，函数在区间内共有几个极值点？",
        "options": [{"label": "A", "text": "1 个"}, {"label": "B", "text": "2 个"}],
        "answer": "A",
    }
    hard_fig, _ = qv.analyze_question_heuristics(q_fig)
    assert any("题图" in msg for msg in hard_fig)

    q_mvt = {
        "type": "proof",
        "stem": "已知 $f(a)=f(b)$，请用罗尔定理证明存在 $\\xi \\in (a, b)$ 使 $f'(\\xi)=0$。",
        "answer": "直接应用罗尔定理即可。",
        "options": [],
    }
    hard_mvt, _ = qv.analyze_question_heuristics(q_mvt)
    assert any("中值定理" in msg and "连续/可导" in msg for msg in hard_mvt)

    q_mvt_ok = {
        "type": "proof",
        "stem": "设 $f(x)$ 在 $[a, b]$ 上连续，在 $(a, b)$ 内可导且 $f(a)=f(b)$，用罗尔定理证明存在 $\\xi \\in (a, b)$ 使 $f'(\\xi)=0$。",
        "answer": "满足罗尔定理全部条件。",
        "options": [],
    }
    assert qv.analyze_question_heuristics(q_mvt_ok) == ([], [])


def test_heuristics_catch_distractor_length_leak_duplicate_and_cardinality():
    q_leak = {
        "type": "choice",
        "stem": "关于梯度下降的说法，以下哪一项正确？",
        "options": [
            {"label": "A", "text": "使用动态学习率并结合梯度裁剪能够有效缓解梯度爆炸问题同时保持收敛稳定性"},
            {"label": "B", "text": "总是发散"},
            {"label": "C", "text": "无需导数"},
        ],
        "answer": "A",
    }
    hard, _ = qv.analyze_question_heuristics(q_leak)
    assert any("泄题" in msg for msg in hard)

    q_dup = {
        "type": "choice",
        "stem": "哪项是线性数据结构？",
        "options": [
            {"label": "A", "text": "链表"},
            {"label": "B", "text": "链表。"},
            {"label": "C", "text": "二叉树"},
        ],
        "answer": "A",
    }
    hard_dup, _ = qv.analyze_question_heuristics(q_dup)
    assert any("高度重复" in msg for msg in hard_dup)

    q_card = {
        "type": "choice",
        "stem": "以下哪一项是 TCP 协议的特点？（单选）",
        "options": [
            {"label": "A", "text": "面向连接"},
            {"label": "B", "text": "可靠传输"},
            {"label": "C", "text": "无连接"},
        ],
        "answer": "AB",
    }
    hard_card, _ = qv.analyze_question_heuristics(q_card)
    assert any("单项选择" in msg for msg in hard_card)


# ---------------------------------------------------------------------------
# Layer 2A: SymPy math verification
# ---------------------------------------------------------------------------

@pytest.mark.skipif(not qv.HAS_SYMPY, reason="SymPy not installed")
def test_sympy_catches_wrong_derivative_integral_and_aux_function():
    # Wrong derivative
    bad_deriv = {
        "type": "calculation",
        "stem": "已知函数 $f(x) = x^3 + 2x$，求导数 $f'(x)$。",
        "answer": "$f'(x) = 3x^2 + 1$",
        "explanation": "逐项求导得 $f'(x) = 3x^2 + 1$。",
    }
    checked, ok, issues = qv.verify_math_question(bad_deriv)
    assert checked is True and ok is False
    assert any("导数验算不一致" in msg for msg in issues)

    # Correct derivative
    good_deriv = {
        "type": "calculation",
        "stem": "已知函数 $f(x) = x^3 + 2x$，求导数 $f'(x)$。",
        "answer": "$f'(x) = 3x^2 + 2$",
        "explanation": "逐项求导得 $f'(x) = 3x^2 + 2$。",
    }
    assert qv.verify_math_question(good_deriv) == (True, True, [])

    # Wrong auxiliary function derivative in a proof
    bad_proof = {
        "type": "proof",
        "stem": "设 $f(x)$ 在 $[0,1]$ 上连续、$(0,1)$ 内可导，构造辅助函数证明结论。",
        "answer": "构造辅助函数 $F(x) = e^x \\cdot x^2$。",
        "explanation": "求导得 $F'(x) = e^x \\cdot 2x$。",
    }
    checked_p, ok_p, issues_p = qv.verify_math_question(bad_proof)
    assert checked_p is True and ok_p is False
    assert any("F'(x)" in msg for msg in issues_p)

    # Definite integral: wrong vs right
    bad_int = {
        "type": "calculation",
        "stem": "计算定积分 $\\int_0^1 x^2\\,dx$。",
        "answer": "$\\dfrac{1}{2}$",
        "explanation": "",
    }
    checked_i, ok_i, issues_i = qv.verify_math_question(bad_int)
    assert checked_i is True and ok_i is False
    assert any("定积分验算不一致" in msg for msg in issues_i)

    good_int = {
        "type": "calculation",
        "stem": "计算定积分 $\\int_0^1 x^2\\,dx$。",
        "answer": "$\\dfrac{1}{3}$",
        "explanation": "",
    }
    assert qv.verify_math_question(good_int) == (True, True, [])

    # Indefinite integral: wrong vs right
    bad_indef = {
        "type": "calculation",
        "stem": "求不定积分 $\\int \\cos(2x)\\,dx$。",
        "answer": "$\\sin(2x) + C$",
        "explanation": "",
    }
    checked_u, ok_u, issues_u = qv.verify_math_question(bad_indef)
    assert checked_u is True and ok_u is False
    assert any("不定积分验算不一致" in msg for msg in issues_u)

    good_indef = {
        "type": "calculation",
        "stem": "求不定积分 $\\int \\cos(2x)\\,dx$。",
        "answer": "$\\dfrac{1}{2}\\sin(2x) + C$",
        "explanation": "",
    }
    assert qv.verify_math_question(good_indef) == (True, True, [])

    # Algebraic equivalence helper
    assert qv.expressions_equivalent("$\\dfrac{1}{2}x^2$", "$0.5 x^2$") is True
    assert qv.expressions_equivalent("$\\dfrac{\\pi}{5}$", "$\\frac{\\pi}{4}$") is False


# ---------------------------------------------------------------------------
# Layer 2B: Code sandbox verification
# ---------------------------------------------------------------------------

def test_code_question_verification_uses_runner_and_flags_wrong_output():
    question = {
        "type": "code",
        "stem": "读入两个整数并输出它们的和。",
        "answer": "a, b = map(int, input().split())\nprint(a + b)",
        "programming": {
            "language": "python",
            "tests": [
                {"input": "2 3\n", "expected": "5", "public": True},
                {"input": "10 -4\n", "expected": "6", "public": False},
            ],
        },
    }

    def ok_runner(lang, source, stdin):
        assert lang == "python"
        a, b = map(int, stdin.split())
        return {"verdict": "executed", "output": f"{a + b}\n", "stderr": "", "durationMs": 5}

    assert qv.verify_code_question(question, code_runner=ok_runner) == (True, True, [])

    def bad_runner(lang, source, stdin):
        return {"verdict": "executed", "output": "999\n", "stderr": "", "durationMs": 5}

    checked, ok, issues = qv.verify_code_question(question, code_runner=bad_runner)
    assert checked is True and ok is False
    assert any("用例 1" in msg and "输出不匹配" in msg for msg in issues)


# ---------------------------------------------------------------------------
# Layer 3, 4 & 5: Blind re-solve isolation, grounding, and 1-round auto-repair
# ---------------------------------------------------------------------------

def test_blind_solve_prompt_is_strictly_isolated_from_answer_and_source():
    question = {
        "id": "q1",
        "type": "choice",
        "stem": "快速排序的平均时间复杂度是多少？",
        "options": [
            {"label": "A", "text": "O(n log n)"},
            {"label": "B", "text": "O(n^2)"},
        ],
        "answer": "A",
        "explanation": "SECRET_EXPLANATION_TOKEN",
        "warnings": [],
        "confidence": 1,
    }
    evidence = Evidence("视频 01:00", "SECRET_TRANSCRIPT_TOKEN 快速排序平均复杂度 O(n log n)", "")
    model = SequencedModel([
        # Blind solve response
        {"solvedAnswer": "A", "selfSufficient": True, "missingConditions": [],
         "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "平均复杂度为 O(n log n)"},
        # Grounding response
        {"grounded": True, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []},
    ])

    verified, summary = asyncio.run(qv.verify_questions_batch(
        model, [question], refs={"E1": evidence}, evidence_ids=["E1"],
    ))
    assert summary == {"verified": 1, "autoFixed": 0, "needsReview": 0}
    assert verified[0]["verification"]["status"] == "verified"
    assert verified[0]["verification"]["blindMatch"] is True
    assert verified[0]["confidence"] >= 0.95

    # Blind-solve call (first prompt) MUST NOT contain answer, explanation, or transcript!
    blind_user_text = model.prompts[0][1]["content"][0]["text"]
    assert "SECRET_EXPLANATION_TOKEN" not in blind_user_text
    assert "SECRET_TRANSCRIPT_TOKEN" not in blind_user_text
    assert '"answer"' not in blind_user_text


def test_mixed_quiz_verification_uses_valid_inputs_without_a_key_or_prior_work():
    blocks = [
        {"kind": "table", "label": "进程", "columns": ["名称", "时长"], "rows": [["P1", "5"]]},
        {"kind": "files", "label": "补全", "files": [{"name": "run.py", "content": "# TODO", "editable": True}]},
    ]
    stem = "根据如下表完成程序。"
    sheet = {"title": "调度", "task": stem, "layout": "side", "blocks": blocks}
    question = {"type": "short", "stem": stem, "workbench": sheet, "answer": "HIDDEN_KEY",
                "explanation": "HIDDEN_REASON", "work": "PRIVATE_WORK"}
    model = SequencedModel([{}, {}])
    asyncio.run(qv.blind_solve_question(model, question, {}))
    asyncio.run(qv.check_grounding(model, question, Evidence("来源", "evidence", ""), {}))
    blind, grounded = [json.loads(prompt[1]["content"][0]["text"]) for prompt in model.prompts]
    assert blind == {"type": "short", "stem": stem, "materials": blocks}
    assert grounded["题目"]["materials"] == blocks
    assert not qv.analyze_question_heuristics(question)[0]
    for invalid in (None, {**sheet, "answer": "HIDDEN_KEY"}, {**sheet, "task": "另一道题"},
                    {**sheet, "blocks": [{**blocks[0], "rows": [[None, None]]}]}):
        bad = {**question, "workbench": invalid}
        assert any("上下文" in msg for msg in qv.analyze_question_heuristics(bad)[0])


def test_blind_conflict_triggers_auto_repair_and_grades_auto_fixed_or_needs_review():
    draft_q = {
        "id": "q1",
        "type": "choice",
        "stem": "下列哪种算法一定稳定？",
        "options": [{"label": "A", "text": "快速排序"}, {"label": "B", "text": "归并排序"}],
        "answer": "A",  # Wrong!
        "explanation": "快速排序稳定（错误）。",
        "warnings": [],
        "confidence": 1,
    }
    repaired_q = {
        **draft_q,
        "id": "q1_fixed",
        "answer": "B",
        "explanation": "归并排序在合并时保持相等元素相对顺序，因此稳定。",
    }
    evidence = Evidence("讲义", "归并排序是稳定的，快速排序不稳定。", "")

    # Pass 1: blind solve says B (conflict with A), grounding says mismatch
    # Pass 2 (after repair): blind solve says B (matches B), grounding says grounded
    model = SequencedModel([
        {"solvedAnswer": "B", "selfSufficient": True, "missingConditions": [],
         "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "归并排序才是稳定的"},
        {"grounded": False, "symbolOrNumberMismatch": "讲义明确写归并排序稳定、快排不稳定", "figureRelevant": True, "issues": []},
        {"solvedAnswer": "B", "selfSufficient": True, "missingConditions": [],
         "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "归并排序稳定"},
        {"grounded": True, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []},
    ])
    received_failures = []

    async def repair_fn(failed_items):
        received_failures.extend(failed_items)
        return {0: (repaired_q, "E1")}

    verified, summary = asyncio.run(qv.verify_questions_batch(
        model, [draft_q], refs={"E1": evidence}, evidence_ids=["E1"], repair_fn=repair_fn,
    ))
    assert len(received_failures) == 1
    assert any("独立盲解答案" in issue for issue in received_failures[0][2])
    assert summary == {"verified": 0, "autoFixed": 1, "needsReview": 0}
    assert verified[0]["answer"] == "B"
    assert verified[0]["verification"]["status"] == "auto_fixed"
    assert verified[0]["verification"]["repaired"] is True
    assert verified[0]["verification"]["initialIssues"]
    assert verified[0]["confidence"] == 0.88
    assert not verified[0].get("answerNeedsReview")

    # Persistent failure without successful repair -> needs_review
    bad_model = SequencedModel([
        {"solvedAnswer": "B", "selfSufficient": False, "missingConditions": ["未说明排序键是否允许重复"],
         "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "缺少条件"},
        {"grounded": True, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []},
    ])
    flagged, summary2 = asyncio.run(qv.verify_questions_batch(
        bad_model, [dict(draft_q)], refs={"E1": evidence}, evidence_ids=["E1"], repair_fn=None,
    ))
    assert summary2 == {"verified": 0, "autoFixed": 0, "needsReview": 1}
    assert flagged[0]["verification"]["status"] == "needs_review"
    assert flagged[0]["confidence"] == 0.55
    assert flagged[0]["answerNeedsReview"] is True
    assert any("条件不自足" in w for w in flagged[0]["warnings"])


# ---------------------------------------------------------------------------
# End-to-end API streaming test with verify=True
# ---------------------------------------------------------------------------

def test_stream_endpoint_runs_verification_and_auto_repairs_when_verify_enabled(tmp_path, monkeypatch):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)
    video = ResolvedVideo("bilibili", "test-v", "https://www.bilibili.com/video/test", "微积分中值定理", 120, [])
    job = FrameJob("session-v", video, None, tmp_path / "session-v", count=1)
    job.transcript = Transcript("done", segments=[
        Segment(0, 30, "求导示例：f(x)=x^3，导数为 f'(x)=3x^2。"),
    ])

    bad_draft = {
        "knowledge": [{"id": "k1", "title": "幂函数求导", "summary": "x^3 的导数是 3x^2", "keyPoints": ["(x^n)'=nx^{n-1}"]}],
        "questions": [{
            "slot": 1,
            "type": "calculation",
            "stem": "已知 $f(x) = x^3$，求导数 $f'(x)$。",
            "answer": "$f'(x) = 2x^2$",  # Deliberate math error!
            "explanation": "求导得 $f'(x) = 2x^2$。",
            "evidenceId": "E1",
            "knowledgeIds": ["k1"],
        }],
    }
    fixed_draft = {
        "knowledge": [{"id": "k1", "title": "幂函数求导", "summary": "x^3 的导数是 3x^2", "keyPoints": ["(x^n)'=nx^{n-1}"]}],
        "questions": [{
            "slot": 1,
            "type": "calculation",
            "stem": "已知 $f(x) = x^3$，求函数导数 $f'(x)$。",
            "answer": "$f'(x) = 3x^2$",
            "explanation": "由幂函数求导法则得 $f'(x) = 3x^2$。",
            "evidenceId": "E1",
            "knowledgeIds": ["k1"],
        }],
    }
    model = SequencedModel([
        # 1. Planner
        {"tool": "write_questions", "focus": "幂函数求导"},
        # 2. Initial draft (wrong derivative)
        bad_draft,
        # 3. Initial blind solve -> 3x^2 (conflicts with 2x^2)
        {"solvedAnswer": "$3x^2$", "selfSufficient": True, "missingConditions": [],
         "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "幂函数求导为 3x^2"},
        # 4. Initial grounding -> symbol mismatch
        {"grounded": False, "symbolOrNumberMismatch": "原声为 3x^2 而非 2x^2", "figureRelevant": True, "issues": []},
        # 5. Repair draft -> fixed 3x^2
        fixed_draft,
        # 6. Re-verify blind solve -> 3x^2 (matches!)
        {"solvedAnswer": "$3x^2$", "selfSufficient": True, "missingConditions": [],
         "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "正确"},
        # 7. Re-verify grounding -> ok!
        {"grounded": True, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []},
    ])

    api = FastAPI()
    api.include_router(router.create_router(
        get_job=lambda sid: job, conversation_id=lambda _: job.id, children=lambda _: (),
        messages=lambda _: [], get_client=lambda: model, vision_enabled=lambda: False,
    ))
    client = TestClient(api)

    response = client.post("/api/study/questions/stream", json={
        "session_id": "session-v",
        "question_count": 1,
        "verify": True,
    })
    events = _stream_events(response)
    done_tools = [data["tool"] for event, data in events if event == "step" and data["status"] == "done"]
    assert "verify_questions" in done_tools
    verify_step = next(data for event, data in events if event == "step" and data["tool"] == "verify_questions" and data["status"] == "done")
    assert "自动修正" in verify_step["text"]

    kind, bank = events[-1]
    assert kind == "result"
    assert bank["verificationSummary"] == {"verified": 0, "autoFixed": 1, "needsReview": 0}
    q = bank["questions"][0]
    assert q["answer"] == "$f'(x) = 3x^2$"
    assert q["verification"]["status"] == "auto_fixed"
    assert q["verification"]["mathChecked"] is True
    assert q["verification"]["mathOk"] is True
    assert q["verification"]["repaired"] is True
    assert any("SymPy" in msg for msg in q["verification"]["initialIssues"])


def test_60_question_cross_disciplinary_eval_benchmark():
    from scripts.evaluation.eval_study_verification import run_eval

    report = asyncio.run(run_eval())
    assert report["total"] == 60
    assert report["recall"] >= 0.95
    assert report["specificity"] >= 0.95
    assert report["precision"] >= 0.95
    assert report["failures"] == []


def test_review_edge_cases_math_grouping_real_probes_grounding_and_incomplete_llm():
    # 1. Mathematical grouping preserved in option duplicate check
    q_math_opts = {
        "type": "choice",
        "stem": "当 $x=1$ 时，下列哪个表达式等于 $\\frac{1}{2}$？",
        "options": [{"label": "A", "text": "$1/(x+1)$"}, {"label": "B", "text": "$1/x+1$"}],
        "answer": "A",
    }
    assert qv.analyze_question_heuristics(q_math_opts) == ([], [])

    # 2. Negative + positive probes reject abs(x) == x on real x
    if qv.HAS_SYMPY:
        assert qv.expressions_equivalent("abs(x)", "x") is False

    # 3. Grounding explicitly rejected with empty reason still forces needs_review
    q = {"id": "q1", "type": "short", "stem": "简述快排思想。", "answer": "分治分区。", "options": [], "warnings": [], "confidence": 1}
    ev = Evidence("讲义", "快速排序采用分治策略。", "")
    model_bad_ground = SequencedModel([
        {"solvedAnswer": "分治", "selfSufficient": True, "missingConditions": [], "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "ok"},
        {"grounded": False, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []},
    ])
    res_g, summary_g = asyncio.run(qv.verify_questions_batch(model_bad_ground, [dict(q)], refs={"E1": ev}, evidence_ids=["E1"]))
    assert summary_g == {"verified": 0, "autoFixed": 0, "needsReview": 1}
    assert res_g[0]["verification"]["status"] == "needs_review"
    assert res_g[0]["verification"]["groundingOk"] is False

    # 4. Unparseable/unavailable blind-solve LLM never falsely marks verified
    model_broken = SequencedModel(["not-valid-json", "not-valid-json"])
    res_inc, summary_inc = asyncio.run(qv.verify_questions_batch(model_broken, [dict(q)], refs={"E1": ev}, evidence_ids=["E1"]))
    assert summary_inc == {"verified": 0, "autoFixed": 0, "needsReview": 1}
    assert res_inc[0]["verification"]["status"] == "needs_review"
    assert any("未完成" in w for w in res_inc[0]["warnings"])


def test_partial_batch_with_verify_does_not_raise_key_error(tmp_path, monkeypatch):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)
    video = ResolvedVideo("bilibili", "test-p", "https://www.bilibili.com/video/test", "线性方程", 60, [])
    job = FrameJob("session-p", video, None, tmp_path / "session-p", count=1)
    job.transcript = Transcript("done", segments=[Segment(0, 20, "先消元再回代。")])

    one_q = {
        "knowledge": [{"id": "k1", "title": "消元", "summary": "消去未知数后回代"}],
        "questions": [{
            "slot": 1, "type": "choice", "stem": "解方程组第一步通常是？",
            "options": [{"label": "A", "text": "消元"}, {"label": "B", "text": "直接猜测"}],
            "answer": "A", "explanation": "先消元再回代。", "evidenceId": "E1", "knowledgeIds": ["k1"],
        }],
    }
    model = SequencedModel([
        {"tool": "write_questions", "focus": "消元"},
        one_q,
        {"solvedAnswer": "A", "selfSufficient": True, "missingConditions": [], "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "先消元"},
        {"grounded": True, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []},
    ])
    api = FastAPI()
    api.include_router(router.create_router(
        get_job=lambda sid: job, conversation_id=lambda _: job.id, children=lambda _: (),
        messages=lambda _: [], get_client=lambda: model, vision_enabled=lambda: False,
    ))
    client = TestClient(api)
    # Request 2 questions, model returns only 1 -> must NOT KeyError in verification!
    events = _stream_events(client.post("/api/study/questions/stream", json={
        "session_id": "session-p", "question_count": 2, "verify": True,
    }))
    kind, bank = events[-1]
    assert kind == "result"
    assert len(bank["questions"]) == 1
    assert bank["verificationSummary"] == {"verified": 1, "autoFixed": 0, "needsReview": 0}


def test_p1_ast_guard_multi_function_compound_integral_and_multi_blank():
    if qv.HAS_SYMPY:
        # P1 security: attribute access / dunder payloads are rejected before eval
        assert qv.parse_math_expr("Integer.__new__.__globals__.clear()") is None
        assert qv.parse_math_expr("x.__class__.__mro__") is None
        assert qv.parse_math_expr("x^2 + 3x + 1") is not None

        # Compound integral expression is skipped rather than falsely compared to isolated integral
        q_compound = {
            "type": "calculation",
            "stem": "计算 $2\\int_0^1 x\\,dx$。",
            "answer": "$1$",
            "explanation": "",
        }
        assert qv.verify_math_question(q_compound) == (False, None, [])

        # Multi-function stem differentiates the explicitly requested function g'(x), not f(x)
        q_multi_fn = {
            "type": "calculation",
            "stem": "已知 $f(x)=x^2$，$g(x)=x^3$，求 $g'(x)$。",
            "answer": "$g'(x)=3x^2$",
            "explanation": "",
        }
        assert qv.verify_math_question(q_multi_fn) == (True, True, [])

    # Multi-blank preserves per-blank alias groups
    q_blanks = {
        "type": "blank",
        "stem": "主色是 ______，辅色是 ______。",
        "answer": "red; blue",
        "blankAnswers": [["red", "crimson"], ["blue", "azure"]],
    }
    assert qv.answers_agree(q_blanks, "crimson; azure") is True
    assert qv.answers_agree(q_blanks, "crimson; crimson") is False


def test_cross_entry_baseline_verification_marks_basic_checked_and_catches_defects(tmp_path, monkeypatch):
    """A0-1: All entries share deterministic baseline checks; unchecked items are never stamped verified."""
    from modules.study import question_sources as qs

    monkeypatch.setattr(router.visitors, "enabled", lambda: False)
    video = ResolvedVideo("bilibili", "test-base", "https://www.bilibili.com/video/test", "排序算法", 60, [])
    job = FrameJob("session-base", video, None, tmp_path / "session-base", count=1)
    job.transcript = Transcript("done", segments=[Segment(0, 20, "归并排序是稳定的分治排序算法。")])

    # 1. Direct /api/study/questions with verify=False: clean -> basic_checked, defective -> needs_review
    draft = {
        "knowledge": [{"id": "k1", "title": "归并排序", "summary": "归并排序稳定"}],
        "questions": [
            {
                "slot": 1, "type": "choice", "stem": "下列哪种排序算法稳定？",
                "options": [{"label": "A", "text": "归并排序"}, {"label": "B", "text": "快速排序"}],
                "answer": "A", "explanation": "归并排序保持相等元素相对顺序。",
                "evidenceId": "E1", "knowledgeIds": ["k1"],
            },
            {
                "slot": 2, "type": "short", "stem": "请根据老师刚才讲的案例总结复杂度。",
                "answer": "O(n log n)", "explanation": "见课程。",
                "evidenceId": "E1", "knowledgeIds": ["k1"],
            },
        ],
    }
    model = SequencedModel([draft])
    pool = qs.LocalPoolProvider(tmp_path / "pool")
    pack = qs.QuestionSourcePackInput(
        id="pack-s01",
        name="S0-1 题源测试",
        sourceTag="个人题源 · 排序",
        license="MIT",
        questions=[
            qs.SourceQuestionInput(
                type="choice",
                stem="归并排序的时间复杂度是多少？",
                options=[qs.SourceOption(label="A", text="O(n log n)"), qs.SourceOption(label="B", text="O(n^2)")],
                answer="A",
                tags=["排序", "归并排序"],
            ),
            qs.SourceQuestionInput(
                type="short",
                stem="请结合视频中刚才展示的例子说明归并排序。",
                answer="分治合并。",
                tags=["排序", "归并排序"],
            ),
        ],
    )
    pool.save_pack(pack)

    api = FastAPI()
    api.include_router(router.create_router(
        get_job=lambda sid: job, conversation_id=lambda _: job.id, children=lambda _: (),
        messages=lambda _: [], get_client=lambda: model, vision_enabled=lambda: False,
        source_pool=pool, public_source_providers=[],
    ))
    client = TestClient(api)

    res_direct = client.post("/api/study/questions", json={
        "session_id": "session-base", "question_count": 2, "verify": False,
    })
    assert res_direct.status_code == 200
    body = res_direct.json()
    statuses = [q["verification"]["status"] for q in body["questions"]]
    assert statuses == ["basic_checked", "needs_review"]
    assert body["questions"][0].get("answerNeedsReview") is None
    assert body["questions"][1].get("answerNeedsReview") is True
    assert body["verificationSummary"] == {"verified": 0, "autoFixed": 0, "needsReview": 1, "basicChecked": 1}

    # 2. Authoritative full-hit early return still applies baseline verification
    res_auth = client.post("/api/study/questions", json={
        "session_id": "session-base", "question_count": 2, "source_mode": "prefer_authoritative", "verify": False,
    })
    assert res_auth.status_code == 200
    auth_body = res_auth.json()
    by_type = {q["type"]: q for q in auth_body["questions"]}
    assert by_type["choice"]["verification"]["status"] == "basic_checked"
    assert by_type["short"]["verification"]["status"] == "needs_review"
    assert by_type["short"].get("answerNeedsReview") is True

    # 3. Pre-existing answerNeedsReview flag on recalled source questions is preserved
    recalled_flagged = {
        "id": "q_flagged",
        "type": "choice",
        "stem": "以下哪项属于网络层协议？",
        "options": [{"label": "A", "text": "IP"}, {"label": "B", "text": "HTTP"}],
        "answer": "",
        "answerNeedsReview": True,
        "warnings": ["选项答案无法匹配，请人工核对"],
        "confidence": 0.5,
    }
    checked_rows, checked_summary = qv.apply_basic_verification([recalled_flagged])
    assert checked_rows[0]["verification"]["status"] == "needs_review"
    assert checked_rows[0]["answerNeedsReview"] is True
    assert checked_summary == {"verified": 0, "autoFixed": 0, "needsReview": 1}

    # 4. Document table exercises with bound table sections allow "如下表" references
    doc_table_q = {
        "id": "q_table",
        "type": "choice",
        "stem": "如下表所示，2025 年哪项指标最高？",
        "options": [{"label": "A", "text": "吞吐量"}, {"label": "B", "text": "延迟"}],
        "answer": "A",
        "materialSection": 2,
        "warnings": [],
        "confidence": 1,
    }
    qv.apply_basic_verification([doc_table_q], bound_table_sections={2})
    assert doc_table_q["verification"]["status"] == "basic_checked"
    assert doc_table_q.get("answerNeedsReview") is None

    unbound_table_q = {**doc_table_q, "id": "q_unbound", "materialSection": 5}
    unbound_table_q.pop("verification", None)
    qv.apply_basic_verification([unbound_table_q], bound_table_sections={2})
    assert unbound_table_q["verification"]["status"] == "needs_review"
