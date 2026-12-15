"""Tests for Issue #213: long-video ASR mega-segment splitting, overlap deduplication,
original-query-weighted BM25 IDF + 6.0s temporal NMS, and sparse-keyframe RRF fusion.
"""
from __future__ import annotations

import asyncio
import json
import wave
from pathlib import Path

import httpx
import pytest

from modules.agent.active_tools import ActiveVideoTools
from modules.agent.search_engine import (
    APART,
    BM25Index,
    RRF_K,
    SearchDoc,
    SearchHit,
    SparseKeyframeEntry,
    SparseKeyframeIndex,
    dual_channel_search,
    rrf_fuse,
)
from modules.agent.state import VideoAgentState
from modules.agent.tools import AgentTools
from modules.frames import FrameJob
from modules.screentext import Caption, ScreenText
from modules.transcript import Segment, Transcript, asr, paraformer, qwen_asr
from modules.video_source import ResolvedVideo, Stream


def _make_job(tmp_path: Path, *, duration: float = 600.0, n_slots: int = 8,
              statuses: tuple[str, ...] | None = None,
              segments: list[Segment] | None = None,
              screentext: list[Caption] | None = None) -> FrameJob:
    video = ResolvedVideo("bilibili", "BV213", "https://www.bilibili.com/video/BV213",
                          "测试长视频", duration, [Stream("https://v", {}, "v0")])
    job = FrameJob("j213", video, None, tmp_path / "j213", count=n_slots)
    slot_statuses = statuses or ("ok",) * n_slots
    for slot, st in zip(job.slots, slot_statuses):
        slot.status = st
        if st == "ok":
            job.frame_path(slot.index).write_bytes(b"jpg")
    job.transcript = Transcript("done", "", segments or [])
    if screentext is not None:
        job.screentext = ScreenText("done", "", screentext)
    return job


def _write_wav(path: Path, seconds: int) -> Path:
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, qwen_asr.RATE, 0, "NONE", "not compressed"))
        wav.writeframes(b"\x01\0" * (qwen_asr.RATE * seconds))
    return path


def _qwen_sse(*events) -> httpx.Response:
    return httpx.Response(
        200,
        headers={"Content-Type": "text/event-stream; charset=utf-8"},
        text="".join(f"data:{json.dumps(e, ensure_ascii=False)}\n\n" for e in events),
    )


# ── 1. Wordless 180s / 3000-char mega-segment proportional punctuation splitting ──

def test_paraformer_split_wordless_180s_3000char_mega_segment():
    # 100 Chinese sentences × 30 chars = 3000 chars over 180 seconds, with empty `words`.
    unit = "我们先打开几何节点编辑器，然后连接实例化节点并调整缩放参数。"  # 30 chars
    mega_text = unit * 100
    assert len(mega_text) == 3000

    sentence = {"begin_time": 0, "end_time": 180_000, "text": mega_text, "words": []}
    pieces = paraformer.split(sentence)

    assert len(pieces) >= 16
    assert pieces[0][0] == pytest.approx(0.0)
    assert pieces[-1][1] == pytest.approx(180.0)
    for idx, (s, e, t) in enumerate(pieces):
        assert e > s
        assert e - s <= paraformer.MAX_SECONDS + 1e-6, f"piece {idx} duration {e - s:.3f}s > 12s"
        assert len(t) <= paraformer.MAX_UNTIMED_CHARS
        if idx > 0:
            assert s >= pieces[idx - 1][1] - 1e-6
    assert "".join(t for _, _, t in pieces) == mega_text


def test_qwen_asr_split_wordless_mega_segment_and_no_punctuation_fallback():
    # Case A: punctuated 180s / 3000-char segment without word timings.
    unit = "Step one adjusts the bevel width, then applies the modifier. "  # 61 chars
    mega_en = (unit * 50).strip()
    assert len(mega_en) > 3000
    row = {"sentence_id": 1, "begin_time": 0, "end_time": 180_000, "text": mega_en, "words": []}
    pieces = qwen_asr._split_sentence(row, 180.0)
    assert len(pieces) >= 16
    assert max(e - s for s, e, _ in pieces) <= paraformer.MAX_SECONDS + 1e-6

    # Case B: zero punctuation 180s / 3000-char run-on text still stays <= 12s per piece.
    run_on = "测试无标点连续语音识别长段落" * 215  # 3010 chars
    row2 = {"sentence_id": 2, "begin_time": 0, "end_time": 180_000, "text": run_on, "words": []}
    pieces2 = qwen_asr._split_sentence(row2, 180.0)
    assert len(pieces2) >= 16
    assert max(e - s for s, e, _ in pieces2) <= paraformer.MAX_SECONDS + 1e-6
    assert "".join(t for _, _, t in pieces2) == run_on


def test_paraformer_split_wordless_over_180_chars_even_when_short_duration():
    text = ("这是一句超过一百八十个字符但是时长只有十秒的密集字幕内容。" * 8)
    assert len(text) > 180
    pieces = paraformer.split({"begin_time": 0, "end_time": 10_000, "text": text, "words": []})
    assert len(pieces) >= 2
    assert all(len(t) <= paraformer.MAX_UNTIMED_CHARS for _, _, t in pieces)


# ── 2. Overlapping duplicate sentences (540–684s vs 540–707s) deduplication ──

def test_qwen_uncovered_suffix_deduplicates_wordless_540_684_vs_540_707():
    prefix_text = "我们把视角切换到正面视图，然后新建一个圆柱体作为杯身主体。" * 4
    tail_text = "最后给杯口加上倒角修改器，再平滑着色完成建模。"
    earlier = {"begin_time": 0, "end_time": 144_000, "text": prefix_text, "words": []}
    later = {"begin_time": 0, "end_time": 167_000, "text": prefix_text + tail_text, "words": []}

    uncovered = qwen_asr._uncovered_suffix(later, [earlier], duration=180.0)
    assert uncovered is not None
    assert uncovered["begin_time"] == pytest.approx(144_000)
    assert uncovered["end_time"] == pytest.approx(167_000)
    assert uncovered["text"] == tail_text

    # Exact duplicate is dropped completely.
    dup = {"begin_time": 0, "end_time": 144_000, "text": prefix_text, "words": []}
    assert qwen_asr._uncovered_suffix(dup, [earlier], duration=180.0) is None

    # Fuzzy prefix (minor 1-char ASR drift in the 144s prefix) still trims cleanly.
    drifted = prefix_text.replace("圆柱体", "园柱体", 1) + tail_text
    later_fuzzy = {"begin_time": 0, "end_time": 167_000, "text": drifted, "words": []}
    uncovered_fuzzy = qwen_asr._uncovered_suffix(later_fuzzy, [earlier], duration=180.0)
    assert uncovered_fuzzy is not None
    assert uncovered_fuzzy["begin_time"] == pytest.approx(144_000)
    assert uncovered_fuzzy["text"] == tail_text


def test_asr_clean_deduplicates_overlapping_540_684_and_540_707_segments():
    prefix = "这一步我们在材质编辑器里添加玻璃节点，并把粗糙度调低到零点零五。"
    tail = "接着把折射率改成一点五，渲染预览就能看到通透效果。"
    raw = [
        {"start": 540.0, "end": 684.0, "text": prefix},
        {"start": 540.0, "end": 707.0, "text": prefix + tail},
        {"start": 540.0, "end": 684.0, "text": prefix},  # exact duplicate overlap
        {"start": 710.0, "end": 720.0, "text": "最后导出渲染图片。"},
    ]
    cleaned = asr.clean(raw)
    assert len(cleaned) == 3
    assert (cleaned[0].start, cleaned[0].end, cleaned[0].text) == (540.0, 684.0, prefix)
    assert (cleaned[1].start, cleaned[1].end, cleaned[1].text) == (684.0, 707.0, tail)
    assert (cleaned[2].start, cleaned[2].end, cleaned[2].text) == (710.0, 720.0, "最后导出渲染图片。")


def test_qwen_transcribe_stream_deduplicates_wordless_cumulative_finals(tmp_path):
    wav = _write_wav(tmp_path / "chunk.wav", 30)
    first_text = "先打开着色器编辑器添加原理化着色器。"
    tail_text = "然后把金属度拉满到一点零。"
    ev1 = {"output": {"sentence": {"sentence_id": 1, "begin_time": 0, "end_time": 12_000,
                                   "text": first_text, "sentence_end": True, "words": []},
                      "text": first_text}}
    ev2 = {"output": {"sentence": {"sentence_id": 2, "begin_time": 0, "end_time": 20_000,
                                   "text": first_text + tail_text, "sentence_end": True, "words": []},
                      "text": first_text + tail_text}}
    resp = _qwen_sse(ev1, ev2)
    segs = asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(lambda _: resp),
    ))
    assert len(segs) == 2
    assert segs[0]["start"] == pytest.approx(0.0) and segs[0]["end"] == pytest.approx(12.0)
    assert segs[1]["start"] == pytest.approx(12.0) and segs[1]["end"] == pytest.approx(20.0)
    assert segs[1]["text"] == tail_text


# ── 3. Natural Chinese query BM25 IDF search via search_transcript & scout_timeline + 6.0s NMS ──

def test_search_transcript_natural_chinese_query_bm25_and_6s_nms(tmp_path):
    segs = [
        Segment(10.0, 14.0, "大家好，今天我们来学习 Blender 建模基础。"),
        Segment(60.0, 65.0, "这里打开几何节点面板，添加实例化到点节点。"),
        Segment(62.5, 67.0, "几何节点实例化到点之后，再连接缩放参数。"),  # within 6s of 60.0 -> NMS suppresses
        Segment(140.0, 146.0, "接下来调整实例化到点的随机旋转参数。"),    # >= 6s away -> kept
        Segment(220.0, 225.0, "最后我们保存工程文件并渲染输出。"),
    ]
    job = _make_job(tmp_path, duration=300.0, segments=segs)
    tools = AgentTools(job)

    # Natural Chinese question that previously returned 0 hits under naive substring split.
    res = asyncio.run(tools.search_transcript("视频里哪里提到了几何节点实例化到点的参数？"))
    assert not res.error
    assert res.count >= 2
    hit_times = [h["t"] for h in res.data["hits"]]
    # Must locate the 60s and 140s segments, while 6s NMS suppresses the duplicate 2.5s away.
    assert any(59.0 <= t <= 63.0 for t in hit_times)
    assert any(139.0 <= t <= 141.0 for t in hit_times)
    for a, b in zip(hit_times, hit_times[1:]):
        assert abs(b - a) >= APART - 1e-6


def test_scout_timeline_natural_chinese_query_and_6s_nms(tmp_path):
    segs = [
        Segment(5.0, 10.0, "开场介绍整个项目的制作流程。"),
        Segment(80.0, 86.0, "在修改器面板里添加表面细分修改器，视图层级设为二。"),
        Segment(82.0, 87.0, "表面细分修改器添加完成后检查布线平滑度。"),  # < 6s from 80.0
        Segment(180.0, 186.0, "最后应用表面细分修改器并导出模型。"),
    ]
    job = _make_job(tmp_path, duration=240.0, segments=segs)
    state = VideoAgentState(video_id=job.id, video_duration=240.0, cursor_sec=0.0, watched_until_sec=0.0)
    active = ActiveVideoTools(AgentTools(job), state, allow_unwatched=False)

    res = asyncio.run(active.scout_timeline(query="请问视频在哪里添加了表面细分修改器？"))
    assert not res.error
    assert res.images == []  # zero image cost
    cands = res.data["candidates"]
    assert len(cands) >= 2
    starts = [c["start"] for c in cands]
    assert any(79.0 <= s <= 83.0 for s in starts)
    assert any(179.0 <= s <= 181.0 for s in starts)
    for a, b in zip(starts, starts[1:]):
        assert abs(b - a) >= APART - 1e-6


def test_bm25_primary_query_weight_0_7_over_expanded_keywords_0_3():
    docs = [
        SearchDoc(10.0, 15.0, "这里讲解玻璃材质的折射率设置。"),
        SearchDoc(50.0, 55.0, "这里讲解塑料材质的反光效果。"),
        SearchDoc(90.0, 95.0, "这里介绍灯光布局与环境贴图。"),
    ]
    hits = BM25Index(docs).search("玻璃材质折射率", expanded_keywords="塑料材质反光", top_k=3)
    assert len(hits) >= 2
    assert hits[0].start == pytest.approx(10.0)
    assert hits[0].score > hits[1].score


# ── 4. Sparse-keyframe dual-channel recall + RRF fusion (P1) ──

def test_rrf_fusion_sparse_keyframe_not_drowned_by_low_idf_asr_noise():
    # Construct a corpus where a generic word ("设置") appears in almost every ASR segment (very low IDF),
    # while the rare visual target ("色散棱镜参数") appears ONLY in a sparse keyframe entry at t=210s.
    asr_docs = [
        SearchDoc(float(i * 15), float(i * 15 + 5), f"第{i}步我们继续检查一下常规设置，保持默认设置即可。")
        for i in range(1, 21)
    ]
    kf_entries = [
        SparseKeyframeEntry(slot_index=0, time=30.0, text="常规面板菜单栏"),
        SparseKeyframeEntry(slot_index=1, time=90.0, text="视图渲染预览窗口"),
        SparseKeyframeEntry(slot_index=2, time=150.0, text="导出路径选择对话框"),
        SparseKeyframeEntry(slot_index=3, time=210.0, text="色散棱镜参数面板 设置=0.85"),
    ]
    kf_index = SparseKeyframeIndex(kf_entries)

    query = "色散棱镜参数设置"
    fused = dual_channel_search(asr_docs, query, keyframe_index=kf_index, top_k=10)
    assert fused, "dual_channel_search must return hits"

    # Under per-channel max-normalization linear blending, the weak low-IDF ASR "设置" hit would
    # get normalized to 1.0 and drown out the sparse keyframe hit. Under RRF + raw-IDF tie-breaking,
    # the sparse-keyframe hit at t=210s MUST rank #1!
    assert fused[0].start == pytest.approx(210.0)
    assert fused[0].source == "keyframe"
    assert "keyframe" in fused[0].channels


def test_rrf_dual_channel_agreement_boosts_and_falls_back_when_kf_empty():
    asr_hits = [
        SearchHit(10.0, 14.0, "普通提到节点", "speech", score=1.2, raw_score=1.2, channels=("asr",)),
        SearchHit(120.0, 125.0, "核心几何节点演示", "speech", score=1.0, raw_score=1.0, channels=("asr",)),
    ]
    kf_hits = [
        SearchHit(121.0, 121.0, "几何节点编辑器核心界面", "keyframe", score=2.5, raw_score=2.5, channels=("keyframe",)),
        SearchHit(240.0, 240.0, "材质节点预览", "keyframe", score=0.9, raw_score=0.9, channels=("keyframe",)),
    ]
    fused = rrf_fuse([("asr", asr_hits), ("keyframe", kf_hits)], k=RRF_K, top_k=5)
    # t≈120-121s appears in BOTH channels -> summed RRF score puts it strictly #1.
    assert 120.0 <= fused[0].start <= 121.0
    assert set(fused[0].channels) == {"asr", "keyframe"}
    assert fused[0].score == pytest.approx(1.0 / (RRF_K + 2) + 1.0 / (RRF_K + 1), abs=1e-5)

    # Graceful fallback to ASR-only when sparse keyframe channel has no hits.
    asr_only = rrf_fuse([("asr", asr_hits), ("keyframe", [])], k=RRF_K, top_k=5)
    assert [h.start for h in asr_only] == [10.0, 120.0]


def test_sparse_keyframe_index_from_job_uses_only_already_extracted_keyframes(tmp_path):
    # Only slots 0 and 2 are "ok" with files on disk; slots 1 and 3 are pending/missing.
    job = _make_job(
        tmp_path,
        duration=100.0,
        n_slots=4,
        statuses=("ok", "pending", "ok", "missing"),
        segments=[Segment(10.0, 14.0, "这里只是普通口播说明。")],
    )
    # Persist a lightweight keyframe index covering all 4 slots.
    SparseKeyframeIndex([
        SparseKeyframeEntry(0, job.slots[0].time, "启动界面"),
        SparseKeyframeEntry(1, job.slots[1].time, "未抽取帧里的隐藏文字"),
        SparseKeyframeEntry(2, job.slots[2].time, "拓扑重构按钮高亮显示"),
        SparseKeyframeEntry(3, job.slots[3].time, "缺失帧里的文字"),
    ]).save(job.root / "keyframe_index.json")

    idx = SparseKeyframeIndex.from_job(job)
    indexed_slots = {e.slot_index for e in idx.entries}
    assert indexed_slots == {0, 2}

    # Verify search_transcript recalls the already-extracted keyframe hit via RRF with zero ffmpeg calls.
    tools = AgentTools(job)
    res = asyncio.run(tools.search_transcript("拓扑重构按钮"))
    assert not res.error and res.count == 1
    assert res.data["hits"][0]["source"] == "keyframe"
    assert "拓扑重构" in res.text
