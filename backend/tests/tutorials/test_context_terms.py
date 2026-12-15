"""Tests for tutorial context extraction, ASR hotword injection, prompt grounding, and post-correction (#168)."""
from __future__ import annotations

import asyncio
import json
import wave
from pathlib import Path
from types import SimpleNamespace

import httpx
import numpy as np

from modules.tutorials import steps
from modules.tutorials.context_terms import ContextTerms, correct_segments, extract_deterministic, imported_payload
from modules.frames import FrameJob
from modules.store.sessions import SessionStore
from modules.transcript import asr, groq_asr, paraformer, qwen_asr, qwen_local, vad
from modules.transcript.asr import Segment
from modules.transcript.audio import RATE
from modules.transcript.task import Transcript
from modules.video_source import ResolvedVideo


def _write_wav(path: Path, seconds: float = 2.0) -> Path:
    samples = np.full(int(seconds * RATE), 400, dtype=np.int16)
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        out.writeframes(samples.tobytes())
    return path


def test_deterministic_extraction_rules():
    software, terms, shortcuts = extract_deterministic([
        "Blender 4.2 建模入门：按 ctrl + shift + z 撤销，使用 File > Export > FBX 导出",
        "点击「数据验证」后添加 BooleanModifier 和 Extrude 修改器",
        "倒角平滑，反复调整，倒角平滑，效果更好",
    ])
    assert software == "Blender"
    assert "Ctrl+Shift+Z" in shortcuts
    assert "File > Export > FBX" in terms
    assert "数据验证" in terms
    assert "BooleanModifier" in terms
    assert "Extrude" in terms
    assert "倒角平滑" in terms


def test_state_machine_idempotency_and_out_of_order_events():
    ctx_in_order = ContextTerms()
    imported = {"title": "Blender Extrude 教程", "description": "按 Ctrl+B 倒角", "tags": ["3D"]}
    ocr = [{"text": "BooleanModifier", "confidence": 0.95}, {"text": "noisy_low_conf", "confidence": 0.3}]
    step_items = [{"action": "点击「修改器」里的「BooleanModifier」"}]

    assert ctx_in_order.apply_event("imported", imported) is True
    assert ctx_in_order.apply_event("imported", imported) is False  # idempotent duplicate
    assert ctx_in_order.apply_event("screentext", ocr) is True
    assert ctx_in_order.apply_event("steps_done", step_items) is True

    # Out-of-order application yields the same glossary and skips low-confidence OCR.
    ctx_out_of_order = ContextTerms()
    assert ctx_out_of_order.apply_event("steps_done", step_items) is True
    assert ctx_out_of_order.apply_event("screentext", ocr) is True
    assert ctx_out_of_order.apply_event("imported", imported) is True

    assert ctx_in_order.software == ctx_out_of_order.software == "Blender"
    assert set(ctx_in_order.shortcuts) == set(ctx_out_of_order.shortcuts) == {"Ctrl+B"}
    terms_a = {t.text for t in ctx_in_order.terms}
    terms_b = {t.text for t in ctx_out_of_order.terms}
    assert terms_a == terms_b
    assert "BooleanModifier" in terms_a
    assert "修改器" in terms_a
    assert "noisy_low_conf" not in terms_a


def test_budget_truncation_for_asr_and_prompt_block():
    ctx = ContextTerms()
    many_controls = [{"action": f"点击「高级功能控件{i:02d}」"} for i in range(40)]
    ctx.apply_event("imported", {"title": "SolidWorks 装配教程"})
    ctx.apply_event("steps_done", many_controls)

    asr_list = ctx.asr_terms(max_terms=8, max_chars=50)
    assert len(asr_list) <= 8
    assert len("、".join(asr_list)) <= 50

    block = ctx.prompt_block(max_chars=120)
    assert len(block) <= 120
    assert "转写可能有误，以画面文字为准" in block
    assert "SolidWorks" in block

    block_from_cfg = ctx.prompt_block(config={"CONTEXT_TERMS_MAX_CHARS": "95"})
    assert len(block_from_cfg) <= 95


def test_clean_filters_echoed_injected_terms():
    injected = ["Blender", "BooleanModifier", "Extrude"]
    raw = [
        {"start": 0.0, "end": 1.0, "text": "术语：Blender、BooleanModifier、Extrude。"},
        {"start": 1.0, "end": 2.0, "text": "Blender BooleanModifier Extrude"},
        {"start": 2.0, "end": 4.0, "text": "接下来我们在 Blender 里给模型添加 BooleanModifier"},
    ]
    cleaned = asr.clean(raw, injected_terms=injected)
    assert [s.text for s in cleaned] == ["接下来我们在 Blender 里给模型添加 BooleanModifier"]


def test_post_correction_preserves_original_and_roundtrips_transcript():
    ctx = ContextTerms()
    ctx.apply_event("screentext", [{"text": "BooleanModifier Extrude", "confidence": 0.98}])
    segs = [
        Segment(0.0, 3.0, "先添加一个 boolean modifier 再执行 extrude"),
        Segment(3.0, 5.0, "这一句没有需要替换的英文词"),
    ]
    changed = correct_segments(segs, ctx)
    assert changed == 1
    assert segs[0].text == "先添加一个 BooleanModifier 再执行 Extrude"
    assert segs[0].original_text == "先添加一个 boolean modifier 再执行 extrude"
    assert len(segs[0].corrections) == 2
    assert segs[1].original_text is None
    assert "original_text" not in segs[1].as_dict()

    tr = Transcript("done", "已转写 2 句", segs)
    restored = Transcript.from_dict(tr.as_dict())
    assert restored.segments[0].text == segs[0].text
    assert restored.segments[0].original_text == segs[0].original_text
    assert len(restored.segments[0].corrections) == 2
    assert restored.segments[1].original_text is None


def test_legacy_session_without_context_terms_loads_empty(tmp_path):
    store = SessionStore(tmp_path / "sessions.db")
    video = ResolvedVideo(
        platform="bilibili",
        video_id="BV1test",
        title="旧会话测试",
        duration=60.0,
        canonical_url="https://example.com/BV1test",
        streams=[],
    )
    job = FrameJob("legacy1", video, None, tmp_path / "legacy1", count=0)
    store.create(job, "https://example.com", "", "local")

    loaded = store.restore("legacy1", None, tmp_path)
    assert loaded is not None
    assert loaded.context_terms is not None
    assert loaded.context_terms.empty()

    loaded.context_terms.apply_event("imported", {"title": "Blender 教程", "description": "Ctrl+A"})
    store.save_context_terms(loaded)
    reloaded = store.restore("legacy1", None, tmp_path)
    assert reloaded.context_terms.software == "Blender"
    assert "Ctrl+A" in reloaded.context_terms.shortcuts


def test_asr_adapters_pass_context_terms_or_skip_silently(tmp_path, monkeypatch):
    wav_path = _write_wav(tmp_path / "clip.wav", 1.5)
    terms = ["Blender", "Extrude"]

    # 1. Whisper prompt builder includes bounded terms
    prompt = asr.build_whisper_prompt("zh", terms)
    assert prompt is not None and "Blender" in prompt and "Extrude" in prompt
    assert len(prompt) <= 160

    # 2. qwen-cloud passes corpus text in parameters.asr_options
    qwen_bodies: list[dict] = []

    def qwen_handler(request: httpx.Request) -> httpx.Response:
        qwen_bodies.append(json.loads(request.content.decode()))
        sse = (
            'data: {"output":{"choices":[{"finish_reason":"stop","message":{"content":[{"text":"hello"}]}}],'
            '"audio_info":{"sentences":[{"begin_time":0,"end_time":1000,"text":"hello"}]}}}\n\n'
        )
        return httpx.Response(200, text=sse, headers={"content-type": "text/event-stream"})

    asyncio.run(
        qwen_asr.transcribe(
            wav_path,
            config={"QWEN_ASR_API_KEY": "k", "ASR_LANGUAGE": "zh"},
            transport=httpx.MockTransport(qwen_handler),
            context_terms=terms,
        )
    )
    assert qwen_bodies[0]["parameters"]["asr_options"]["corpus"]["text"] == "Blender、Extrude"

    # 3. groq passes prompt form field
    groq_bodies: list[bytes] = []

    def groq_handler(request: httpx.Request) -> httpx.Response:
        groq_bodies.append(request.content)
        return httpx.Response(200, json={"segments": [{"start": 0.0, "end": 1.0, "text": "hello"}]})

    asyncio.run(
        groq_asr.transcribe(
            wav_path,
            config={"GROQ_ASR_API_KEY": "k", "ASR_LANGUAGE": "zh"},
            transport=httpx.MockTransport(groq_handler),
            context_terms=terms,
        )
    )
    assert "Blender、Extrude".encode("utf-8") in groq_bodies[0]

    # 4. paraformer silently skips when PARAFORMER_VOCABULARY_ID is unset, passes when set
    posted_params: list[dict] = []

    class FakeClient:
        async def post(self, url, **_kw):
            if "tasks/" in url:
                return SimpleNamespace(status_code=200, json=lambda: {"output": {"task_status": "SUCCEEDED", "results": [{"subtask_status": "SUCCEEDED", "transcription_url": "http://x"}]}})
            posted_params.append(_kw["json"]["parameters"])
            return SimpleNamespace(status_code=200, json=lambda: {"output": {"task_id": "t1"}}, text="")

    fake_plain = SimpleNamespace(get=lambda _u, **_kw: asyncio.sleep(0, result=SimpleNamespace(json=lambda: {"transcripts": []})))
    token = paraformer._PLAIN_HTTP.set(fake_plain)
    try:
        asyncio.run(paraformer._transcribe(FakeClient(), "oss://a", "m", vocabulary_id=""))
        asyncio.run(paraformer._transcribe(FakeClient(), "oss://a", "m", vocabulary_id="vocab-123"))
    finally:
        paraformer._PLAIN_HTTP.reset(token)
    assert "vocabulary_id" not in posted_params[0]
    assert posted_params[1]["vocabulary_id"] == "vocab-123"

    # 5. qwen_local merges context_terms into local context
    captured_context: list[str] = []
    monkeypatch.setattr(qwen_local, "_configuration", lambda _cfg: ("mlx", "asr", "align"))
    monkeypatch.setattr(qwen_local, "_blocks", lambda _p: [(0.0, np.ones(RATE, dtype=np.float32))])
    monkeypatch.setattr(
        qwen_local,
        "_recognizer",
        lambda *_a: (lambda _s, _l, ctx: (captured_context.append(ctx) or "ok", [SimpleNamespace(text="ok", start_time=0.0, end_time=0.5)])),
    )
    asyncio.run(qwen_local.transcribe(wav_path, config={"QWEN_LOCAL_CONTEXT": "基础提示"}, context_terms=terms))
    assert captured_context == ["基础提示 Blender、Extrude"]


def test_imported_payload_collects_title_description_and_tags():
    video = SimpleNamespace(title="Blender 教程", description="按 Ctrl+B 倒角", extra={"tags": ["3D", "建模", "  "]})
    payload = imported_payload(video)
    assert payload == {"title": "Blender 教程", "description": "按 Ctrl+B 倒角", "tags": ["3D", "建模"]}


def test_new_frame_job_owns_empty_context_terms(tmp_path):
    video = ResolvedVideo(
        platform="bilibili",
        video_id="BVfresh",
        title="新会话测试",
        duration=30.0,
        canonical_url="https://example.com/BVfresh",
        streams=[],
    )
    job = FrameJob("fresh1", video, None, tmp_path / "fresh1", count=0)
    assert job.context_terms is not None
    assert job.context_terms.empty()


def test_events_wired_through_app_persist_and_roundtrip(tmp_path, monkeypatch):
    import app as app_module

    store = SessionStore(tmp_path / "sessions.db")
    monkeypatch.setattr(app_module, "store", store)
    video = ResolvedVideo(
        platform="bilibili",
        video_id="BVmerge",
        title="Blender 教程",
        duration=60.0,
        canonical_url="https://example.com/BVmerge",
        streams=[],
        description="按 Ctrl+B 倒角",
    )
    job = FrameJob("merge1", video, None, tmp_path / "merge1", count=0)
    store.create(job, "https://example.com/BVmerge", "", "local")

    # imported stage (what import_routes.seed_context does)
    assert job.context_terms.apply_event("imported", imported_payload(video)) is True
    store.save_context_terms(job)
    # screentext stage (what app.read_screen's finally does)
    assert job.context_terms.apply_event("screentext", [{"text": "BooleanModifier", "confidence": 0.97}]) is True
    store.save_context_terms(job)
    # steps_done stage (what app.learn_steps does)
    app_module.learn_steps(job, {"status": "done", "steps": [{"action": "点击「修改器」里的「Extrude」"}]})

    loaded = store.restore("merge1", None, tmp_path)
    assert loaded is not None
    assert loaded.context_terms.software == "Blender"
    assert "Ctrl+B" in loaded.context_terms.shortcuts
    names = {t.text for t in loaded.context_terms.terms}
    assert "BooleanModifier" in names
    assert "Extrude" in names


def test_steps_messages_includes_context_terms_block():
    ctx = ContextTerms()
    ctx.apply_event("imported", {"title": "Excel 数据验证教程"})
    ctx.apply_event("steps_done", [{"action": "点「数据」选项卡里的「数据验证」"}])
    msgs = steps.messages("Excel 教程", ["00:05 | 说：点击数据验证"], 60.0, context_terms=ctx)
    assert "【教程上下文术语】" in msgs[0]["content"]
    assert "数据验证" in msgs[0]["content"]
    assert "转写可能有误，以画面文字为准" in msgs[0]["content"]
