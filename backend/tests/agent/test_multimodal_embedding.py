"""Offline contract tests for #319. No real provider, credentials or frame decoding."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json

import httpx
import pytest

from evals.multimodal_retrieval_eval import ARMS, CASES, evaluate
from modules.accounts import visitors
from modules.agent import multimodal_embedding as mm
from modules.agent.active_tools import ActiveVideoTools
from modules.agent.search_engine import RRF_K, SearchHit, SparseKeyframeEntry, SparseKeyframeIndex, rrf_fuse
from modules.agent.state import VideoAgentState
from modules.agent.tools import AgentTools
from modules.frames import FrameJob
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo


@pytest.fixture(autouse=True)
def offline_transport(monkeypatch):
    for name in ("MULTIMODAL_EMBEDDING_ENABLED", "MULTIMODAL_EMBEDDING_MODEL",
                 "MULTIMODAL_EMBEDDING_DIMENSIONS", "MULTIMODAL_EMBEDDING_CONTENT_VERSION",
                 "PUBLIC_DEMO", "OFFLINE_MODE", "HF_HUB_OFFLINE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("DASHSCOPE_API_KEY", "fixture-only")
    calls = []

    def handle(request):
        assert request.method == "POST" and str(request.url) == mm.ENDPOINT
        assert request.headers["Authorization"] == "Bearer fixture-only"
        payload = json.loads(request.content)
        calls.append(payload)
        dim = payload["parameters"]["dimension"]
        rows = []
        for index, content in enumerate(payload["input"]["contents"]):
            # The last frame ranks first. Deliberately vary magnitude and response order.
            pair = [9, 12] if content == {"image": "data:image/jpeg;base64,Zmlyc3Q="} else [1, 0]
            rows.append({"index": index, "embedding": pair + [0] * (dim - 2)})
        return httpx.Response(200, json={"output": {"embeddings": rows[::-1]}})

    transport = httpx.MockTransport(handle)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", transport.handle_async_request)
    return calls


@pytest.fixture
def job(tmp_path):
    video = ResolvedVideo("local", "clip", "", "fixture", 40, [])
    job = FrameJob("j319", video, None, tmp_path / "j319", count=2)
    for slot, data in zip(job.slots, [b"first", b"second"]):
        slot.status = "ok"
        job.frame_path(slot.index).write_bytes(data)
    job.transcript = Transcript("done", "", [Segment(1, 3, "钥匙"), Segment(20, 21, "抽屉")])
    SparseKeyframeIndex([SparseKeyframeEntry(1, 30, "钥匙")]).save(job.root / "keyframe_index.json")
    return job


def scout(tools, **kwargs):
    state = VideoAgentState(video_id=tools.job.id, video_duration=40.)
    result = asyncio.run(ActiveVideoTools(tools, state).scout_timeline(**kwargs))
    assert not result.images and not state.seen_spans
    return result, state


def search(job, **options):
    return asyncio.run(mm.vector_candidates(job, "钥匙", AgentTools(job)._texts(), **options))


@pytest.mark.parametrize("mode", ["default", "explicit_off", "missing_key", "OFFLINE_MODE",
                                  "HF_HUB_OFFLINE", "no_visitor", "invalid_dimensions"])
def test_zero_requests_and_identical_baseline(job, offline_transport, monkeypatch, mode):
    local = AgentTools(job, enable_multimodal_embedding=False)
    baseline = asyncio.run(local.search_transcript("钥匙"))
    original = scout(local, query="钥匙")[0]
    assert {hit["source"] for hit in baseline.data["hits"]} == {"speech", "keyframe"}
    enabled = None
    if mode != "default":
        monkeypatch.setenv("MULTIMODAL_EMBEDDING_ENABLED", "1")
    if mode in ("OFFLINE_MODE", "HF_HUB_OFFLINE"):
        monkeypatch.setenv(mode, "1")
        enabled = True
    elif mode == "missing_key":
        monkeypatch.delenv("DASHSCOPE_API_KEY")
    elif mode == "explicit_off":
        enabled = False
    elif mode == "no_visitor":
        monkeypatch.setenv("PUBLIC_DEMO", "1")
    elif mode == "invalid_dimensions":
        monkeypatch.setenv("MULTIMODAL_EMBEDDING_DIMENSIONS", "bad")
    tools = AgentTools(job, enable_multimodal_embedding=enabled)
    assert asyncio.run(tools.search_transcript("钥匙")) == baseline
    assert scout(tools, query="钥匙")[0] == original
    info = mm.describe_embedding_disclosure(job, "钥匙", tools._texts(), enable_multimodal_embedding=enabled)
    assert not info["enabled"] and info["estimated_requests"] == info["estimated_tokens"] == 0
    assert offline_transport == [] and not (job.root / mm.CACHE_FILE).exists()


@pytest.mark.parametrize("failure", ["429", "timeout", "wrong_dimension", "missing_row", "zero_vector"])
def test_failed_provider_preserves_both_channels(job, monkeypatch, failure):
    baseline = AgentTools(job, enable_multimodal_embedding=False)
    expected = asyncio.run(baseline.search_transcript("钥匙"))
    expected_scout = scout(baseline, query="钥匙")[0]
    calls = []

    def fail(request):
        calls.append(request)
        if failure == "timeout":
            raise httpx.ReadTimeout("synthetic")
        if failure == "429":
            return httpx.Response(429)
        dim = 1 if failure == "wrong_dimension" else 1024
        count = len(json.loads(request.content)["input"]["contents"])
        rows = [{"index": i, "embedding": [0 if failure == "zero_vector" else 1] * dim}
                for i in range(count - int(failure == "missing_row"))]
        return httpx.Response(200, json={"output": {"embeddings": rows}})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", httpx.MockTransport(fail).handle_async_request)
    tools = AgentTools(job, enable_multimodal_embedding=True)
    assert asyncio.run(tools.search_transcript("钥匙")) == expected
    assert scout(tools, query="钥匙")[0] == expected_scout
    assert len(calls) == 2 and not (job.root / mm.CACHE_FILE).exists()


def test_disclosure_matches_payload_and_incremental_cache(job, offline_transport, monkeypatch):
    monkeypatch.setenv("MULTIMODAL_EMBEDDING_ENABLED", "1")

    def preflight():
        return mm.describe_embedding_disclosure(job, "钥匙", AgentTools(job)._texts())

    first = preflight()
    assert not offline_transport and not (job.root / mm.CACHE_FILE).exists()
    assert first["sends_query"] and first["transcript_snippets"] == [(1, 3, "speech"), (20, 21, "speech")]
    assert first["selected_keyframes_sec"] == [10, 30] and first["estimated_requests"] == 1
    assert first["estimated_tokens"] > 1024 and "fixture-only" not in str(first)
    assert search(job)
    assert len(offline_transport) == 1
    payload = offline_transport[0]
    assert payload["parameters"] == {"dimension": 1024}
    assert payload["model"] == "qwen3-vl-embedding"
    contents = payload["input"]["contents"]
    assert contents[:3] == [{"text": "钥匙"}, {"text": "钥匙"}, {"text": "抽屉"}]
    assert contents[3] == {"image": "data:image/jpeg;base64,Zmlyc3Q="}
    assert preflight()["estimated_requests"] == preflight()["estimated_tokens"] == 0
    assert search(job) and len(offline_transport) == 1
    job.transcript.segments[0] = Segment(1, 3, "新字幕")
    assert preflight()["transcript_snippets"] == [(1, 3, "speech")]
    assert search(job) and offline_transport[-1]["input"]["contents"] == [{"text": "新字幕"}]
    job.frame_path(1).write_bytes(b"changed")
    assert preflight()["selected_keyframes_sec"] == [30]
    assert search(job) and offline_transport[-1]["input"]["contents"] == [{"image": "data:image/jpeg;base64,Y2hhbmdlZA=="}]
    assert len(offline_transport) == 3
    assert asyncio.run(mm.vector_candidates(job, "另一个问题", AgentTools(job)._texts()))
    assert offline_transport[-1]["input"]["contents"] == [{"text": "另一个问题"}]
    db = (job.root / mm.CACHE_FILE).read_bytes()
    for secret in ("fixture-only", "新字幕", "另一个问题", "Y2hhbmdlZA=="):
        assert secret.encode() not in db


def test_user_media_partition_and_selective_purge(job, offline_transport, monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("MULTIMODAL_EMBEDDING_ENABLED", "true")
    original = mm.media_fingerprint(job)

    def lookup(user, clip, expected):
        token = visitors.current.set(user)
        try:
            job.video.video_id = clip
            assert search(job)
            assert len(offline_transport) == expected
        finally:
            visitors.current.reset(token)

    lookup("a", "clip", 1)
    lookup("b", "clip", 2)
    lookup("a", "other", 3)
    lookup("a", "clip", 3)
    assert mm.purge_cache(job.root, user_scope="a", media_fingerprint=original) == 5
    lookup("a", "other", 3)
    lookup("b", "clip", 3)
    lookup("a", "clip", 4)
    assert mm.purge_cache(job.root, media_fingerprint=original) == 10
    lookup("a", "other", 4)
    lookup("b", "clip", 5)
    assert mm.purge_cache(job.root, user_scope="a") == 5
    lookup("b", "clip", 5)
    lookup("a", "other", 6)
    with pytest.raises(ValueError):
        mm.purge_cache(job.root)


@pytest.mark.parametrize(("setting", "value"), [
    ("MODEL", "qwen3-vl-embedding-next"), ("DIMENSIONS", "512"), ("CONTENT_VERSION", "2"),
])
def test_model_dimensions_and_content_version_are_part_of_key(job, offline_transport, monkeypatch, setting, value):
    assert search(job, enable_multimodal_embedding=True)
    monkeypatch.setenv("MULTIMODAL_EMBEDDING_" + setting, value)
    assert search(job, enable_multimodal_embedding=True)
    assert search(job, enable_multimodal_embedding=True)
    assert len(offline_transport) == 2
    assert len(offline_transport[-1]["input"]["contents"]) == 5
    if setting == "DIMENSIONS":
        assert offline_transport[-1]["parameters"] == {"dimension": 512}
    monkeypatch.delenv("MULTIMODAL_EMBEDDING_" + setting)
    assert search(job, enable_multimodal_embedding=True) and len(offline_transport) == 2


def test_start_and_end_independently_invalidate_only_one_segment(job, offline_transport, monkeypatch):
    monkeypatch.setenv("MULTIMODAL_EMBEDDING_ENABLED", "1")
    for start, end in [(1, 3), (2, 3), (2, 4), (1, 3)]:
        job.transcript.segments[0] = Segment(start, end, "钥匙")
        assert search(job)
    assert [len(req["input"]["contents"]) for req in offline_transport] == [5, 1, 1]


def test_vector_only_silent_frames_and_range_limit(job, offline_transport):
    job.transcript = None
    (job.root / "keyframe_index.json").unlink()
    tools = AgentTools(job, enable_multimodal_embedding=True)
    scout(tools, query="")
    assert not offline_transport
    result, state = scout(tools, query="钥匙", start_sec=15, end_sec=35)
    assert result.count == 1 and "核验" in result.text
    assert offline_transport[0]["input"]["contents"] == [{"text": "钥匙"}, {"image": "data:image/jpeg;base64,c2Vjb25k"}]
    for hit in (result.data["candidates"][0], state.scout_candidates[0]):
        assert hit["start"] == hit["end"] == 30
        assert hit["source"] == "vector_candidate" and hit["requires_raw_verification"] is True
    classic = asyncio.run(tools.search_transcript("钥匙"))
    assert "view_frames" in classic.text
    hits = classic.data["hits"]
    assert [h["t"] for h in hits] == [10, 30]
    assert [h["score"] for h in hits] == pytest.approx([.6, 1])
    assert all(not h["text"] and h["requires_raw_verification"] for h in hits)
    assert len(offline_transport[-1]["input"]["contents"]) == 1


def test_rrf_three_votes_keep_verification_even_if_bm25_is_representative():
    asr = [SearchHit(3, 4, "别处", "speech", 90, 90), SearchHit(30, 32, "语音", "speech", 60, 60)]
    frames = [SearchHit(31, 31, "标签", "keyframe", 50, 50)]
    vectors = mm.rank_vectors([1, 0], [(28, 28, [1, 0]), (31.5, 31.5, [.6, .8]), (70, 70, [-1, 0])])
    assert len(vectors) == 1
    hits = rrf_fuse([("asr", asr), ("keyframe", frames), ("vector", vectors)])
    best = hits[0]
    assert best.channels == ("asr", "keyframe", "vector")
    assert (best.start, best.end) == (28, 32)
    assert best.score == round(2 / (RRF_K + 1) + 1 / (RRF_K + 2), 6)
    assert best.source == "vector_candidate" and best.meta["requires_raw_verification"]
    assert best.text == "" and hits[1].source == "speech"


def test_three_arm_evaluation_controls_metrics_and_separate_rewrites(offline_transport, monkeypatch):
    monkeypatch.setenv("MULTIMODAL_EMBEDDING_ENABLED", "1")
    rewritten = replace(CASES[0], question="找钥匙", query_origin="rewritten")
    report = evaluate((*CASES, rewritten), k=3, frame_budget=2, reinspect_budget=0)
    assert len(report["frozen"]) == 12 and len(report["rewritten"]) == 3
    assert {r["question"] for r in report["rewritten"]} == {"找钥匙"}
    assert {c.scenario for c in CASES} == {"silent_object", "livestream", "dashcam_multi_object", "hard_negative"}
    for case in (*CASES, rewritten):
        rows = [row for row in report[case.query_origin] if row["scenario"] == case.scenario]
        assert [r["arm"] for r in rows] == list(ARMS)
        for row in rows:
            assert row["question"] == case.question and row["target_window"] == case.target_window
            assert row["frame_budget"] == 2 and row["reinspect_budget"] == 0 and row["k"] == 3
            assert row["external_requests"] == row["estimated_cost"] == 0
            assert min(row["first_query_ms"], row["repeat_query_ms"]) >= 0
            assert len(row["candidate_windows"]) <= 1
            if case.target_window:
                assert row["recall_at_k"] in (0, 1) and row["false_positive_rate"] is None
            else:
                assert row["recall_at_k"] is row["localization_error_sec"] is None
                assert row["false_positive_rate"] == 1
    silent, vector, hybrid = report["frozen"][:3]
    assert silent["recall_at_k"] == 0 and vector["recall_at_k"] == hybrid["recall_at_k"] == 1
    assert report["frozen"][7]["localization_error_sec"] == 47
    assert evaluate(k=3, frame_budget=1)["frozen"][7]["recall_at_k"] == 0
    assert evaluate(k=3, frame_budget=2)["frozen"][7]["recall_at_k"] == 1
    assert not offline_transport


def test_warm_cache_is_bypassed_offline_and_verification_survives_tool_fusion(job, offline_transport, monkeypatch):
    job.transcript.segments.append(Segment(30, 32, "钥匙"))
    tools = AgentTools(job, enable_multimodal_embedding=True)
    result = asyncio.run(tools.search_transcript("钥匙"))
    best = max(result.data["hits"], key=lambda hit: hit["score"])
    assert best["channels"] == ["asr", "keyframe", "vector"]
    assert best["source"] == "vector_candidate" and best["requires_raw_verification"]
    active, state = scout(tools, query="钥匙", top_k=1)
    assert active.data["candidates"][0]["channels"] == best["channels"]
    assert state.scout_candidates[0]["requires_raw_verification"]
    assert len(offline_transport) == 1
    monkeypatch.setenv("OFFLINE_MODE", "1")
    assert search(job, enable_multimodal_embedding=True) == []
    baseline = asyncio.run(tools.search_transcript("钥匙"))
    assert all(hit["source"] != "vector_candidate" for hit in baseline.data["hits"])
    assert len(offline_transport) == 1


def test_partial_batch_rate_limit_returns_no_vectors_and_retry_only_sends_misses(job, offline_transport, monkeypatch):
    monkeypatch.setenv("MULTIMODAL_EMBEDDING_ENABLED", "1")
    job.transcript.segments = [Segment(i, i + .5, f"字幕{i}") for i in range(12)]
    batches = []

    def limited(request):
        contents = json.loads(request.content)["input"]["contents"]
        batches.append(contents)
        if len(batches) == 2:
            return httpx.Response(429)
        rows = [{"index": i, "embedding": [1] * 1024} for i in range(len(contents))]
        return httpx.Response(200, json={"output": {"embeddings": rows}})

    assert mm.describe_embedding_disclosure(job, "钥匙", AgentTools(job)._texts())["estimated_requests"] == 2
    assert search(job, transport=httpx.MockTransport(limited)) == []
    assert [len(b) for b in batches] == [10, 5]
    disclosure = mm.describe_embedding_disclosure(job, "钥匙", AgentTools(job)._texts())
    assert disclosure["estimated_requests"] == 1 and not disclosure["sends_query"]
    assert search(job)
    assert len(offline_transport) == 1 and offline_transport[0]["input"]["contents"] == batches[1]
    assert search(job) and len(offline_transport) == 1


def test_selection_caps_and_only_explicitly_allowed_materials(job, offline_transport):
    for added in job.add_slots(list(range(1, 27, 2))):
        job.slots[added].status = "ok"
        job.frame_path(added).write_bytes(b"extra")
    data = [(i, i + .1, "字幕" * 600, "screen") for i in range(100)]
    data.append((1, 2, "私有章节", "chapter"))
    info = mm.describe_embedding_disclosure(job, "钥匙", data, enable_multimodal_embedding=True)
    assert len(info["transcript_snippets"]) == mm.MAX_SNIPPETS
    assert len(info["selected_keyframes_sec"]) == mm.MAX_FRAMES
    assert not offline_transport
    assert asyncio.run(mm.vector_candidates(job, "钥匙", data, enable_multimodal_embedding=True))
    assert len(offline_transport) == info["estimated_requests"]
    for payload in offline_transport:
        batch = payload["input"]["contents"]
        assert len(batch) <= 10
        assert all(len(item.get("text", "")) <= 512 and item.get("text") != "私有章节" for item in batch)
