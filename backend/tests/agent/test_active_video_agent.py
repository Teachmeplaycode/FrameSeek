"""Comprehensive unit & integration tests for Sequential Incremental Memory,
ReViSe POHUR Belief Tracking & Confidence-Gated Early Stopping,
OmniAgent Duration-Adaptive Turn Budgets & Strict Distill-Before-Purge Frame Eviction,
Interactive Playback & Perception Calibration Tools, and Two-Stage Full-Video Review.
"""
from __future__ import annotations

import asyncio
import json
from contextlib import aclosing
from pathlib import Path
from types import SimpleNamespace

import cv2
import httpx
import numpy as np
import pytest

from modules.agent.active_run import (
    TransientVisualTurn,
    _build_blind_full_review_messages,
    compute_adaptive_budgets,
    evict_transient_frames,
    extract_choice,
    sanitize_live_cot,
    split_cot_and_answer,
)
from modules.agent.active_tools import ActiveVideoTools
from modules.agent.evidence import with_evidence
from modules.agent.run import TOOL_MARKUP, image_message, run_agent
from modules.agent.state import VideoAgentState, requires_full_video_pass, span_iou
from modules.agent.tools import AgentTools
from modules.frames import FrameJob, GrabResult, cuts, instruments
from modules.frames import replay as slowmo
from modules.frames.job import coarse_first, sequential_first, use_sequential_sampling
from modules.llm import ChatClient, LLMConfig
from modules.llm.vision import VisionRouter
from modules.screentext import ScreenText, ocr
from modules.screentext.merge import Caption as ScreenSeg
from modules.transcript import Transcript
from modules.transcript.asr import Segment as SpeechSeg
from modules.video_source import ResolvedVideo, Stream


def _write_test_jpg(path: Path, color=(40, 120, 220), size=(360, 640)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = np.full((size[0], size[1], 3), color, dtype=np.uint8)
    cv2.rectangle(img, (120, 80), (300, 220), (255, 255, 255), -1)
    cv2.imwrite(str(path), img)


def make_video_job(tmp_path: Path, duration: float = 9.0, n_slots: int = 6) -> FrameJob:
    video = ResolvedVideo(
        "local", "vid01", "local://vid01", "动作与教程测试视频", duration,
        [Stream(str(tmp_path / "source.mp4"), {}, "local-file")],
        description="用于验证顺序增量观看与全片复习对照的测试样本",
    )
    job = FrameJob("job_active", video, None, tmp_path / "job", count=n_slots)
    for slot in job.slots:
        slot.status = "ok"
        _write_test_jpg(job.frame_path(slot.index), color=(30 + slot.index * 20, 100, 180))
    job.transcript = Transcript(status="done", segments=[
        SpeechSeg(0.5, 2.5, "第一步先打开修改器面板"),
        SpeechSeg(3.5, 5.8, "第二步连续按三次细分按钮"),
        SpeechSeg(6.5, 8.8, "最后点击应用完成建模"),
    ])
    job.screentext = ScreenText(status="done", segments=[
        ScreenSeg(0.8, 2.2, "添加修改器", "top"),
        ScreenSeg(6.8, 8.5, "已应用修改器", "bottom"),
    ])
    return job


def sse_body(*chunks) -> str:
    lines = [f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks]
    return "".join(lines) + "data: [DONE]\n\n"


def tool_call_sse(call_id: str, name: str, args: dict, content: str = "", prompt_tokens: int = 200) -> str:
    return sse_body(
        {"choices": [{"delta": {"content": content}}]} if content else {"choices": [{"delta": {}}]},
        {"choices": [{"delta": {
            "tool_calls": [{"index": 0, "id": call_id, "type": "function",
                            "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}],
        }, "finish_reason": "tool_calls"}]},
        {"choices": [], "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 25}},
    )


def text_sse(text: str, prompt_tokens: int = 220) -> str:
    return sse_body(
        {"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]},
        {"choices": [], "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 30}},
    )


def collect(gen):
    async def _go():
        return [ev async for ev in gen]
    return asyncio.run(_go())


# ── 1. Chronological Frame Sampling (`frames/job.py`) ────────────────────────────────────

def test_chronological_frame_sampling_order(tmp_path: Path, monkeypatch):
    sampled_times: list[float] = []

    async def record_grab(stream, t, out, timeout=40, width=640):
        sampled_times.append(t)
        _write_test_jpg(out)
        return GrabResult(True)

    video = ResolvedVideo(
        "local", "vid_seq", "local://vid_seq", "顺序抽帧测试", 24.0,
        [Stream(str(tmp_path / "src.mp4"), {}, "local-file")],
    )
    job = FrameJob("job_seq", video, None, tmp_path / "seq_job", count=12, concurrency=1, grab=record_grab)

    assert sequential_first(job.slots) == list(range(12))
    assert coarse_first(12, first=4) != list(range(12))

    monkeypatch.setenv("AGENT_MODE", "classic")
    monkeypatch.delenv("FRAME_SAMPLING_ORDER", raising=False)
    assert use_sequential_sampling() is False

    monkeypatch.setenv("AGENT_MODE", "two_stage")
    assert use_sequential_sampling() is True

    asyncio.run(job.run())
    assert sampled_times == sorted(sampled_times)
    started_ev = next(e for e in job.events if e["type"] == "started")
    assert started_ev["order"] == "sequential"


# ── 2. State Machine, Anti-Anchoring Sanitizer & Live CoT Sanitizer ──────────────────────

def test_state_monotonic_memory_and_anti_anchoring():
    state = VideoAgentState(video_id="v1", video_duration=12.0)
    state.append_memory(0.0, 4.0, "右手拿起猕猴桃片移至右眼前；因此答案选 B", confidence=0.9, source_tool="step_forward")
    assert "答案" not in state.memory_chain[0].observation
    assert "选 B" not in state.memory_chain[0].observation
    assert "猕猴桃片" in state.memory_chain[0].observation

    # Non-monotonic step_forward and fast_forward are both rejected
    with pytest.raises(ValueError, match="monotonic"):
        state.append_memory(1.0, 3.0, "倒退的非法推进", source_tool="step_forward")
    with pytest.raises(ValueError, match="monotonic"):
        state.append_memory(2.0, 5.0, "倒退的非法快进", source_tool="fast_forward")

    # Monotonic fast_forward after step_forward succeeds; rewind/save_evidence inserts chronologically
    state.append_memory(4.0, 8.0, "快进略过中间等待段", source_tool="fast_forward")
    state.append_memory(2.0, 3.5, "慢放确认果片在右眼前停留了 1 秒", source_tool="save_evidence")
    starts = [n.start_sec for n in state.memory_chain]
    assert starts == sorted(starts)

    state.update_impression("前半段举到眼前，后半段放进碗里，倾向于选 A")
    assert "选 A" not in state.global_impression

    # Stage 2A blind timeline MUST NOT leak global_impression or stage1_draft_answer
    state.stage1_draft_answer = "初版结论：选 A"
    blind_sheet = state.format_blind_timeline()
    assert "初版结论" not in blind_sheet
    assert state.global_impression not in blind_sheet
    assert "00:02.00–00:03.50" in blind_sheet

    # Live CoT sanitizer strips premature answer lines and leaked tool tags
    dirty_cot = "前两秒先打开了修改器菜单\n答案：C\n<｜DSML｜function_calls>foo"
    clean_cot = sanitize_live_cot(dirty_cot, TOOL_MARKUP)
    assert "打开了修改器菜单" in clean_cot
    assert "答案" not in clean_cot
    assert "DSML" not in clean_cot


def test_pohur_uncertainty_tracking_seen_spans_and_early_stop_guards():
    state = VideoAgentState(video_id="v_pohur", video_duration=30.0, cursor_sec=6.0, watched_until_sec=6.0)

    # `P` merges contiguous/overlapping visual intervals, while `fast_forward` does NOT mark skipped stretches seen
    state.append_memory(0.0, 3.0, "打开 Blender 修改器菜单", source_tool="step_forward")
    state.append_memory(3.0, 6.0, "添加细分曲面修改器", source_tool="step_forward")
    state.record_seen_span(2.2, 4.5)
    state.append_memory(6.0, 18.0, "快进略过中间渲染等待", source_tool="fast_forward")
    assert state.seen_spans == [(0.0, 6.0)]

    # `U` tracks open uncertainties and never leaks into Stage 2A blind timeline
    state.update_uncertainties(["尚未看清 Levels 参数具体数值；因此选 B", "尚未确认是否开启平滑着色"])
    assert len(state.open_uncertainties) == 2
    assert "选 B" not in state.open_uncertainties[0]
    assert state.open_uncertainties[0] not in state.format_blind_timeline()

    # Early stop is blocked while `U` is non-empty or no high-confidence evidence exists
    ok, why = state.can_early_stop("面板里的 Levels 参数设成了多少？")
    assert ok is False and "盲点 U" in why

    state.resolve_uncertainty("Levels 参数")
    assert len(state.open_uncertainties) == 1
    assert len(state.resolved_uncertainties) == 1

    state.resolve_uncertainty("全部")
    assert state.open_uncertainties == []

    # Still blocked until `evidence_pool` has a high-confidence (`>= 0.85`) EvidenceRecord
    ok, why = state.can_early_stop("面板里的 Levels 参数设成了多少？")
    assert ok is False and "证据池" in why

    state.add_evidence(3.2, 4.0, "定格确认细分曲面 Levels 参数为 3", confidence=0.92, attach_visual=False)

    # Global/counting/ordering/ending queries MUST still refuse early stop!
    assert requires_full_video_pass("细分按钮一共按了几次？") is True
    assert requires_full_video_pass("请按先后顺序总结所有步骤") is True
    assert state.can_early_stop("细分按钮一共按了几次？")[0] is False

    # Localized query with cleared `U` + high-confidence evidence succeeds!
    ok, why = state.can_early_stop("面板里的 Levels 参数设成了多少？")
    assert ok is True and "EV01" in why


def test_omniagent_adaptive_step_budget_scaling(monkeypatch):
    monkeypatch.delenv("ACTIVE_MAX_ROUNDS", raising=False)
    monkeypatch.delenv("ACTIVE_MAX_INSPECT", raising=False)
    monkeypatch.setenv("ACTIVE_DYNAMIC_STEPS", "on")

    short_rounds, short_inspect, _, is_dyn = compute_adaptive_budgets(6.0)
    mid_rounds, mid_inspect, _, _ = compute_adaptive_budgets(180.0)
    long_rounds, long_inspect, _, _ = compute_adaptive_budgets(600.0)
    hour_rounds, hour_inspect, _, _ = compute_adaptive_budgets(3600.0)

    assert is_dyn is True
    assert short_rounds == 8 and short_inspect == 8
    assert short_rounds < mid_rounds < long_rounds <= hour_rounds == 32
    assert long_inspect >= 12 and hour_inspect == 14

    # Explicit override disables dynamic calculation cleanly
    monkeypatch.setenv("ACTIVE_MAX_ROUNDS", "11")
    r_override, _, _, is_dyn_override = compute_adaptive_budgets(600.0)
    assert r_override == 11 and is_dyn_override is False


def test_omniagent_strict_distill_before_purge_eviction(tmp_path: Path):
    f1, f2, f3, f4 = [tmp_path / f"f{i}.jpg" for i in range(1, 5)]
    for p in (f1, f2, f3, f4):
        _write_test_jpg(p)

    # Legacy 2-tuple behavior remains backward-compatible
    legacy_msgs = [
        {"role": "system", "content": "sys"},
        image_message([("帧 1", f1)]),
        {"role": "assistant", "content": "继续"},
        image_message([("帧 2", f2)]),
    ]
    evict_transient_frames(legacy_msgs, [(1, "00:00-00:03"), (3, "00:03-00:06")], keep_recent=1)
    assert isinstance(legacy_msgs[1]["content"], str)
    assert isinstance(legacy_msgs[3]["content"], list)

    # Strict Distill-Before-Purge with `TransientVisualTurn` + `VideoAgentState`
    state = VideoAgentState(video_id="v_ota", video_duration=20.0)
    msgs = [
        {"role": "system", "content": "sys"},
        image_message([("窗口 1", f1)]),   # idx 1: [0.0, 3.0], NOT YET distilled!
        {"role": "assistant", "content": "先暂停细看 1.5s"},
        image_message([("暂停帧", f2)]),   # idx 3: [1.5, 1.5], latest
    ]
    turns = [
        TransientVisualTurn(msg_idx=1, label="00:00-00:03", start_sec=0.0, end_sec=3.0, kind="step", distilled=False),
        TransientVisualTurn(msg_idx=3, label="定格 00:01.50", start_sec=1.5, end_sec=1.5, kind="inspect", distilled=False),
    ]

    # Because [0.0, 3.0] has NOT been distilled into `memory_chain` or `evidence_pool`, it MUST NOT be evicted!
    evicted_n = evict_transient_frames(msgs, turns, state=state, keep_recent=1, max_uncommitted=3)
    assert evicted_n == 0
    assert isinstance(msgs[1]["content"], list) and turns[0].evicted is False

    # Once [0.0, 3.0] observation `O` is committed into `memory_chain`, Distill-Before-Purge evicts idx 1 cleanly
    state.append_memory(0.0, 3.0, "前 3 秒打开右侧属性面板", source_tool="step_forward")
    evicted_n = evict_transient_frames(msgs, turns, state=state, keep_recent=1, max_uncommitted=3)
    assert evicted_n == 1
    assert isinstance(msgs[1]["content"], str) and turns[0].evicted is True
    assert isinstance(msgs[3]["content"], list)  # latest percept kept!

    # Overflow safety valve (`max_uncommitted=1`): if two new uncommitted inspect turns pile up, oldest auto-distills
    msgs.append(image_message([("放大 1", f3)]))  # idx 4
    turns.append(TransientVisualTurn(msg_idx=4, label="放大 00:04.20", start_sec=4.2, end_sec=4.2, kind="inspect"))
    evicted_overflow = evict_transient_frames(msgs, turns, state=state, keep_recent=1, max_uncommitted=1)
    assert evicted_overflow == 1
    assert turns[1].evicted is True
    assert any(n.source_tool == "auto_distill" for n in state.memory_chain)


def test_tool_budget_iou_dedup_and_stagnation():
    state = VideoAgentState(video_id="v1", video_duration=20.0)
    state.budget.max_inspect_calls = 4

    assert span_iou(2.0, 6.0, 2.5, 5.5) >= 0.70
    assert state.budget.check_inspect("rewind_and_slowmo", 2.0, 6.0, fps=6.0) is None
    state.budget.record_inspect("rewind_and_slowmo", 2.0, 6.0, fps=6.0, summary="6fps 慢放")

    dup_err = state.budget.check_inspect("rewind_and_slowmo", 2.2, 5.8, fps=6.0)
    assert dup_err is not None and "高度重叠" in dup_err

    assert state.budget.check_inspect("rewind_and_slowmo", 2.2, 5.8, fps=12.0) is None
    state.budget.record_inspect("rewind_and_slowmo", 2.2, 5.8, fps=12.0, summary="12fps 加密慢放")

    assert state.budget.needs_forced_advance(cursor_sec=6.0, duration=20.0) is True
    state.budget.record_step()
    assert state.budget.needs_forced_advance(cursor_sec=10.0, duration=20.0) is False


# ── 3. Perception Calibration Sample-Size Gating ─────────────────────────────────────────

def test_calibration_sample_size_gating(tmp_path: Path, monkeypatch):
    cal_file = tmp_path / "calibration.json"
    cal_file.write_text(json.dumps({
        "camera": {
            "agreement": 0.54,
            "readings": {
                "shake": {"n": 4, "truth": {"in": 0.75, "shake": 0.25}},
                "left": {"n": 15, "truth": {"left": 0.67, "in": 0.20}},
            },
        },
        "count": {
            "n": 20,
            "ratio_median": 0.58,
            "ratio_q1": 0.46,
            "ratio_q3": 2.12,
            "pick_with_median": 0.42,
            "chance": 0.25,
        },
    }, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setenv("CALIBRATION_FILE", str(cal_file))

    low_cam = instruments.camera_note("轻微晃动")
    assert "低于可靠统计门槛" in low_cam and "75%" not in low_cam

    ok_cam = instruments.camera_note("镜头向左平移")
    assert "在 15 道出现过这种读数的练习题里" in ok_cam and "向左 67%" in ok_cam

    low_cnt_note, est = instruments.count_note(6)
    assert est == 3 and "低于门槛" in low_cnt_note and "2.12" not in low_cnt_note


# ── 4. Interactive Playback Tools (`step_forward`, `pause_at`, `fast_forward`, `crop_and_zoom`, `save_evidence`)

def test_active_tools_pause_fast_forward_causal_guard_and_evidence(tmp_path: Path, monkeypatch):
    job = make_video_job(tmp_path, duration=12.0, n_slots=8)
    cuts.save(job.root, "done", [4.2, 7.5])
    state = VideoAgentState(video_id=job.id, video_duration=12.0)

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out, size=(720, 1280))
        return GrabResult(True)

    monkeypatch.setattr(ocr, "available", lambda: True)
    monkeypatch.setattr(
        ocr,
        "recognize",
        lambda path: [SimpleNamespace(text="细分曲面 Levels: 3", confidence=0.96, x=0.62, y=0.24, w=0.25, h=0.08)],
    )

    base = AgentTools(job, grab=fake_grab)
    active = ActiveVideoTools(base, state, allow_unwatched=False)

    async def scenario():
        r1 = await active.step_forward(duration=3.0, uncertainties=["待确认细分参数"])
        assert not r1.error and state.cursor_sec == 3.0
        assert "第一步先打开修改器面板" in r1.text
        assert "最后点击应用完成建模" not in r1.text
        assert state.open_uncertainties == ["待确认细分参数"]

        future_pause = await active.pause_at(timestamp=8.0)
        assert future_pause.error and "禁止直接跳看尚未播放的未来细节" in future_pause.text

        peek = await active.rewind_and_slowmo(start_sec=6.0, end_sec=8.0, fps=8.0)
        assert peek.error and "禁止直接跳看尚未播放的未来细节" in peek.text

        paused = await active.pause_at(
            timestamp=2.0, run_ocr=True, observation="定格核对修改器面板参数", target_uncertainty="待确认细分参数"
        )
        assert not paused.error and len(paused.images) == 1
        assert "细分曲面 Levels: 3" in paused.text
        assert paused.data["frames"][0].startswith(f"/api/link-jobs/{job.id}/extra/")

        dup_pause = await active.pause_at(timestamp=2.0, run_ocr=True)
        assert dup_pause.error and "高度重叠" in dup_pause.text

        zoom = await active.crop_and_zoom(timestamp=1.5, bbox=[200, 150, 600, 550])
        assert not zoom.error and len(zoom.images) == 1
        assert zoom.images[0][1].is_file()
        assert zoom.data["frames"][0].startswith(f"/api/link-jobs/{job.id}/crops/")

        saved = await active.save_evidence(
            start_sec=1.5, end_sec=2.2, note="右上角菜单为细分曲面 Levels: 3，答案：A",
            resolved_uncertainty="待确认细分参数",
        )
        assert not saved.error and len(state.evidence_pool) == 1
        assert "答案" not in state.evidence_pool[0].note
        assert state.evidence_pool[0].calibration is not None
        assert state.open_uncertainties == []

        bad_ff = await active.fast_forward(to_sec=2.0)
        assert bad_ff.error and "必须大于当前游标" in bad_ff.text

        ff = await active.fast_forward(
            to_sec=8.5,
            reason="跳过中间重复等待画面直达应用阶段",
            observation="前 3 秒已打开修改器面板",
            impression="已完成修改器参数核对，准备看结尾应用步骤",
        )
        assert not ff.error and state.cursor_sec == 8.5
        assert "2 处镜头切换" in ff.text
        assert "第二步连续按三次细分按钮" in ff.text
        assert any(n.source_tool == "fast_forward" for n in state.memory_chain)
        # Skipped stretch [3.0, 8.5) was NOT added to visually inspected `seen_spans`!
        assert state.seen_spans == [(0.0, 3.0), (8.5, 8.5)]

    asyncio.run(scenario())


@pytest.mark.parametrize("cached_by", ["earlier_pause", "legacy", "concurrent_pause"])
def test_crop_reuses_hd_frame_on_disk(tmp_path, monkeypatch, cached_by):
    job = make_video_job(tmp_path)
    state = VideoAgentState(video_id=job.id, video_duration=9, cursor_sec=3, watched_until_sec=3)
    base = AgentTools(job)
    active = ActiveVideoTools(base, state)
    reads = []

    async def sharp(timestamp, out, width):
        reads.append(out)
        await asyncio.sleep(0)
        _write_test_jpg(out)
        return True

    monkeypatch.setattr(base, "sharp", sharp)

    async def scenario():
        if cached_by == "concurrent_pause":
            other_state = VideoAgentState(video_id=job.id, video_duration=9, cursor_sec=3, watched_until_sec=3)
            other = ActiveVideoTools(base, other_state)
            paused, crop = await asyncio.gather(
                active.pause_at(timestamp=2), other.crop_and_zoom(timestamp=2, bbox=[0.2, 0.1, 0.7, 0.8]),
            )
            assert not paused.error
        elif cached_by == "legacy":
            _write_test_jpg(job.root / "detail" / "zoomsrc-000002000.jpg")
            crop = await active.crop_and_zoom(timestamp=2, bbox=[0.2, 0.1, 0.7, 0.8])
        else:
            paused = await active.pause_at(timestamp=2)
            assert not paused.error
            crop = await active.crop_and_zoom(timestamp=2, bbox=[0.2, 0.1, 0.7, 0.8])
        assert not crop.error and crop.images[0][1].is_file()

    asyncio.run(scenario())
    assert reads == ([] if cached_by == "legacy" else [job.root / "extra" / "00000200-hd.jpg"])


def test_pause_fallback_reports_the_cached_frame_timestamp(tmp_path: Path, monkeypatch):
    job = make_video_job(tmp_path, duration=12.0, n_slots=4)
    for slot, time in zip(job.slots, (1.0, 3.0, 6.0, 11.0)):
        slot.time = time
    state = VideoAgentState(video_id=job.id, video_duration=12.0, cursor_sec=9.0, watched_until_sec=9.0)
    base = AgentTools(job)

    async def no_source(*args):
        return False

    monkeypatch.setattr(base, "sharp", no_source)
    monkeypatch.setattr(base, "_grab_at", no_source)
    active = ActiveVideoTools(base, state)
    result = asyncio.run(active.pause_at(timestamp=8, observation="00:08 切换后的菜单"))

    assert not result.error
    assert result.data["requested_timestamp"] == 8
    assert result.data["timestamp"] == result.data["start"] == result.data["end"] == 6
    assert "缓存关键帧" in result.text and "00:06" in result.images[0][0]
    assert state.seen_spans == [(6, 6)]
    assert not state.memory_chain


def test_blind_review_retains_late_speech_and_screen_evidence(tmp_path: Path):
    job = make_video_job(tmp_path, duration=110.0, n_slots=6)
    speech = [SpeechSeg(i, i + .5, ("语音" * 142) + f" {i}") for i in range(100)]
    screen = [ScreenSeg(i, i + .5, ("画面字" * 94) + f" {i}", "top") for i in range(100)]
    speech.append(SpeechSeg(100, 102, "末尾语音纠正"))
    screen.append(ScreenSeg(103, 104, "末尾画面参数", "top"))
    job.transcript = Transcript(status="done", segments=speech)
    job.screentext = ScreenText(status="done", segments=screen)
    state = VideoAgentState(video_id=job.id, video_duration=110.0)

    messages, _, _ = _build_blind_full_review_messages(job, state, "总结", attachments=[])
    content = json.dumps(messages, ensure_ascii=False)
    assert "末尾语音纠正" in content and "末尾画面参数" in content
    assert content.count("按时间均匀摘取") >= 2


def test_normal_sequential_exit_continues_a_truncated_answer(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    job = make_video_job(tmp_path, duration=2, n_slots=4)
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            return httpx.Response(200, text=sse_body(
                {"choices": [{"delta": {"content": "先打开修改器"}, "finish_reason": "length"}]},
            ))
        assert len(requests) == 2
        return httpx.Response(200, text=text_sse("，再调整参数。"))

    client = ChatClient(LLMConfig("mock://llm", "test-vlm", "sk-test"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "视频讲了什么？", web=False, papers=False))
    assert events[-1]["type"] == "run.completed"
    assert "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta") == "先打开修改器，再调整参数。"
    assert "截断" in requests[-1]["messages"][-1]["content"]


def test_sequential_global_answer_reports_skipped_coverage(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    job = make_video_job(tmp_path, duration=30, n_slots=12)
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            return httpx.Response(200, text=tool_call_sse("tail", "fast_forward", {"to_sec": 30.0}))
        assert len(requests) == 2
        return httpx.Response(200, text=text_sse("点击了三次。"))

    client = ChatClient(LLMConfig("mock://llm", "test-vlm", "sk-test"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "整个视频中点击按钮的总次数是多少？", web=False, papers=False))
    assert events[-1]["type"] == "run.completed"
    answer = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert "尚未核实" in answer and answer.endswith("点击了三次。")
    assert "尚未核实" in json.dumps(requests[-1], ensure_ascii=False)


# ── 5. End-to-End Two-Stage Holistic Review, POHUR Early Stop & Conflict Tie-Breaker ─────

@pytest.mark.parametrize("mode", ["sequential", "two_stage"])
def test_active_split_vision_progress_precedes_grounded_observation(tmp_path: Path, monkeypatch, mode):
    monkeypatch.setenv("AGENT_MODE", mode)
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_video_job(tmp_path, duration=9.0, n_slots=12)
    requests = []

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out, color=(int(t * 20), 55, 77))
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)

    def vision_response(request):
        messages = json.loads(request.content)["messages"]
        count = sum(part["type"] == "image_url" for part in messages[0]["content"])
        text = json.dumps(["修改器面板。"] * count, ensure_ascii=False) if count > 1 else "修改器面板。"
        return httpx.Response(200, text=text_sse(text))

    def text_response(request):
        body = json.loads(request.content)
        assert "data:image" not in json.dumps(body)
        requests.append(body)
        if len(requests) == 1:
            return httpx.Response(200, text=tool_call_sse(
                "f1", "fast_forward", {"to_sec": 9, "observation": "[画面 00:01] 出现修改器面板。"},
                content="<analysis>仅作为内部记录</analysis>过早猜测的结果。",
            ))
        return httpx.Response(200, text=text_sse("<analysis>仅作为内部记录</analysis>最终结论。\n答案：A"))

    text = ChatClient(LLMConfig("mock://text", "test-text", "sk-test"), transport=httpx.MockTransport(text_response))
    vision = ChatClient(LLMConfig("mock://vision", "test-vision", "sk-test"),
                        transport=httpx.MockTransport(vision_response))
    events = collect(run_agent(job, VisionRouter(text, vision), "片头打开什么面板？", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    assert len(requests) == (3 if mode == "two_stage" else 2)
    progress = [i for i, event in enumerate(events) if event.get("tool_name") == "vision.describe"]
    observations = [i for i, event in enumerate(events) if event["type"] == "assistant.observation.delta"]
    final_index = next(i for i, event in enumerate(events) if event["type"] == "assistant.message.delta")
    assert progress and observations and progress[0] < observations[0] < final_index
    assert "出现修改器面板" in events[observations[0]]["delta"]
    assert "仅作为内部记录" not in json.dumps(events, ensure_ascii=False)
    assert "过早猜测的结果" not in json.dumps(events, ensure_ascii=False)
    if mode == "two_stage":
        assert any(events[i]["call_id"] == "stage2a-vision" for i in progress)


@pytest.mark.parametrize("opening_has_frames", [True, False])
def test_observation_frames_belong_to_the_committed_window(tmp_path, monkeypatch, opening_has_frames):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_video_job(tmp_path, duration=12, n_slots=12)

    if not opening_has_frames:
        for slot in job.slots[:4]:
            slot.status = "missing"

        async def no_source(*_):
            return False

        monkeypatch.setattr(AgentTools, "_grab_at", no_source)
        monkeypatch.setattr(AgentTools, "_refresh", no_source)

    responses = iter([
        tool_call_sse("next", "step_forward", {"duration": 4, "observation": "[画面 00:01] 打开修改器面板。"}),
        tool_call_sse("last", "step_forward", {"duration": 4, "observation": "[画面 00:06] 切换至属性区选择细分。"}),
        text_sse("教程先打开面板，再选择细分。"),
    ])
    client = ChatClient(LLMConfig("mock://text", "test-text", "sk-test"),
                        transport=httpx.MockTransport(lambda _: httpx.Response(200, text=next(responses))))
    events = collect(with_evidence(run_agent(job, client, "总结这个视频的内容", web=False, papers=False), job))
    observations = [event for event in events if event["type"] == "assistant.observation.completed"]
    assert events[-1]["type"] == "run.completed"
    assert len(observations) == 2 and all("evidence" in event for event in observations)

    def ref(index):
        return {"src": f"/api/link-jobs/{job.id}/frames/{index}.jpg", "time": job.slots[index].time}

    if opening_has_frames:
        assert observations[0]["frames"] == [ref(0), ref(3)]
    else:
        assert "frames" not in observations[0]
    assert observations[1]["frames"] == [ref(4), ref(7)]


def test_observation_does_not_use_new_frames_from_the_same_model_turn(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_video_job(tmp_path, duration=12, n_slots=12)
    calls = []
    for i, observation in enumerate(("[画面 00:01] 打开修改器面板。", "[画面 00:06] 切换至属性区选择细分。")):
        calls.append({"index": i, "id": f"advance-{i}", "type": "function", "function": {
            "name": "step_forward", "arguments": json.dumps({"duration": 4, "observation": observation}),
        }})
    responses = iter([
        sse_body({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]}),
        text_sse("教程先打开面板，再选择细分。"),
    ])
    client = ChatClient(LLMConfig("mock://text", "test-text", "sk-test"),
                        transport=httpx.MockTransport(lambda _: httpx.Response(200, text=next(responses))))
    events = collect(run_agent(job, client, "总结这个视频的内容", web=False, papers=False))
    observations = [event for event in events if event["type"] == "assistant.observation.completed"]

    assert len(observations) == 2
    assert [frame["time"] for frame in observations[0]["frames"]] == [0.5, 3.5]
    assert "frames" not in observations[1]


def test_observation_omits_frames_evicted_before_the_first_model_request(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_video_job(tmp_path, duration=12, n_slots=12)

    def evict_opening(messages, visual_turns, **_):
        turn = visual_turns[0]
        messages[turn.msg_idx] = {"role": "user", "content": "已从请求移除原图。"}
        turn.evicted = True

    monkeypatch.setattr("modules.agent.active_run.evict_transient_frames", evict_opening)
    calls = 0

    def reply(request):
        nonlocal calls
        calls += 1
        if calls == 1:
            assert "image_url" not in request.content.decode()
            return httpx.Response(200, text=tool_call_sse(
                "skip", "fast_forward", {"to_sec": 12, "observation": "[原声 00:01] 先打开修改器面板。"},
            ))
        return httpx.Response(200, text=text_sse("先打开面板。"))

    client = ChatClient(LLMConfig("mock://text", "test-text", "sk-test"), transport=httpx.MockTransport(reply))
    events = collect(run_agent(job, client, "总结这个视频的内容", web=False, papers=False))
    [observation] = [event for event in events if event["type"] == "assistant.observation.completed"]

    assert events[-1]["type"] == "run.completed"
    assert "frames" not in observation


def test_saved_observation_accepts_only_owned_frames_with_real_times(tmp_path):
    job = make_video_job(tmp_path, duration=12, n_slots=12)
    state = VideoAgentState(video_id=job.id, video_duration=12, cursor_sec=4, watched_until_sec=4)
    active = ActiveVideoTools(AgentTools(job), state)
    owned = f"/api/link-jobs/{job.id}/frames/1.jpg"
    images = [("读取画面", job.frame_path(i)) for i in (1, 1, 2, 3, 4)]
    urls = [owned, owned, "https://example.com/frame.jpg", "/api/link-jobs/another/frames/3.jpg",
            f"/api/link-jobs/{job.id}/frames/4.jpg"]
    reads = state.remember_visuals(0, 4, images, urls, [1.5, 1.5, 2.5, 3.5, 4.5])
    old = state.remember_visuals(0, 4, [("旧记录缺秒数", job.frame_path(5))], [f"/api/link-jobs/{job.id}/frames/5.jpg"])
    assert state.observation_frames(0, 4, [*reads, *old]) == [{"src": owned, "time": 1.5}]

    # Save after selecting a window limited to the frames present in this evidence item.
    asyncio.run(active.save_evidence(0, 4, note="已确认是设置面板。"))
    assert state.memory_chain[-1].frames == []
    state.remember_visuals(0, 4, images[:1], [owned], [1.5])
    asyncio.run(active.save_evidence(0, 4, note="复核选中正确控件。"))
    assert state.memory_chain[-1].frames == [{"src": owned, "time": 1.5}]
    asyncio.run(active.save_evidence(0, 4, note="仅保留文字信息。", attach_visual=False))
    assert state.memory_chain[-1].frames == []


@pytest.mark.parametrize("mode", ["sequential", "two_stage"])
def test_active_waits_for_late_audio_and_retries_current_round(tmp_path: Path, monkeypatch, mode):
    monkeypatch.setenv("AGENT_MODE", mode)
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_video_job(tmp_path)
    job.transcript = Transcript(status="running")
    requests = []

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out)
        return GrabResult(True)

    async def finish_audio(cursor, *, timeout):
        job.transcript = Transcript(status="done", segments=[SpeechSeg(7.5, 8.0, "最后才到齐的语音证据")])

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)
    monkeypatch.setattr(job, "wait_events", finish_audio)

    def handler(request):
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            return httpx.Response(200, text=tool_call_sse(
                "f1", "fast_forward", {"to_sec": 9, "observation": "[画面 00:01] 出现修改器面板。"},
            ))
        if len(requests) == 2:
            return httpx.Response(503)
        if len(requests) == 3:
            return httpx.Response(200, text=text_sse("先前的初步判断。\n答案：A"))
        if len(requests) == 4:
            assert "最后才到齐的语音证据" in json.dumps(requests[-1], ensure_ascii=False)
            return httpx.Response(200, text=text_sse("用到齐的语音确认。\n答案：A"))
        raise AssertionError("Unexpected additional retry")

    client = ChatClient(LLMConfig("mock://text", "test-text", "sk-test"), transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "视频里演示了什么？", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    findings = [i for i, e in enumerate(events) if e["type"] == "assistant.observation.delta"]
    retry = [i for i, e in enumerate(events) if "重试当前观看步骤" in e.get("step", "")]
    waiting = next(i for i, e in enumerate(events) if "等待语音转写" in e.get("step", ""))
    final = [(i, e["delta"]) for i, e in enumerate(events) if e["type"] == "assistant.message.delta"]
    assert len(findings) == len(retry) == len(final) == 1
    assert findings[0] < retry[0] < waiting < final[0][0]
    assert "用到齐的语音确认" in final[0][1]


def test_active_material_stall_keeps_findings_and_ends_without_answer(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    monkeypatch.setattr("modules.agent.progressive.STALL_TIMEOUT", 0)
    job = make_video_job(tmp_path)
    job.transcript.status = "running"
    calls = 0

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out)
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)

    def handler(request):
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(200, text=tool_call_sse(
                "f1", "fast_forward", {"to_sec": 9, "observation": "[画面 00:01] 出现修改器面板。"},
            ))
        assert calls == 2
        return httpx.Response(200, text=text_sse("先前的初步判断。"))

    client = ChatClient(LLMConfig("mock://text", "test-text", "sk-test"), transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "视频里演示了什么？", web=False, papers=False))

    assert events[-1]["type"] == "run.error" and events[-1]["code"] == "material_stalled"
    assert events[-1]["retryable"]
    assert any(e["type"] == "assistant.observation.completed" for e in events)
    assert not any(e["type"] == "assistant.message.delta" for e in events)


def test_stop_active_parallel_vision_closes_inflight_batch(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    job = make_video_job(tmp_path)

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out)
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)
    text = SimpleNamespace(config=SimpleNamespace(model="test-text"))
    vision = SimpleNamespace(config=SimpleNamespace(model="test-vision"))
    router = VisionRouter(text, vision)

    async def scenario():
        began, closed = asyncio.Event(), asyncio.Event()

        async def block(images, batch):
            began.set()
            try:
                await asyncio.Event().wait()
            finally:
                closed.set()

        monkeypatch.setattr(router, "_describe_batch", block)
        run = with_evidence(run_agent(job, router, "视频里演示了什么？", web=False, papers=False), job)
        async with aclosing(run):
            async for event in run:
                if event["type"] == "tool_call.input" and event["call_id"].endswith("-vision"):
                    break
            task = asyncio.create_task(anext(run))
            try:
                await asyncio.wait_for(began.wait(), timeout=1)
            finally:
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            assert closed.is_set()

    asyncio.run(scenario())


@pytest.mark.parametrize("stop_after", ["stage1-output", "stage2a-input", "stage2a-progress", "stage1-error"])
def test_prefetched_review_streams_progress_and_closes_with_run(tmp_path, monkeypatch, stop_after):
    from modules.agent import active_run
    from modules.llm import LLMError

    job = make_video_job(tmp_path)
    monkeypatch.setattr(active_run, "compute_adaptive_budgets", lambda _: (0, 0, 0, False))

    async def fake_grab(stream, timestamp, out, timeout=40, width=640):
        _write_test_jpg(out)
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)

    async def scenario():
        review_started, review_closed = asyncio.Event(), asyncio.Event()

        async def model_steps(client, messages, usage, *, call_id, max_tokens, tools=None):
            if call_id == "stage1":
                await asyncio.wait_for(review_started.wait(), timeout=3)
                if stop_after == "stage1-error":
                    usage.prompt_tokens, usage.completion_tokens = 17, 2
                    raise LLMError("upstream", "第一遍失败", True)
                yield "【初版结论】第一遍观察标记"
                return

            assert call_id == "stage2a"
            assert "第一遍观察标记" not in str(messages)
            try:
                usage.prompt_tokens = 31
                review_started.set()
                yield {"type": "tool_call.input", "call_id": "stage2a-vision"}
                await asyncio.Event().wait()
            finally:
                review_closed.set()

        monkeypatch.setattr(active_run, "stream_with_model_steps", model_steps)
        client = SimpleNamespace(config=SimpleNamespace(model="fake"))
        stop_event = {
            "stage1-output": ("tool_call.output", "stage1"),
            "stage2a-input": ("tool_call.input", "stage2a"),
            "stage2a-progress": ("tool_call.input", "stage2a-vision"),
            "stage1-error": ("run.error", None),
        }[stop_after]
        async with aclosing(active_run.run_active_agent(job, client, "总结整个视频", mode="two_stage")) as events:
            async for event in events:
                if (event["type"], event.get("call_id")) == stop_event:
                    assert review_closed.is_set() == (stop_after == "stage1-error")
                    if stop_after == "stage1-error":
                        assert event["usage"]["prompt"] == 48
                        assert event["usage"]["completion"] is None
                        assert event["usage"]["known_completion"] == 2
                    break
            else:
                pytest.fail(f"missing event {stop_event}")
        assert review_closed.is_set()

    asyncio.run(asyncio.wait_for(scenario(), timeout=6))


def test_two_stage_holistic_review_live_observations_and_isolation(tmp_path: Path, monkeypatch):
    from modules.agent import intent

    async def classify(*args, **kwargs):
        return intent.Intent("tutorial", None, {}, "测试分类",
                             usage={"prompt_tokens": 19, "completion_tokens": 3})

    monkeypatch.setattr(intent, "classify", classify)
    monkeypatch.setenv("AGENT_MODE", "two_stage")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_video_job(tmp_path, duration=9.0, n_slots=6)
    cuts.save(job.root, "done", [3.0, 6.0])
    seen_requests: list[dict] = []

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out)
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen_requests.append(body)
        n = len(seen_requests)
        if n == 1:
            return httpx.Response(200, text=tool_call_sse(
                "c1", "pause_at",
                {"timestamp": 1.8, "run_ocr": False, "observation": "定格看清修改器菜单"},
                content="前 3 秒画面打开了右侧修改器菜单，我先暂停定格看一眼。\n答案：A\n",
            ))
        if n == 2:
            return httpx.Response(200, text=tool_call_sse(
                "c2", "fast_forward",
                {"to_sec": 9.0, "reason": "快进浏览后半段并结合速览核对", "observation": "前段已看清菜单",
                 "impression": "内部主观印象锚点词_不应泄露给Stage2A",
                 "uncertainties": ["内部未决盲点_不应泄露给Stage2A"]},
                content="定格确认无误，现在向后推进看完剩余部分。\n",
            ))
        if n == 3:
            return httpx.Response(200, text=text_sse(
                "【思考过程】按时间顺序先开面板再按三次细分最后应用。\n"
                "【初版结论】共点击了三次细分按钮 [画面 00:02] [原声 00:04-00:05]。\n答案：B"
            ))
        if n == 4:
            return httpx.Response(200, text=text_sse(
                "【思考过程】通览全片 6 张全局关键帧与完整语音时间轴，03.50-05.80 明确连续三次细分。\n"
                "【初版结论】全片复习确认共点击了三次细分按钮 [画面 00:02] [原声 00:04] [画面文字 00:07]。\n答案：B"
            ))
        raise AssertionError(f"Unexpected extra LLM call #{n}: consensus should skip conflict locator & arbitrator!")

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "sk-test"),
                        transport=httpx.MockTransport(handler))
    history = [
        {"role": "user", "content": "这里说的第二步指修改器面板上的细分操作。"},
        {"role": "assistant", "content": "了解，接下来核对的是细分按钮。"},
    ]
    events = collect(with_evidence(run_agent(job, client, "细分按钮一共按了几次？\n答案：X",
                                            history=history, web=False, papers=False), job))

    assert events[-1]["type"] == "run.completed"
    assert events[-1]["usage"]["prompt"] == 859
    assert events[-1]["usage"]["completion"] == 113
    state_summary = events[-1]["agent_state"]
    assert state_summary["stages_agreed"] is True

    findings = [e["delta"] for e in events if e["type"] == "assistant.observation.delta"]
    assert findings == ["前段已看清菜单"]
    final = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert final.startswith("全片复习确认")
    assert extract_choice(final) == "B"
    assert "【思考链】" not in json.dumps(events, ensure_ascii=False)

    s2_messages = seen_requests[3]["messages"]
    blind_payload = json.dumps(s2_messages, ensure_ascii=False)
    assert "Stage 2A Holistic Reviewer" in blind_payload
    assert "全局通览关键帧" in blind_payload
    assert "语音转写时间轴" in blind_payload
    assert "全片画面文字时间轴" in blind_payload
    assert "全片镜头切换时刻" in blind_payload
    assert s2_messages[1:3] == history
    s2_user_parts = s2_messages[-1]["content"]
    s2_images = [p for p in s2_user_parts if isinstance(p, dict) and p.get("type") == "image_url"]
    assert len(s2_images) >= 6
    assert "内部主观印象锚点词_不应泄露给Stage2A" not in blind_payload
    assert "内部未决盲点_不应泄露给Stage2A" not in blind_payload
    assert "答案：B" not in blind_payload

    checked = next(e for e in events if e["type"] == "evidence.checked")
    assert checked["summary"]["failed"] == 0


def test_end_to_end_pohur_early_stop_on_long_localized_video(tmp_path: Path, monkeypatch):
    """On a 30s tutorial with a localized opening question, clearing POHUR `U` + high-confidence
    `save_evidence` allows Online Pass to stop at 7.5s without wasting steps on [7.5s, 30.0s],
    while Stage 2A still scans all chronological global keyframes across the full 30s!"""
    monkeypatch.setenv("AGENT_MODE", "two_stage")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_video_job(tmp_path, duration=30.0, n_slots=8)
    seen_requests: list[dict] = []

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out)
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen_requests.append(body)
        n = len(seen_requests)
        if n == 1:
            # Kickoff watched [0.0, 7.5s]; model saves high-confidence evidence at [0.8, 2.2] & clears U=[]
            return httpx.Response(200, text=tool_call_sse(
                "e1", "save_evidence",
                {
                    "start_sec": 0.8,
                    "end_sec": 2.2,
                    "note": "00:01 顶部菜单明确出现添加修改器字样",
                    "confidence": 0.95,
                    "remaining_uncertainties": [],
                },
                content="片头第 1 秒就已经看到添加修改器面板了，存入证据池并清空待确认盲点。\n",
            ))
        if n == 2:
            # Online Round 1: playhead is still at 7.5s (< 30.0s), model outputs conclusion directly -> early stop!
            return httpx.Response(200, text=text_sse(
                "【思考过程】片头 00:01–00:02 已明确展示打开的是修改器面板，盲点已清零无需继续向后看。\n"
                "【初版结论】片头第一步打开的是修改器面板 [画面 00:02] [原声 00:01] [画面文字 00:01]。\n答案：A"
            ))
        if n == 3:
            # Stage 2A Holistic Full-Video Review still inspects all 8 global keyframes across 30s & confirms A!
            return httpx.Response(200, text=text_sse(
                "【思考过程】通览 30 秒全片 8 张全局关键帧与 EV01，确认片头打开修改器面板且后文无推翻。\n"
                "【初版结论】第一步打开的是修改器面板 [画面 00:02] [原声 00:01]。\n答案：A"
            ))
        raise AssertionError(f"Unexpected call #{n}: POHUR early stop should prevent forced auto-advance!")

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "sk-test"),
                        transport=httpx.MockTransport(handler))
    events = collect(with_evidence(
        run_agent(job, client, "片头第一步打开的是什么面板？\n答案：X", web=False, papers=False), job
    ))

    assert events[-1]["type"] == "run.completed"
    st_dict = events[-1]["agent_state"]
    assert st_dict["early_stopped"] is True
    assert "输入 " in events[-1]["summary"] and "输出 " in events[-1]["summary"]
    assert st_dict["cursor_sec"] < 30.0  # Stopped at 7.5s instead of stepping to 30.0s!
    assert st_dict["pohur"]["open_uncertainties"] == []
    assert st_dict["stages_agreed"] is True
    assert len(seen_requests) == 3

    streamed = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert any(e.get("step") == "已取得局部问题所需证据" for e in events)
    assert extract_choice(streamed) == "A"
    checked = next(e for e in events if e["type"] == "evidence.checked")
    assert checked["summary"]["failed"] == 0


@pytest.mark.parametrize("comparison", ["success", "unavailable", "interrupted"])
def test_two_stage_conflict_triggers_targeted_tiebreaker(tmp_path: Path, monkeypatch, comparison):
    monkeypatch.setenv("AGENT_MODE", "two_stage")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "off")
    job = make_video_job(tmp_path, duration=6.0, n_slots=6)
    replay_calls: list[tuple[float, float, float]] = []
    seen_requests: list[dict] = []

    async def fake_grab(stream, t, out, timeout=40, width=640):
        _write_test_jpg(out)
        return GrabResult(True)

    async def fake_grab_clip(stream, p, folder, timeout=45):
        replay_calls.append((p.start, p.end, p.fps))
        folder.mkdir(parents=True, exist_ok=True)
        for i in range(1, p.count + 1):
            _write_test_jpg(folder / f"{i:02d}.jpg")
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", fake_grab)
    monkeypatch.setattr(slowmo, "grab_clip", fake_grab_clip)

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen_requests.append(body)
        n = len(seen_requests)
        if n == 1:
            return httpx.Response(200, text=tool_call_sse(
                "c1", "step_forward", {"duration": 6.0, "observation": "看完全片"},
            ))
        if n == 2:
            return httpx.Response(200, text=text_sse(
                "【思考过程】粗看似乎按了两次。\n【初版结论】按了两次 [画面 00:04]。\n答案：A"
            ))
        if n == 3:
            return httpx.Response(200, text=text_sse(
                "【思考过程】全片复习结合语音记录写明按了三次。\n【初版结论】按了三次 [原声 00:04]。\n答案：C"
            ))
        if n == 4:
            if comparison == "unavailable":
                return httpx.Response(503)
            if comparison == "interrupted":
                return httpx.Response(200, text=sse_body(
                    {"choices": [], "usage": {"prompt_tokens": 17, "prompt_cache_hit_tokens": 5}},
                    {"error": {"message": "interrupted"}},
                ))
            return httpx.Response(200, text=text_sse(json.dumps({
                "agree": False,
                "start_sec": 3.2,
                "end_sec": 5.6,
                "tool": "rewind_and_slowmo",
                "calib_mode": "auto",
                "reason": "Stage 1 认为 2 次而 Stage 2A 认为 3 次，需慢放 3.2s-5.6s 核实点击次数",
            }, ensure_ascii=False)))
        if n == 5:
            return httpx.Response(200, text=text_sse(
                "经慢放逐帧核实 00:03–00:05 区间，光标共点击细分按钮三次 [画面 00:04] [原声 00:04]。\n答案：C"
            ))
        raise AssertionError(f"Unexpected call #{n}")

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "sk-test"),
                        transport=httpx.MockTransport(handler))
    events = collect(with_evidence(run_agent(job, client, "细分按钮按了几次？\n答案：X", web=False, papers=False), job))

    assert events[-1]["type"] == "run.completed"
    state_summary = events[-1]["agent_state"]
    assert state_summary["stages_agreed"] is False
    assert len(seen_requests) == 5
    assert len(replay_calls) == 1
    assert list(replay_calls[0][:2]) == state_summary["conflict_window"]

    # Four other calls report 860 input and 115 output tokens altogether.
    usage = events[-1]["usage"]
    if comparison == "success":
        assert state_summary["conflict_window"] == [3.2, 5.6]
        assert usage["complete"] and (usage["prompt"], usage["completion"]) == (1080, 145)
    else:
        assert usage["complete"] is False and usage["completion"] is None
        assert usage["known_completion"] == 115
        assert "输出 未知（已知 115）" in events[-1]["summary"]
        if comparison == "unavailable":
            assert usage["prompt"] is None and usage["known_prompt"] == 860
            assert "输入 未知（已知 860）" in events[-1]["summary"]
        else:
            assert usage["prompt"] == 877 and usage["cached"] == 5

    started_tools = [e["tool_name"] for e in events if e["type"] == "tool_call.started" and e["call_id"].startswith("tool")]
    assert "player.step_forward" in started_tools
    assert "player.rewind_slowmo" in started_tools

    final_reply = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert "## 最终结论" not in final_reply
    assert extract_choice(final_reply) == "C"
    checked = next(e for e in events if e["type"] == "evidence.checked")
    assert checked["summary"]["failed"] == 0


# ── 6. Zero-Image Timeline Scout (`scout_timeline`) & ReViSe Summary Sufficiency (`bench.py`) ──

def test_scout_timeline_zero_image_future_anchor_and_dedup(tmp_path: Path):
    job = make_video_job(tmp_path, duration=12.0, n_slots=6)
    cuts.save(job.root, "done", [6.6])
    (job.root / "chapters.json").write_text(json.dumps({
        "status": "done",
        "chapters": [
            {"start": 0.0, "end": 6.0, "title": "修改器添加与细分", "summary": "打开面板设置参数"},
            {"start": 6.0, "end": 12.0, "title": "修改器最终应用", "summary": "点击应用完成建模"},
        ],
    }, ensure_ascii=False), encoding="utf-8")

    state = VideoAgentState(video_id=job.id, video_duration=12.0, cursor_sec=0.0, watched_until_sec=0.0)
    active = ActiveVideoTools(AgentTools(job), state, allow_unwatched=False)

    async def scenario():
        # Structural overview mode (empty query) returns chapters + cut summary + speech milestones with 0 images
        ov = await active.scout_timeline(query="")
        assert not ov.error and ov.images == []
        assert "章节路标" in ov.text and "修改器最终应用" in ov.text
        assert state.seen_spans == []  # Zero visual frames consumed -> `P` must stay empty!

        # Keyword search locates future [6.5, 8.8] speech & screen caption even while cursor is at 0.0s!
        hit = await active.scout_timeline(query="应用修改器", target_uncertainty="定位结尾应用修改器的时间点")
        assert not hit.error and hit.images == []
        assert "消耗图像 0 帧" in hit.text
        assert "修改器最终应用" in hit.text
        assert "fast_forward" in hit.text
        assert state.seen_spans == []
        assert len(state.scout_candidates) >= 1 and state.scout_candidates[0]["start"] >= 6.0

        # Duplicate scout on identical query & span is blocked by anti-loop guard
        dup = await active.scout_timeline(query="应用修改器")
        assert dup.error and "已经探路检索过" in dup.text

    asyncio.run(scenario())


def test_revise_summary_sufficiency_probe_and_metrics():
    from scripts.motionbench import bench

    st = VideoAgentState(video_id="v_suff", video_duration=18.0, cursor_sec=18.0, watched_until_sec=18.0, early_stopped=True)
    st.update_impression("全程先打开面板，随后连续点击三次细分")
    st.update_uncertainties(["确认点击次数"])
    st.resolve_uncertainty("确认点击次数")
    st.append_memory(0.0, 6.0, "打开右侧修改器菜单", source_tool="step_forward")
    st.add_evidence(3.5, 5.8, "慢放与运动仪器确认共点击三次细分按钮", confidence=0.95, attach_visual=False)
    st.evidence_pool[-1].calibration = {"peak_count": 6, "energy_bar": "▁▇▁▇▁▇", "count_calibration": "约 3 次"}
    st.stage1_draft_answer = "秘密初稿泄露标记_答案：B"
    st.stage2_blind_answer = "秘密盲审泄露标记_答案：B"

    summary_dict = st.as_summary_dict()
    blob = bench.format_committed_state_summary(summary_dict)
    assert "连续点击三次细分" in blob
    assert "峰值数=6" in blob
    # Must NEVER leak Stage 1 or Stage 2 answers into the sufficiency probe!
    assert "秘密初稿泄露标记" not in blob
    assert "秘密盲审泄露标记" not in blob
    assert "答案：B" not in blob

    captured: list[dict] = []

    def probe_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        captured.append(body)
        return httpx.Response(200, text=text_sse("根据归档观察与峰值读数，共点击三次。\n答案：B", prompt_tokens=150))

    llm = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "sk-test"),
                     transport=httpx.MockTransport(probe_handler))
    probe_res = asyncio.run(bench.ask_from_summary_only(llm, "细分按钮按了几次？", summary_dict))
    assert probe_res["summary_choice"] == "B" and probe_res["summary_tokens"] == 150
    # Verify 0 images and no tools were sent in the sufficiency probe
    sent_str = json.dumps(captured[0], ensure_ascii=False)
    assert "image_url" not in sent_str and "tools" not in captured[0]

    rows = [
        {"uid": "q1", "type": "Action Count", "choice": "B", "answer": "B", "correct": True,
         "early_stopped": True, "summary_choice": "B", "summary_correct": True, "prompt_tokens": 900, "seconds": 4.0, "tools": ["player.step_forward"]},
        {"uid": "q2", "type": "Action Count", "choice": "C", "answer": "C", "correct": True,
         "early_stopped": False, "summary_choice": "A", "summary_correct": False, "prompt_tokens": 1100, "seconds": 5.0, "tools": ["player.step_forward"]},
    ]
    tbl = bench.table(rows)["全部"]
    assert tbl["acc"] == 1.0
    assert tbl["early_stop_rate"] == 0.5
    assert tbl["sufficiency_acc"] == 0.5
    assert tbl["sufficiency_retention"] == 0.5
    assert tbl["choice_consistency"] == 0.5


# ── 7. Anti-Stall Keyframe Reuse, Anti-Repetition Circuit Breaker & Fractional Timestamps ──

def test_step_forward_reuses_local_keyframes_and_caches_unreachable_stream(tmp_path: Path):
    """On a 196.8s video with 56 pre-sampled keyframes (~3.51s gap), coarse `step_forward`
    must reuse local `ok_slots` with ZERO remote `grab_frame` calls, and latch `_stream_unreachable`
    if remote seeking fails once when no local keyframes exist."""
    job = make_video_job(tmp_path / "full", duration=196.8, n_slots=56)
    grab_calls: list[float] = []

    async def counting_grab(stream, t, out, timeout=40, width=640):
        grab_calls.append(t)
        return GrabResult(False, kind="timeout", detail="simulated stall")

    state = VideoAgentState(video_id=job.id, video_duration=196.8)
    active = ActiveVideoTools(AgentTools(job, grab=counting_grab), state, allow_unwatched=False)

    async def run_reuse_check():
        r1 = await active.step_forward()  # [0.0, 16.4]
        r2 = await active.step_forward(observation="片头展示近期新闻概览")  # [16.4, 32.8]
        assert not r1.error and not r2.error
        assert len(r1.images) >= 2 and len(r2.images) >= 2
        assert all("/frames/" in u for u in r1.data["frames"])
        assert grab_calls == []

    asyncio.run(run_reuse_check())

    empty_video = ResolvedVideo("douyin", "v_dead", "local://v_dead", "无预抽帧测试", 60.0,
                                [Stream(str(tmp_path / "missing.mp4"), {}, "h264")])
    dead_grabs: list[float] = []

    async def dead_grab(stream, t, out, timeout=40, width=640):
        dead_grabs.append(t)
        return GrabResult(False, kind="timeout", detail="timed out")

    async def run_dead_stream_check():
        empty_job = FrameJob("job_dead", empty_video, None, tmp_path / "dead", count=4)
        st_dead = VideoAgentState(video_id="job_dead", video_duration=60.0)
        act_dead = ActiveVideoTools(AgentTools(empty_job, grab=dead_grab), st_dead, allow_unwatched=False)
        await act_dead.step_forward(duration=15.0)
        first_call_count = len(dead_grabs)
        assert first_call_count >= 1
        assert act_dead._stream_unreachable is True
        await act_dead.step_forward(duration=15.0)
        assert len(dead_grabs) == first_call_count

    asyncio.run(run_dead_stream_check())


def test_fractional_timestamp_parsing_backend():
    from modules.agent import evidence

    parsed = evidence.parse("关键信息出现在 [画面 01:05.6] 与 [原声 00:00.5-00:02.5]，以及 [00:02.25]。")
    assert len(parsed) == 3
    assert parsed[0]["kind"] == "frame" and abs(parsed[0]["start"] - 65.6) < 1e-6
    assert parsed[1]["kind"] == "speech" and abs(parsed[1]["start"] - 0.5) < 1e-6 and abs(parsed[1]["end"] - 2.5) < 1e-6
    assert parsed[2]["kind"] == "moment" and abs(parsed[2]["start"] - 2.25) < 1e-6

def test_online_repetition_loop_suppression_and_circuit_breaker(tmp_path: Path, monkeypatch):
    """Reproduces the live Douyin repetition loop where the model copies the identical observation
    with incremented timestamps (`01:05.6-01:22.0:` -> `01:22.0-01:38.4:` -> `01:38.4-01:54.8:`):
    verifies duplicate CoT suppression, memory_chain coalescing, warning injection, and loop breaker."""
    from modules.agent.state import observation_similarity

    monkeypatch.setenv("AGENT_MODE", "two_stage")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")

    t1 = "00:00.0-00:16.4: 视频进入“融资”部分，画面显示红色大字“融资”，并伴有字幕“产品 技术 融资 人才”"
    t2 = "00:16.4-00:32.8: 视频进入“融资”部分，画面显示红色大字“融资”，并伴有字幕“产品 技术 融资 人才”"
    t3 = "00:32.8-00:49.2: 视频进入“融资”部分，画面显示红色大字“融资”，并伴有字幕“产品 技术 融资 人才”"
    assert observation_similarity(t1, t2) == 1.0

    # Verify `append_memory` coalesces contiguous repeated step_forward observations
    st_mem = VideoAgentState(video_id="v_rep", video_duration=196.8)
    st_mem.append_memory(65.6, 82.0, t1, source_tool="step_forward")
    st_mem.append_memory(82.0, 98.4, t2, source_tool="step_forward")
    assert len(st_mem.memory_chain) == 1
    assert st_mem.memory_chain[0].start_sec == 65.6 and st_mem.memory_chain[0].end_sec == 98.4

    job = make_video_job(tmp_path, duration=196.8, n_slots=56)
    seen_requests: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen_requests.append(body)
        n = len(seen_requests)
        if n == 1:
            return httpx.Response(200, text=tool_call_sse(
                "r1", "step_forward", {"observation": t1}, content=t1,
            ))
        if n == 2:
            # 1st repeat: suppressed from chat stream, warning injected into tool output
            return httpx.Response(200, text=tool_call_sse(
                "r2", "step_forward", {"observation": t2}, content=t2,
            ))
        if n == 3:
            # 2nd consecutive repeat: triggers fast_forward circuit breaker straight to 196.8s!
            return httpx.Response(200, text=tool_call_sse(
                "r3", "step_forward", {"observation": t3}, content=t3,
            ))
        if n == 4:
            # Stage 1 Wrapup
            return httpx.Response(200, text=text_sse(
                "【思考过程】综合前段观察与全片快进速览完成梳理。\n"
                "【初版结论】视频围绕产品、技术、融资与人才四个维度展开分析 [画面 00:02] [原声 00:01]。"
            ))
        if n == 5:
            # Stage 2A Holistic Review
            return httpx.Response(200, text=text_sse(
                "【思考过程】通览全片关键帧与完整时间轴，确认四部分结构。\n"
                "【初版结论】视频从产品、技术、融资与人才四方面剖析近期风波 [画面 00:02] [原声 00:01]。"
            ))
        if n == 6:
            # Stage 2B Diff Detector (open-ended summary -> JSON agree=true)
            return httpx.Response(200, text=text_sse('{"agree": true, "start_sec": 0, "end_sec": 0, "reason": "核心结构完全一致"}'))
        raise AssertionError(f"Unexpected extra LLM call #{n}: loop breaker failed to stop repetition!")

    client = ChatClient(LLMConfig("mock://llm", "test-vlm", "sk-test"),
                        transport=httpx.MockTransport(handler))
    events = collect(with_evidence(run_agent(job, client, "总结这个视频的核心内容", web=False, papers=False), job))

    assert events[-1]["type"] == "run.completed"
    # Verify anti-repetition warning was delivered in request #3's tool message
    req3_blob = json.dumps(seen_requests[2]["messages"], ensure_ascii=False)
    assert "防复读提醒" in req3_blob

    # Verify circuit-breaker fast-forwarded to the end instead of looping 12+ steps
    ff_tools = [e for e in events if e.get("type") == "tool_call.started" and e.get("tool_name") == "player.fast_forward"]
    assert len(ff_tools) == 1
    assert events[-1]["agent_state"]["cursor_sec"] == 196.8

    findings = "".join(e["delta"] for e in events if e["type"] == "assistant.observation.delta")
    final = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert findings.count("视频进入“融资”部分") == 1
    assert "产品、技术、融资与人才" in final
