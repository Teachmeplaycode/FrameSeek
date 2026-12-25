"""Queries issued while earlier speech chunks are still being recognized (#313)."""
import asyncio

import pytest

from modules.agent.tools import AgentTools
from modules.frames import FrameJob
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo


def make_tools(tmp_path, transcript):
    video = ResolvedVideo("local", "fixture", "", "并发转写", 360, [])
    job = FrameJob("fixture", video, None, tmp_path / "job", count=2)
    job.transcript = transcript
    return AgentTools(job, enable_multimodal_embedding=False)


def read(tools, start=0, end=5):
    return asyncio.run(tools.run("read_transcript", {"start": start, "end": end}))


def search(tools, query):
    return asyncio.run(tools.run("search_transcript", {"query": query}))


def test_batch_second_chunk_visible_before_first_does_not_imply_silence(tmp_path):
    speech = Transcript("running", segments=[Segment(180.125, 190, "独立标记第2块")])
    tools = make_tools(tmp_path, speech)
    early = read(tools)
    assert early.count == 0 and "尚未就绪" in early.text and "没有语音" not in early.text
    assert "独立标记第2块" in read(tools, 180, 185).text

    speech.segments.insert(0, Segment(.125, 4, "独立标记第1块"))
    assert "[00:00] 独立标记第1块" in read(tools).text
    speech.status = "done"
    assert read(tools).text == "[00:00] 独立标记第1块"


@pytest.mark.parametrize(("status", "notice"), [
    ("pending", "尚未就绪"), ("running", "尚未就绪"), ("failed", "转写失败"), ("unavailable", "转写不可用"),
])
@pytest.mark.parametrize("late_chunk", [False, True])
def test_batch_read_distinguishes_missing_speech_from_silence(tmp_path, status, notice, late_chunk):
    speech = Transcript(status, segments=[Segment(183, 184, "后面的片段")] if late_chunk else [])
    result = read(make_tools(tmp_path, speech))
    assert result.count == 0 and not result.error
    assert notice in result.text and "没有语音" not in result.text


@pytest.mark.parametrize(("status", "notice"), [
    ("pending", "尚未就绪"), ("running", "尚未就绪"), ("failed", "转写失败"), ("unavailable", "转写不可用"),
])
@pytest.mark.parametrize("late_chunk", [False, True])
def test_incomplete_search_has_no_whole_video_negative(tmp_path, status, notice, late_chunk):
    speech = Transcript(status, segments=[Segment(183, 184, "后面的片段")] if late_chunk else [])
    tools = make_tools(tmp_path, speech)
    result = search(tools, "冰川")
    assert not result.error and result.count == 0
    assert notice in result.text and "不能据此判断全片" in result.text
    assert "没有语音转写" not in result.text and "都没有找到" not in result.text
    assert "已就绪" in result.summary


def test_incomplete_search_keeps_similar_candidate_separate_from_later_exact_match(tmp_path):
    speech = Transcript("running", segments=[Segment(180.125, 190, "独立标记第2块")])
    tools = make_tools(tmp_path, speech)
    early = search(tools, "独立标记第1块")
    assert early.count == 1 and "尚未就绪" in early.text
    assert "〔相关候选〕独立标记第2块" in early.text and "不能当作原句" in early.text
    candidate = early.data["hits"][0]
    assert candidate["t"] == 180.125 and candidate["source"] == "speech" and candidate["related_only"]

    speech.segments.insert(0, Segment(.125, 4, "独立标记第1块"))
    ready = search(tools, "独立标记第1块")
    assert ready.count == 2 and "[00:00] 独立标记第1块" in ready.text
    exact, similar = ready.data["hits"]
    assert exact["t"] == .125 and exact["source"] == "speech" and not exact.get("related_only")
    assert similar["related_only"] and similar["text"] == "独立标记第2块"


def test_partial_coverage_reports_the_gap_without_casting_doubt_on_completed_ranges(tmp_path):
    speech = Transcript("failed", segments=[Segment(.125, 4, "温度下降"), Segment(183, 184, "气压上升")],
                        coverage={"transcribed": [[0, 120], [180, 360]], "silence": [[120, 130]], "failed": [[130, 180]]})
    tools = make_tools(tmp_path, speech)
    assert read(tools).text == "[00:00] 温度下降"
    assert "没有语音" in read(tools, 121, 129).text
    partial = read(tools, 125, 185)
    assert partial.count == 1 and "气压上升" in partial.text
    assert "02:10.00–03:00.00" in partial.text and "转写失败" in partial.text
    assert "02:12.00–02:15.00" in read(tools, 132, 135).text
    for query in ("冰川", "温度下降"):
        result = search(tools, query)
        assert "02:10.00–03:00.00" in result.text and "转写失败" in result.text


@pytest.mark.parametrize("status", ["running", "failed", "none"])
def test_captions_remain_available_regardless_of_speech_state(tmp_path, status):
    tools = make_tools(tmp_path, Transcript(status))
    tools.job.screentext = ScreenText("done", segments=[Caption(1, 4, "冰川融化", "bottom")])
    hit = search(tools, "冰川")
    assert hit.count == 1 and hit.data["hits"][0]["source"] == "screen"
    assert not hit.data["hits"][0].get("related_only")
    for result in (hit, read(tools)):
        assert "[00:01] 〔字幕〕冰川融化" in result.text
        if status == "none":
            assert "尚未就绪" not in result.text and "转写失败" not in result.text
        else:
            assert ("尚未就绪" if status == "running" else "转写失败") in result.text


def test_short_speech_gap_across_a_minute_is_not_rounded_away(tmp_path):
    speech = Transcript("running", coverage={"transcribed": [[0, 59.999], [60.001, 360]], "silence": []})
    tools = make_tools(tmp_path, speech)
    for result in (read(tools, 59, 61), search(tools, "冰川")):
        assert "00:59.999–01:00.001" in result.text


def test_no_audio_track_is_not_reported_as_still_processing(tmp_path):
    tools = make_tools(tmp_path, Transcript("none"))
    for result in (read(tools), search(tools, "冰川")):
        assert result.count == 0 and "没有语音转写" in result.text
        assert "尚未就绪" not in result.text and "转写失败" not in result.text
