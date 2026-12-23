"""Tests for S1-4: tiered verifier, coverage-balanced evidence sampling, and slim localized revision prompts."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

from modules.study import evidence as ev_mod
from modules.study import question_verifier as qv
from modules.study import router as study_router


class _CountingVerifyClient:
    def __init__(self, answer_map: dict[str, str] | None = None):
        self.calls = 0
        self.answer_map = answer_map or {}

    async def stream(self, messages, usage, max_tokens=700):
        self.calls += 1
        system = str(messages[0].get("content") or "")
        user = messages[1].get("content")
        user_text = user[0]["text"] if isinstance(user, list) else str(user)
        if "素材溯源核查员" in system:
            yield json.dumps({"grounded": True, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []})
            return
        solved = "A"
        for marker, ans in self.answer_map.items():
            if marker in user_text:
                solved = ans
                break
        yield json.dumps({
            "solvedAnswer": solved,
            "selfSufficient": True,
            "missingConditions": [],
            "ambiguousOptions": False,
            "distractorIssue": "",
            "reasoningSummary": "独立推演一致",
        })


def _choice(idx: int, *, multi: bool = False, figure: bool = False, variant: bool = False) -> dict:
    return {
        "id": f"q_{idx}",
        "type": "choice",
        "stem": f"关于知识点 {idx} 的说法，下列哪项正确？",
        "options": [
            {"label": "A", "text": f"正确结论 {idx}"},
            {"label": "B", "text": f"干扰选项 {idx}"},
            {"label": "C", "text": f"次要选项 {idx}"},
        ],
        "answer": "AC" if multi else "A",
        "explanation": f"解析 {idx}",
        "warnings": [],
        **({"figureAssetIds": [f"fig_{idx}"]} if figure else {}),
        **({"originKind": "source_variant"} if variant else {}),
    }


def _calc(idx: int) -> dict:
    return {
        "id": f"q_calc_{idx}",
        "type": "calculation",
        "stem": f"计算第 {idx} 题：若函数 f(x)=x^2+2x，求 f'(3)。",
        "options": [],
        "answer": "8",
        "explanation": "f'(x)=2x+2，代入 x=3 得 8。",
        "warnings": [],
    }


def test_tiered_verifier_prioritizes_high_risk_and_reduces_llm_calls():
    questions = [
        _calc(1),                                 # high-risk: calculation
        _choice(2, multi=True),                   # high-risk: multi-select
        _choice(3, figure=True),                  # high-risk: figure-backed
        _choice(4, variant=True),                 # high-risk: source_variant
        *(_choice(i) for i in range(5, 13)),      # 8 low-risk single-choice
    ]
    refs = {f"E{i}": ev_mod.Evidence(f"片段 {i}", f"核心知识内容 {i}") for i in range(1, 13)}
    ev_ids = [f"E{i}" for i in range(1, 13)]

    full_client = _CountingVerifyClient({"f'(3)": "8", "知识点 2": "AC"})
    tiered_client = _CountingVerifyClient({"f'(3)": "8", "知识点 2": "AC"})

    full_qs = [dict(q) for q in questions]
    tiered_qs = [dict(q) for q in questions]

    asyncio.run(qv.verify_questions_batch(
        full_client, full_qs, refs=refs, evidence_ids=ev_ids, verify_mode="full",
    ))
    verified_tiered, summary = asyncio.run(qv.verify_questions_batch(
        tiered_client, tiered_qs, refs=refs, evidence_ids=ev_ids, verify_mode="tiered",
    ))

    # Tiered verification reduces LLM calls by >=30% compared to full mode
    assert tiered_client.calls <= int(full_client.calls * 0.7)
    # Every high-risk question (indices 0..3) was deeply blind-solved and verified
    for idx in range(4):
        assert verified_tiered[idx]["verification"]["blindSolved"] is True
        assert verified_tiered[idx]["verification"]["status"] == "verified"
    # Unsampled low-risk questions are honestly marked basic_checked (never falsely marked verified)
    unsampled = [q for q in verified_tiered[4:] if not q["verification"]["blindSolved"]]
    assert len(unsampled) >= 4
    for q in unsampled:
        assert q["verification"]["status"] == "basic_checked"
    assert summary.get("basicChecked", 0) == len(unsampled)


def test_verifier_budget_and_time_guards_mark_skipped_high_risk_needs_review():
    questions = [_calc(1), _calc(2), _calc(3), _choice(4)]
    refs = {f"E{i}": ev_mod.Evidence(f"片段 {i}", f"内容 {i}") for i in range(1, 5)}
    ev_ids = [f"E{i}" for i in range(1, 5)]
    client = _CountingVerifyClient({"f'(3)": "8"})

    # Budget allows only 2 LLM calls (1 question with blind-solve + grounding)
    res, summary = asyncio.run(qv.verify_questions_batch(
        client,
        [dict(q) for q in questions],
        refs=refs,
        evidence_ids=ev_ids,
        verify_mode="tiered",
        max_llm_calls=2,
    ))
    assert client.calls == 2
    assert res[0]["verification"]["status"] == "verified"
    # Remaining high-risk calculation questions skipped due to budget MUST be needs_review
    assert res[1]["verification"]["status"] == "needs_review"
    assert res[1].get("answerNeedsReview") is True
    assert res[2]["verification"]["status"] == "needs_review"
    assert res[2].get("answerNeedsReview") is True
    # Unsampled low-risk choice question stays honestly basic_checked
    assert res[3]["verification"]["status"] == "basic_checked"
    assert summary["needsReview"] == 2

    # Immediate time budget overflow marks all high-risk items needs_review with zero LLM calls
    zero_time_client = _CountingVerifyClient()
    res_timeout, _ = asyncio.run(qv.verify_questions_batch(
        zero_time_client,
        [dict(q) for q in questions],
        refs=refs,
        evidence_ids=ev_ids,
        verify_mode="tiered",
        time_budget_seconds=0.0,
    ))
    assert zero_time_client.calls == 0
    for idx in range(3):
        assert res_timeout[idx]["verification"]["status"] == "needs_review"
    assert res_timeout[3]["verification"]["status"] == "basic_checked"


def test_video_and_material_evidence_eliminate_front_bias(tmp_path: Path, monkeypatch):
    # 1. Long 60-minute synthetic video exceeding MAX_VIDEO_TEXT budget
    segments = [
        SimpleNamespace(start=float(i * 90), end=float(i * 90 + 80), text=f"SECTION_{i:02d} " + ("内容" * 240))
        for i in range(40)
    ]
    chapters_data = {
        "chapters": [
            {"start": 0.0, "summary": "第一章：导论与基本概念"},
            {"start": 1200.0, "summary": "第二章：中段核心推导"},
            {"start": 2400.0, "summary": "第三章：后半段高阶应用与总结"},
        ]
    }
    monkeypatch.setattr(ev_mod, "load_chapters", lambda _root: chapters_data)
    fake_job = SimpleNamespace(
        id="job-long-video",
        root=tmp_path,
        video=SimpleNamespace(title="一小时长课程", canonical_url="https://example.com/v/1"),
        transcript=SimpleNamespace(segments=segments),
        screentext=SimpleNamespace(segments=[]),
        in_time_order=lambda: [],
        frame_path=lambda _i: tmp_path / "missing.jpg",
    )

    items = ev_mod.video_evidence(fake_job, budget=9000, picture_limit=0, picture_bytes=0)
    combined = "\n".join(item.text for item in items)
    # Must cover early, middle, AND late sections + all chapter summaries
    assert "SECTION_00" in combined
    assert any(f"SECTION_{i:02d}" in combined for i in range(15, 26))
    assert any(f"SECTION_{i:02d}" in combined for i in range(30, 40))
    assert "第三章：后半段高阶应用与总结" in combined
    assert sum(len(item.text) for item in items) <= 9000

    # 2. Long material exceeding MAX_MATERIAL_TEXT (36,000 chars) is accepted by StudyMaterial
    # and sampled across the full document including the trailing chapter
    from modules.study.note_material import StudyMaterial
    long_doc = (
        "START_CHAPTER_MARKER\n"
        + ("前段基础讲解。\n" * 4000)
        + "\nMIDDLE_CHAPTER_MARKER\n"
        + ("中段核心原理。\n" * 4000)
        + "\nEND_CHAPTER_MARKER\n末章压轴总结与结论。"
    )
    assert len(long_doc) > ev_mod.MAX_MATERIAL_TEXT
    uploaded_mat = StudyMaterial(title="长讲义", text=long_doc)
    mat_items = uploaded_mat.evidence("长讲义")
    mat_text = "\n".join(item.text for item in mat_items)
    assert "START_CHAPTER_MARKER" in mat_text
    assert "END_CHAPTER_MARKER" in mat_text
    assert sum(len(item.text) for item in mat_items) <= ev_mod.MAX_MATERIAL_TEXT


def test_localized_revision_prompt_slims_evidence_and_images_by_over_30_percent():
    dummy_img = ev_mod.FrameImage(data_url="data:image/jpeg;base64,AAAA", width=320, height=180, size=100)
    refs = {
        f"E{i}": ev_mod.Evidence(
            f"课程第 {i} 节",
            f"主题_{i}：详细讲解概念_{i} 与公式推导_" + ("示例说明" * 260),
            shown_image=dummy_img if i in {2, 6, 10, 14} else None,
        )
        for i in range(1, 16)
    }
    sources = study_router.Sources(title="长视频课程", refs=refs, warnings=[])
    req = study_router.QuestionRequest(
        instruction="请把第 3 题改严谨一点",
        question_count=5,
        question_types=["choice"],
    )

    full_prompt = study_router.question_prompt(req, sources, 5)
    full_text_len = len(full_prompt[1]["content"][0]["text"])
    full_img_count = sum(1 for part in full_prompt[1]["content"] if part.get("type") == "image_url")

    # 1. Explicit evidence reference (e.g. from repair_failed)
    repair_adjustment = {
        "本轮要求": "修复第 3 题答案不一致问题",
        "对话历史": [],
        "题位": [
            {
                "slot": 3,
                "待修订原题": {"type": "choice", "stem": "关于概念_10 的说法正确的是？", "answer": "A"},
                "校验发现问题（必须逐条修正）": ["独立盲解答案为 B"],
                "关联证据": ["E10"],
            }
        ],
    }
    slim_prompt = study_router.question_prompt(req, sources, 1, adjustment=repair_adjustment)
    slim_text = slim_prompt[1]["content"][0]["text"]
    slim_img_count = sum(1 for part in slim_prompt[1]["content"] if part.get("type") == "image_url")

    assert len(slim_text) <= int(full_text_len * 0.5)
    assert "E10【课程第 10 节】" in slim_text
    assert slim_img_count < full_img_count
    assert slim_img_count == 1

    # 2. Lexical fallback when legacy previous_bank question carries no explicit E* ref,
    # even when the user's instruction contains generic words ("课程") matching E1's label.
    revision_adjustment = {
        "本轮要求": "根据课程内容，把第 3 题改难一点",
        "对话历史": [],
        "题位": [
            {
                "slot": 3,
                "待修订原题": {"type": "choice", "stem": "关于主题_10 概念_10 的核心性质是什么？", "answer": "A"},
            }
        ],
    }
    lexical_prompt = study_router.question_prompt(req, sources, 1, adjustment=revision_adjustment)
    lexical_text = lexical_prompt[1]["content"][0]["text"]
    assert len(lexical_text) <= int(full_text_len * 0.65)
    assert "E10【课程第 10 节】" in lexical_text


def test_repair_recheck_respects_call_cap_and_inflight_time_budget():
    # 1. Shared max_llm_calls caps repair rechecks too
    q = _choice(1)
    client = _CountingVerifyClient({"知识点 1": "B"})  # Forces mismatch -> repair

    async def repair_fn(failed):
        return {0: ({**q, "answer": "B"}, "")}

    repaired_res, _ = asyncio.run(qv.verify_questions_batch(
        client,
        [dict(q)],
        verify_mode="tiered",
        enable_grounding=False,
        max_llm_calls=1,
        repair_fn=repair_fn,
    ))
    assert client.calls == 1
    assert repaired_res[0]["verification"]["status"] == "needs_review"

    # 2. Slow in-flight LLM call is cancelled when remaining time budget expires
    class _SlowClient:
        async def stream(self, messages, usage, max_tokens=700):
            await asyncio.sleep(5.0)
            yield json.dumps({"solvedAnswer": "A", "selfSufficient": True})

    slow_res, _ = asyncio.run(qv.verify_questions_batch(
        _SlowClient(),
        [_calc(1)],
        verify_mode="tiered",
        enable_grounding=False,
        time_budget_seconds=0.05,
    ))
    assert slow_res[0]["verification"]["status"] == "needs_review"
    assert slow_res[0].get("answerNeedsReview") is True
