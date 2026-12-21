"""Tests for authoritative question sources, Anki .apkg import, Codeforces adapter, and dual-track recall (Issue #199)."""
from __future__ import annotations

import asyncio
import io
import json
import sqlite3
import zipfile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.study import question_sources as qs
from modules.study import router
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


def _make_apkg_bytes(notes: list[tuple[str, str]]) -> bytes:
    """Build a genuine minimal Anki .apkg zip archive containing a SQLite collection.anki2 database."""
    db_buf = io.BytesIO()
    with tempfile.NamedTemporaryFile(suffix=".sqlite") as tmp:
        conn = sqlite3.connect(tmp.name)
        conn.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, flds TEXT, tags TEXT)")
        for idx, (flds, tags) in enumerate(notes, 1):
            conn.execute("INSERT INTO notes (id, flds, tags) VALUES (?, ?, ?)", (idx, flds, tags))
        conn.commit()
        conn.close()
        db_bytes = open(tmp.name, "rb").read()
    zf_buf = io.BytesIO()
    with zipfile.ZipFile(zf_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("collection.anki2", db_bytes)
    return zf_buf.getvalue()


import tempfile  # noqa: E402


def _stream_events(response):
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    return [
        (packet.splitlines()[0].removeprefix("event: "), json.loads(packet.splitlines()[1].removeprefix("data: ")))
        for packet in response.text.strip().split("\n\n")
        if packet.startswith("event: ")
    ]


# ---------------------------------------------------------------------------
# 1. Local pool & Anki .apkg importer
# ---------------------------------------------------------------------------

def test_local_pool_saves_searches_filters_and_guards_pack_ids(tmp_path):
    pool = qs.LocalPoolProvider(tmp_path / "sources")
    pack = qs.QuestionSourcePackInput(
        id="kaoyan_math_1",
        name="考研数一真题集",
        sourceTag="真题 · 考研数一",
        sourceKind="personal_pool",
        license="Personal / User Uploaded",
        questions=[
            qs.SourceQuestionInput(
                type="proof",
                stem="设 $f(x)$ 在 $[0,1]$ 上连续、$(0,1)$ 内可导且 $f(0)=f(1)$，用罗尔定理证明存在 $\\xi \\in (0,1)$ 使 $f'(\\xi)=0$。",
                answer="直接验证闭区间连续、开区间可导与端点相等。",
                tags=["罗尔定理", "中值定理", "微积分"],
                difficulty=2,
            ),
            qs.SourceQuestionInput(
                type="choice",
                stem="以下哪项是死锁产生的必要条件之一？",
                options=[
                    qs.SourceOption(label="A", text="互斥条件"),
                    qs.SourceOption(label="B", text="时间片轮转"),
                ],
                answer="A",
                tags=["操作系统", "死锁"],
                difficulty=1,
            ),
        ],
    )
    saved = pool.save_pack(pack)
    assert saved["id"] == "kaoyan_math_1" and saved["questionCount"] == 2
    assert len(pool.list_packs()) == 1

    hits = asyncio.run(pool.search("中值定理与罗尔定理证明", tags=["罗尔定理"], allowed_types=set(), limit=5))
    assert len(hits) == 1
    assert hits[0].source_tag == "真题 · 考研数一"
    assert hits[0].license == "Personal / User Uploaded"

    # Allowed type filter respects question types
    no_choice = asyncio.run(pool.search("罗尔定理", tags=["罗尔定理"], allowed_types={"choice"}, limit=5))
    assert no_choice == []

    # Path traversal pack IDs are rejected
    with pytest.raises(ValueError):
        pool.delete_pack("../escape")

    assert pool.delete_pack("kaoyan_math_1") is True
    assert pool.list_packs() == []


def test_parse_apkg_bytes_imports_qa_and_cloze_cards():
    raw = _make_apkg_bytes([
        ("<b>什么是进程？</b>\x1f进程是操作系统资源分配的基本单位。\x1f线程是调度单位。", "操作系统 进程"),
        ("Transformer 缩放点积注意力需要除以 {{c1::sqrt(d_k)}} 防止梯度消失。\x1f来自原论文。", "深度学习 Attention"),
    ])
    pack = qs.parse_apkg_bytes(raw, deck_name="CS基础牌组")
    assert pack.sourceKind == "anki_pack"
    assert pack.sourceTag == "Anki 牌组 · CS基础牌组"
    assert pack.license == "User Imported Anki Deck"
    assert len(pack.questions) == 2
    assert pack.questions[0].type == "short"
    assert pack.questions[0].stem == "什么是进程？"
    assert pack.questions[0].tags == ["操作系统", "进程"]
    assert pack.questions[1].type == "blank"
    assert "______" in pack.questions[1].stem
    assert pack.questions[1].blankAnswers == [["sqrt(d_k)"]]

    with pytest.raises(ValueError, match="压缩包"):
        qs.parse_apkg_bytes(b"not a zip")


# ---------------------------------------------------------------------------
# 2. Codeforces Public API provider
# ---------------------------------------------------------------------------

def test_codeforces_provider_maps_bilingual_tags_and_builds_compliant_metadata():
    assert "binary search" in qs.CodeforcesProvider.infer_cf_tags("讲解二分查找与答案单调性", [])
    assert "dp" in qs.CodeforcesProvider.infer_cf_tags("动态规划状态转移", [])

    async def fake_fetch(cf_tags):
        assert cf_tags == ["binary search"]
        return [
            {"contestId": 1900, "index": "B", "name": "Binary Search Demo", "rating": 1200, "tags": ["binary search", "greedy"]},
            {"contestId": 1900, "index": "G", "name": "Hard Problem", "rating": 3200, "tags": ["binary search"]},
        ]

    provider = qs.CodeforcesProvider(fetcher=fake_fetch)
    hits = asyncio.run(provider.search("二分查找算法模板", tags=[], allowed_types={"code"}, limit=3))
    assert len(hits) == 1
    assert not hits[0].playable
    ref = hits[0].index_reference()
    assert ref["sourceTag"] == "公开题源 · Codeforces"
    assert "Codeforces Public" in ref["sourceLicense"]
    assert ref["url"] == "https://codeforces.com/problemset/problem/1900/B"
    with pytest.raises(ValueError, match="题面不完整"):
        qs.source_question_to_native(hits[0])

    # Graceful empty fallback on network failure
    async def broken_fetch(_tags):
        raise RuntimeError("offline")

    offline_provider = qs.CodeforcesProvider(fetcher=broken_fetch)
    assert asyncio.run(offline_provider.search("二分查找", tags=[], allowed_types=set(), limit=3)) == []


# ---------------------------------------------------------------------------
# 3. REST source management & dual-track generation (direct recall + variants + #198 verifier)
# ---------------------------------------------------------------------------

def test_source_rest_endpoints_and_dual_track_stream_recall_plus_ai_supplement(tmp_path, monkeypatch):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)
    pool = qs.LocalPoolProvider(tmp_path / "pool")
    video = ResolvedVideo("bilibili", "test-mvt", "https://www.bilibili.com/video/test", "高数中值定理专题", 180, [])
    job = FrameJob("session-mvt", video, None, tmp_path / "session-mvt", count=1)
    job.transcript = Transcript("done", segments=[
        Segment(0, 40, "本节讲解罗尔定理与辅助函数构造，已知 f(x)=x^3 时导数为 3x^2。"),
    ])

    ai_supplement = {
        "knowledge": [{"id": "k1", "title": "幂函数求导", "summary": "x^3 的导数是 3x^2"}],
        "questions": [{
            "slot": 1,
            "type": "calculation",
            "stem": "已知 $f(x) = x^3$，求导数 $f'(x)$。",
            "answer": "$f'(x) = 3x^2$",
            "explanation": "直接求导得 $3x^2$。",
            "evidenceId": "E1",
            "knowledgeIds": ["k1"],
        }],
    }
    model = SequencedModel([
        # Stream 1 (prefer_authoritative direct recall 1 + AI supplement 1)
        {"tool": "write_questions", "focus": "补充 1 道微积分计算题"},
        ai_supplement,
        # Stream 2 (prefer_authoritative + allow_variants + verify=True)
        {"tool": "write_questions", "focus": "基于母题出变式"},
        ai_supplement,
        {"solvedAnswer": "$3x^2$", "selfSufficient": True, "missingConditions": [],
         "ambiguousOptions": False, "distractorIssue": "", "reasoningSummary": "求导正确"},
        {"grounded": True, "symbolOrNumberMismatch": "", "figureRelevant": True, "issues": []},
    ])

    api = FastAPI()
    api.include_router(router.create_router(
        get_job=lambda sid: job, conversation_id=lambda _: job.id, children=lambda _: (),
        messages=lambda _: [], get_client=lambda: model, vision_enabled=lambda: False,
        source_pool=pool, public_source_providers=[],
    ))
    client = TestClient(api)

    # 1. Save a local authoritative pack via REST
    save_res = client.post("/api/study/sources/packs", json={
        "id": "math_real_exam",
        "name": "考研数一中值定理真题",
        "sourceTag": "真题 · 考研数一",
        "sourceKind": "personal_pool",
        "license": "Personal / User Uploaded",
        "questions": [{
            "type": "proof",
            "stem": "设 $f(x)$ 在 $[0,1]$ 上连续、$(0,1)$ 内可导且 $f(0)=f(1)$，利用罗尔定理证明存在 $\\xi \\in (0,1)$ 使 $f'(\\xi)=0$。",
            "answer": "验证闭区间连续、开区间可导、端点值相等后应用罗尔定理。",
            "tags": ["罗尔定理", "中值定理"],
        }],
    })
    assert save_res.status_code == 200
    assert save_res.json()["pack"]["questionCount"] == 1

    # 2. Import Anki .apkg via multipart endpoint
    apkg = _make_apkg_bytes([("什么是拉格朗日中值定理？\x1f连接端点斜率与切线斜率。", "中值定理")])
    anki_res = client.post(
        "/api/study/sources/import-anki",
        files={"file": ("calculus.apkg", apkg, "application/octet-stream")},
        data={"name": "高数Anki"},
    )
    assert anki_res.status_code == 200
    anki_pack_id = anki_res.json()["pack"]["id"]

    # 3. List sources shows both packs
    list_res = client.get("/api/study/sources")
    assert list_res.status_code == 200
    assert len(list_res.json()["packs"]) == 2

    # Remove Anki pack so direct recall test hits exactly 1 authoritative + 1 AI supplement
    assert client.delete(f"/api/study/sources/packs/{anki_pack_id}").status_code == 200

    # 4. Dual-track stream: request 2 questions -> 1 recalled authoritative + 1 AI generated!
    events = _stream_events(client.post("/api/study/questions/stream", json={
        "session_id": "session-mvt",
        "question_count": 2,
        "instruction": "围绕罗尔定理和求导出 2 道题",
        "source_mode": "prefer_authoritative",
    }))
    done_tools = [data["tool"] for event, data in events if event == "step" and data["status"] == "done"]
    assert "recall_sources" in done_tools
    kind, bank = events[-1]
    assert kind == "result" and len(bank["questions"]) == 2
    assert bank["questions"][0]["originKind"] == "authoritative"
    assert bank["questions"][0]["sourceTag"] == "真题 · 考研数一"
    assert bank["questions"][0]["sourceLicense"] == "Personal / User Uploaded"
    assert bank["questions"][1]["originKind"] == "ai_generated"
    assert bank["questions"][1]["sourceTag"] == "AI 生成"

    # 5. Variant mode + #198 verification: generates variant tagged 真题变式 and runs SymPy + blind solve!
    events_var = _stream_events(client.post("/api/study/questions/stream", json={
        "session_id": "session-mvt",
        "question_count": 1,
        "instruction": "基于罗尔定理真题生成一道计算变式",
        "source_mode": "prefer_authoritative",
        "allow_variants": True,
        "verify": True,
    }))
    kind_v, bank_v = events_var[-1]
    assert kind_v == "result" and len(bank_v["questions"]) == 1
    q_var = bank_v["questions"][0]
    assert q_var["originKind"] == "source_variant"
    assert q_var["sourceTag"] == "真题变式 · 真题 · 考研数一"
    assert q_var["verification"]["status"] == "verified"
    assert q_var["verification"]["mathChecked"] is True

    # 6. Public demo blocks source management
    monkeypatch.setattr(router.visitors, "enabled", lambda: True)
    assert client.get("/api/study/sources").status_code == 403


def test_codex_review_regressions_for_sources_anki_and_docx_order(tmp_path):
    from modules.study.question_sources import (
        CodeforcesProvider,
        LocalPoolProvider,
        QuestionSourcePackInput,
        SourceOption,
        SourceQuestion,
        SourceQuestionInput,
        parse_apkg_bytes,
        source_question_to_native,
    )
    from modules.study.recall.docx_import import extract_docx_figures
    from modules.study.router import _merge_recalled_and_ai_points, _tag_variant_questions

    # 1. "boiling point" must NOT trigger Codeforces recall via unbounded "oi"
    cf = CodeforcesProvider(fetcher=lambda tags: (_ for _ in ()).throw(AssertionError("should not call CF")))
    assert asyncio.run(cf.search("Explain the boiling point of water", tags=[], allowed_types=set(), limit=5)) == []

    # 2. Anki clozes containing colons (12:30) and nested braces (\(x^{2}\))
    apkg = _make_apkg_bytes([
        ("Departure is {{c1::12:30}} from platform {{c2::4::track}}.\x1fSchedule", "english"),
        ("Derivative of {{c1::\\(x^{2}\\)}} is 2x.\x1fPower rule", "math"),
    ])
    parsed_pack = parse_apkg_bytes(apkg, deck_name="EdgeCloze")
    assert len(parsed_pack.questions) == 2
    assert parsed_pack.questions[0].type == "blank"
    assert parsed_pack.questions[0].blankAnswers == [["12:30"], ["4"]]
    assert parsed_pack.questions[1].type == "blank"
    assert parsed_pack.questions[1].blankAnswers == [["\\(x^{2}\\)"]]

    # 3. Reading passage preserved across LocalPoolProvider round-trip & choice keys canonicalized ("a, b" -> "AB")
    pool = LocalPoolProvider(tmp_path)
    pool.save_pack(QuestionSourcePackInput(
        id="reading_and_choice",
        name="阅读与多选",
        sourceTag="真题 · 英语",
        license="MIT",
        questions=[
            SourceQuestionInput(
                type="reading",
                passage="This is a full reading comprehension passage with sufficient detail for the learner.",
                stem="What is the main idea of the passage?",
                options=[SourceOption(label="A", text="First"), SourceOption(label="B", text="Second")],
                answer="a, b",
                tags=["reading"],
            ),
        ],
    ))
    hits = asyncio.run(pool.search("reading comprehension main idea", tags=["reading"], allowed_types=set(), limit=5))
    assert len(hits) == 1
    native = source_question_to_native(hits[0])
    assert native["passage"].startswith("This is a full reading comprehension passage")
    assert native["answer"] == "AB"
    assert not native.get("answerNeedsReview")

    # 4. Variant provenance uses explicit seedId and never misattributes unrelated seeds
    seeds = [
        SourceQuestion(pack_id="p1", source_tag="Seed1", source_kind="personal_pool", license="MIT", type="short", stem="S1"),
        SourceQuestion(pack_id="p2", source_tag="Seed2", source_kind="personal_pool", license="Apache-2.0", type="short", stem="S2"),
    ]
    qs = [{"id": "q1", "stem": "var1"}, {"id": "q2", "stem": "var2"}]
    _tag_variant_questions(qs, seeds, {"q1": "S2"})
    assert qs[0]["sourceTag"] == "真题变式 · Seed2"
    assert qs[0]["sourceLicense"] == "Apache-2.0"
    assert qs[1]["sourceTag"] == "真题变式"
    assert "sourceLicense" not in qs[1]

    # 5. Recalled native questions get their own synthesized knowledge points instead of AI points[0]
    recalled_q = [{"id": "r1", "type": "proof", "stem": "利用罗尔定理证明", "answer": "证明略", "knowledgeIds": []}]
    ai_q = [{"id": "a1", "type": "short", "stem": "幂函数求导", "answer": "nx^{n-1}", "knowledgeIds": ["k_ai"]}]
    ai_pts = [{"id": "k_ai", "title": "幂函数求导"}]
    merged_pts = _merge_recalled_and_ai_points(recalled_q, ai_q, ai_pts)
    assert recalled_q[0]["knowledgeIds"][0] != "k_ai"
    assert len(merged_pts) == 2

    # 6. DOCX inline image before answer marker inside same <w:r> stays ordered before answer text
    from xml.etree import ElementTree
    from modules.study.recall.docx_import import _iter_paragraph_tokens

    para = ElementTree.fromstring(
        '<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:r>'
        '<w:t>1. 如图所示，</w:t>'
        '<w:drawing><a:blip r:embed="rId1"/></w:drawing>'
        '<w:t>求面积？ 参考答案：6。</w:t>'
        '</w:r></w:p>'
    )
    tokens = list(_iter_paragraph_tokens(para))
    assert tokens == [
        ("text", "1. 如图所示，"),
        ("image", "rId1"),
        ("text", "求面积？ 参考答案：6。"),
    ]


# Issue #252. All listings, complete tasks and API replies below are synthetic.
LISTING = "【Codeforces 1900B】Binary Search Demo\n请打开原题链接阅读完整输入输出格式与样例后，编写完整代码。"
CODE_STEM = "输入一行两个空格分隔的整数 a 和 b，输出它们的和。"
PROGRAMMING = {"language": "python", "tests": [{"input": "2 3", "expected": "5", "public": True}]}
CODE_REQUEST = {
    "material": {"title": "算法练习", "text": "二分查找与整数运算。可用加法求两个整数的和。"},
    "question_types": ["code"], "question_count": 1, "source_mode": "prefer_authoritative",
}


def _code_reply(stem=CODE_STEM, **extra):
    return {
        "knowledge": [{"id": "k1", "title": "整数运算", "summary": "两个整数相加"}],
        "questions": [{
            "type": "code", "stem": stem, "programming": PROGRAMMING,
            "answer": "print(sum(map(int, input().split())))", "knowledgeIds": ["k1"], "evidenceId": "E1",
            **extra,
        }],
    }


def _code_api(tmp_path, monkeypatch, replies, *, offline=False):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)

    async def fetch_listing(_tags):
        if offline:
            raise OSError("synthetic offline")
        return [{"contestId": 1900, "index": "B", "name": "Binary Search Demo",
                 "rating": 1200, "tags": ["binary search"]}]

    pool = qs.LocalPoolProvider(tmp_path / "sources")
    model = SequencedModel(replies)
    api = FastAPI()
    api.include_router(router.create_router(
        get_job=lambda _: None, conversation_id=lambda _: None, children=lambda _: (),
        messages=lambda _: [], get_client=lambda: model, vision_enabled=lambda: False,
        source_pool=pool, public_source_providers=[qs.CodeforcesProvider(fetcher=fetch_listing)],
    ))
    return TestClient(api), pool, model


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("offline", [True, False])
def test_source_index_never_becomes_a_question_or_variant_seed(tmp_path, monkeypatch, stream, offline):
    writer = _code_reply(seedId="S1", originKind="authoritative", sourceTag="Codeforces", reference={"url": "https://example.org"})
    replies = [{"tool": "write_questions", "focus": "出一道编程题"}, writer] if stream else [writer]
    api, _, model = _code_api(tmp_path, monkeypatch, replies, offline=offline)
    search = api.post("/api/study/sources/search", json={
        "query": "二分查找", "question_types": ["code"], "limit": 1,
    }).json()
    assert search["questions"] == []
    if offline:
        assert search["references"] == []
    else:
        [ref] = search["references"]
        assert ref["url"] == "https://codeforces.com/problemset/problem/1900/B"
        assert "Binary Search Demo" in ref["title"] and ref["tags"] == ["binary search"]
        assert "缺少完整题面" in search["notes"][0]
    request = {**CODE_REQUEST, "allow_variants": True}
    if stream:
        events = _stream_events(api.post("/api/study/questions/stream", json=request))
        assert any(evt == "step" and "AI 根据当前素材原创" in data["text"] for evt, data in events)
        event, bank = events[-1]
        assert event == "result"
    else:
        response = api.post("/api/study/questions", json=request)
        assert response.status_code == 200
        bank = response.json()
    [question] = bank["questions"]
    assert question["originKind"] == "ai_generated" and question["sourceTag"] == "AI 生成"
    assert question["programming"] == PROGRAMMING and "reference" not in question
    assert bank.get("sourceReferences", []) == search["references"]
    assert "AI 根据当前素材原创" in bank["importWarnings"][0]
    assert "公开样例" in model.prompts[-1][0]["content"]
    assert "Binary Search Demo" not in json.dumps(model.prompts, ensure_ascii=False)


@pytest.mark.parametrize("source_kind", ["personal_pool", "open_dataset", "anki_pack"])
def test_complete_local_code_beats_higher_ranked_listing_before_limit(tmp_path, monkeypatch, source_kind):
    api, pool, model = _code_api(tmp_path, monkeypatch, [])
    pool.save_pack(qs.QuestionSourcePackInput(
        name="算法", sourceTag="自有完整题", sourceKind=source_kind, license="Synthetic",
        questions=[
            qs.SourceQuestionInput(type="code", stem=LISTING, tags=["二分查找", "算法练习", "整数运算"],
                                   programming=PROGRAMMING, difficulty=1),
            qs.SourceQuestionInput(type="code", stem="两数求和", passage=CODE_STEM,
                                   referenceUrl="https://example.org/sum", tags=["整数运算"],
                                   programming=PROGRAMMING, difficulty=3),
        ],
    ))
    [question] = api.post("/api/study/questions", json=CODE_REQUEST).json()["questions"]
    assert question["originKind"] == "authoritative" and question["sourceTag"] == "自有完整题"
    assert question["answerSource"] == "missing" and question["reference"]["url"] == "https://example.org/sum"
    assert CODE_STEM in question["stem"] and question["programming"] == PROGRAMMING
    assert not model.prompts


def test_anki_short_card_cannot_hide_a_listing_or_replace_a_real_card(tmp_path, monkeypatch):
    api, pool, _ = _code_api(tmp_path, monkeypatch, [])
    pack = qs.parse_apkg_bytes(_make_apkg_bytes([
        (LISTING + "\x1f参考原题", "二分查找"),
        ("什么是二分查找的使用前提？\x1f数据有序", "二分查找"),
    ]))
    pool.save_pack(pack)
    body = api.post("/api/study/sources/search", json={"query": "二分查找", "limit": 2, "question_types": ["short"]}).json()
    assert [q["stem"] for q in body["questions"]] == ["什么是二分查找的使用前提？"]
    assert any("缺少完整题面" in note for note in body["notes"])


@pytest.mark.parametrize("seed_id,expected", [("S1", "source_variant"), ("S9", "ai_generated"), ("", "ai_generated")])
def test_code_variant_must_cite_a_supplied_complete_seed(tmp_path, monkeypatch, seed_id, expected):
    api, pool, model = _code_api(tmp_path, monkeypatch, [_code_reply(seedId=seed_id)])
    pool.save_pack(qs.QuestionSourcePackInput(
        name="题源", sourceTag="题源", license="Synthetic", questions=[
            qs.SourceQuestionInput(type="code", stem="读入两个整数，输出二者的积。", programming={
                "language": "python", "tests": [{"input": "2 3", "expected": "6"}],
            }, tags=["整数运算"], referenceUrl="https://example.org/multiply"),
        ],
    ))
    bank = api.post("/api/study/questions", json={**CODE_REQUEST, "allow_variants": True}).json()
    [question] = bank["questions"]
    assert question["originKind"] == expected
    assert ("reference" in question) == (expected == "source_variant")
    prompt = json.loads(model.prompts[0][1]["content"][0]["text"])
    assert prompt["权威母题"][0]["samples"][0]["expected"] == "6"


def test_invalid_code_retries_in_stream_and_fails_explicitly_in_json(tmp_path, monkeypatch):
    bad = _code_reply(LISTING)
    api, _, _ = _code_api(tmp_path, monkeypatch, [bad, {"tool": "write_questions"}, bad, _code_reply()])
    rejected = api.post("/api/study/questions", json=CODE_REQUEST)
    assert rejected.status_code == 422 and "公开样例" in rejected.json()["detail"]
    events = _stream_events(api.post("/api/study/questions/stream", json=CODE_REQUEST))
    assert any(evt == "step" and "编程题不完整" in data["text"] for evt, data in events)
    assert events[-1][0] == "result" and events[-1][1]["questions"][0]["stem"] == CODE_STEM


def test_old_listing_stops_before_ai_review_or_revision(tmp_path, monkeypatch):
    from modules.study.recall import code_review

    api, _, model = _code_api(tmp_path, monkeypatch, [])
    old = {"questions": [{"id": "legacy", "stem": LISTING, "type": "code", "answer": ""}]}
    response = api.post("/api/study/questions/stream", json={**CODE_REQUEST, "previous_bank": old})
    assert response.status_code == 422 and "保留上一版" in response.json()["detail"] and not model.prompts
    judge = FastAPI()
    judge.include_router(code_review.router)
    monkeypatch.setattr(code_review, "reviewer_settings", lambda: pytest.fail("must not access settings"))
    response = TestClient(judge).post("/api/judge/review", json={
        "language": "python", "source": "print(5)", "problem": LISTING,
    })
    assert response.status_code == 422 and "无法可靠判分" in response.json()["detail"]


@pytest.mark.parametrize("test", [
    {"input": "2 3", "expected": "5", "public": False},
    {"input": "2 3", "expected": "5", "public": "false"},
    {"input": "2 3", "expected": "..."},
    {"input": "2 3", "expected": "   "},
    {"input": "   ", "expected": "5"},
    {"input": "1" * 32769, "expected": "5"},
])
def test_invisible_or_unusable_sample_cannot_satisfy_code_quality(test):
    from modules.study.code_statement import complete_code_statement

    programming = qs.normalize_programming({"language": "python", "tests": [test]})
    assert not complete_code_statement(CODE_STEM, programming)


def test_recall_web_extraction_requires_a_complete_quote_and_ignores_generated_tests():
    from modules.study.recall.exercise_search import parse_exercises, search_pages
    from modules.study.recall.study_agent import parse_generated_questions

    inline = CODE_STEM + "\n样例输入：2 3\n样例输出：5"
    function = "实现函数 add(a, b)，其中 a 和 b 为整数，返回两数之和。"
    pages = search_pages([{"url": "https://example.org/tasks", "content": "\n".join([LISTING, inline, function])}])
    rows = [{**_code_reply(stem)["questions"][0], "sourceIndex": 1} for stem in [LISTING, CODE_STEM, inline, function]]
    raw = json.dumps({"questions": rows, "hasMore": False})
    sourced = parse_exercises(raw, {"k1": "k"}, pages, {"code"}, 6)
    assert [q["stem"] for q in sourced] == [inline, function]
    assert all(q["originKind"] == "authoritative" and "programming" not in q for q in sourced)
    generated, skipped = parse_generated_questions(raw, {"k1": "k"}, {"code"})
    assert len(generated) == 3 and skipped == 1
    assert all(q["originKind"] == "ai_generated" and q["answerSource"] == "ai" for q in generated)


@pytest.mark.parametrize("stream", [True, False])
def test_failed_ai_supplement_keeps_complete_local_exercise(tmp_path, monkeypatch, stream):
    replies = [{"tool": "write_questions"}, _code_reply(LISTING), _code_reply(LISTING)] if stream else [_code_reply(LISTING)]
    api, pool, _ = _code_api(tmp_path, monkeypatch, replies, offline=True)
    pool.save_pack(qs.QuestionSourcePackInput(
        name="题源", sourceTag="题源", license="Synthetic", questions=[
            qs.SourceQuestionInput(type="code", stem=CODE_STEM, programming=PROGRAMMING, tags=["整数运算"]),
        ],
    ))
    request = {**CODE_REQUEST, "question_count": 2}
    if stream:
        events = _stream_events(api.post("/api/study/questions/stream", json=request))
        event, bank = events[-1]
        assert event == "result"
    else:
        response = api.post("/api/study/questions", json=request)
        assert response.status_code == 200
        bank = response.json()
    [question] = bank["questions"]
    assert question["stem"] == CODE_STEM and question["originKind"] == "authoritative"
    assert any("AI 补题未成功" in warning for warning in bank["importWarnings"])


@pytest.mark.parametrize("stem,valid", [
    ("输入输出格式见原题链接。", False),
    ("Codeforces 1900B · Binary Search Demo", False),
    ("样例输入：2 3\n样例输出：5", False),
    ("输入格式：\n输出格式：\n样例输入：2 3\n样例输出：5", False),
    (CODE_STEM + "\n样例输入：\n样例输出：5", False),
    (CODE_STEM + "\n输入样例：2 3\n输出样例：...", False),
    (CODE_STEM + "\n输入样例：2 3\n输出样例：5", True),
    ("Given two integers as input, print their sum.\nExamples\nInput\n2 3\nOutput\n5", True),
    ("Implement add(a, b). Return the sum of the two integers.", True),
])
def test_inline_examples_and_function_contracts(stem, valid):
    from modules.study.code_statement import complete_code_statement

    assert complete_code_statement(stem) is valid


def test_idempotent_anki_and_pack_imports_cross_pack_dedup_index_only_guard_and_variant_lineage(tmp_path):
    pool = qs.LocalPoolProvider(tmp_path / "pool")

    # 1. Re-importing the exact same Anki .apkg is idempotent (same pack ID, 1 file on disk)
    apkg = _make_apkg_bytes([
        ("什么是死锁？\x1f多个进程互相等待对方释放资源导致永久阻塞。", "操作系统 死锁"),
        ("什么是死锁？\x1f重复卡片应去重。", "操作系统"),
    ])
    pack1 = qs.parse_apkg_bytes(apkg, deck_name="OS牌组")
    pack2 = qs.parse_apkg_bytes(apkg, deck_name="OS牌组")
    assert pack1.id == pack2.id and pack1.id.startswith("anki_")
    first_saved = pool.save_pack(pack1)
    second_saved = pool.save_pack(pack2)
    assert first_saved["id"] == second_saved["id"]
    assert first_saved["idempotent"] is False
    assert second_saved["idempotent"] is True
    assert len(pool.list_packs()) == 1

    # 2. A second pack with the same question + an indexOnly entry reports cross-pack overlap,
    #    dedups on recall, and strictly blocks indexOnly from practice or variants.
    other = pool.save_pack(qs.QuestionSourcePackInput(
        name="个人题库",
        sourceTag="个人真题 · OS",
        sourceKind="personal_pool",
        license="CC-BY-4.0",
        questions=[
            qs.SourceQuestionInput(
                type="short",
                stem="什么是死锁？",
                answer="多个进程互相等待对方释放资源导致永久阻塞。",
                tags=["操作系统", "死锁"],
            ),
            qs.SourceQuestionInput(
                type="short",
                stem="某外部索引条目：请查看原站死锁真题",
                answer="略",
                tags=["操作系统", "死锁"],
                referenceUrl="https://example.org/os-deadlock",
                indexOnly=True,
            ),
        ],
    ))
    assert other["crossPackDuplicates"] == 1

    refs: list[dict] = []
    recalled, notes = asyncio.run(qs.recall_authoritative_questions(
        "操作系统死锁", tags=["死锁"], allowed_types={"short"}, limit=5, pool=pool, public_providers=[], references_out=refs,
    ))
    # Deduplicated across packs -> only 1 playable question; indexOnly routed to references only!
    assert len(recalled) == 1
    assert recalled[0].playable is True
    assert any(r["url"] == "https://example.org/os-deadlock" for r in refs)
    assert any("已跳过" in note for note in notes)

    # 3. Unified lineage on native authoritative question and on derived variant
    native = qs.source_question_to_native(recalled[0])
    assert native["originKind"] == "authoritative"
    assert native["sourceQuestionId"].startswith("src_")
    assert native["sourcePackId"] == recalled[0].pack_id
    assert native["sourceKind"] in ("anki_pack", "personal_pool")
    assert native["sourceLicense"] == recalled[0].license

    variant_q = {"id": "q_var_1", "type": "short", "stem": "举例说明死锁的四个必要条件。"}
    router._tag_variant_questions([variant_q], [recalled[0]], {"q_var_1": "S1"})
    assert variant_q["originKind"] == "source_variant"
    assert variant_q["derivedFrom"] == recalled[0].question_id
    assert variant_q["sourcePackId"] == recalled[0].pack_id
    assert variant_q["sourceKind"] == recalled[0].source_kind
    assert variant_q["sourceLicense"] == recalled[0].license

    # Index-only seed can never be converted to native or tagged as variant parent
    index_only_item = qs.SourceQuestion(
        pack_id="idx", source_tag="索引源", source_kind="open_dataset", license="MIT",
        type="short", stem="索引条目", answer="答案", index_only=True,
    )
    assert not index_only_item.playable
    with pytest.raises(ValueError, match="题面不完整"):
        qs.source_question_to_native(index_only_item)

    # 4. Python indentation inside code blocks produces distinct fingerprints, and
    #    within-pack dedup prefers a playable copy over an earlier indexOnly entry.
    fp_inside = qs.question_fingerprint("short", "```python\nfor i in range(3):\n    print(i)\n```")
    fp_outside = qs.question_fingerprint("short", "```python\nfor i in range(3):\n    pass\nprint(i)\n```")
    fp_indent_a = qs.question_fingerprint("short", "```python\nfor i in range(2):\n    x = i\n    print(x)\n```")
    fp_indent_b = qs.question_fingerprint("short", "```python\nfor i in range(2):\n    x = i\nprint(x)\n```")
    assert fp_inside != fp_outside and fp_indent_a != fp_indent_b

    dedup_pool = qs.LocalPoolProvider(tmp_path / "dedup_prefer_playable")
    saved_pref = dedup_pool.save_pack(qs.QuestionSourcePackInput(
        id="pref_playable",
        name="优先保留可作答副本",
        sourceTag="真题 · 去重",
        license="MIT",
        questions=[
            qs.SourceQuestionInput(type="short", stem="解释虚拟内存", answer="", indexOnly=True, tags=["OS"]),
            qs.SourceQuestionInput(type="short", stem="解释虚拟内存", answer="通过页表将逻辑地址映射到物理内存。", indexOnly=False, tags=["OS"]),
        ],
    ))
    assert saved_pref["questionCount"] == 1
    found = asyncio.run(dedup_pool.search("虚拟内存", tags=["OS"], allowed_types={"short"}, limit=3))
    assert len(found) == 1 and found[0].playable is True and "页表" in found[0].answer
