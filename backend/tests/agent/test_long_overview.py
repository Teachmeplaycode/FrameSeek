"""Swarm overview over hours of footage must use timed sources, not free-form guesses."""
import asyncio
from types import SimpleNamespace

import pytest

from modules.agent.evidence import with_evidence
from modules.agent.run import IMPORT_OVERVIEW_PROMPT, run_agent
from modules.chapters import Chapter, save
from modules.chapters.task import write_record
from modules.frames import FrameJob
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo

DURATION = 31633.834


@pytest.fixture
def video(tmp_path, monkeypatch):
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    monkeypatch.setenv("SWARM_SHARDS", "4")
    job = FrameJob("preview", ResolvedVideo("local", "fixture", "local://fixture", "历史", DURATION, []),
                   None, tmp_path, count=128)
    job.transcript = Transcript("done")
    job.screentext = ScreenText("disabled")
    for s in job.slots:
        s.status = "missing"
    return job


def overview(job, tools=True, question=IMPORT_OVERVIEW_PROMPT):
    # No generation or external calls are needed to cite direct excerpts.
    client = SimpleNamespace(config=SimpleNamespace(model="unused", tools_supported=tools))

    async def collect():
        stream = run_agent(job, client, question, swarm=True, web=False, papers=False,
                           history=[{"role": "assistant", "content": "纯配乐和地图，秦统一"}])
        return [event async for event in with_evidence(stream, job, question)]

    events = asyncio.run(collect())
    assert events[-1]["type"] == "run.completed"
    assert events[-1]["usage"]["known_completion"] == 0
    assert all(e["summary"]["failed"] == 0 for e in events if e["type"] == "evidence.checked")
    return events, "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")


def test_swarm_overview_uses_all_chapters_and_the_end_despite_dense_opening(video):
    video.transcript.segments = [Segment(t, t + 2, f"内容片段{t}") for t in range(0, 31620, 3)]
    video.transcript.segments.append(Segment(31628, 31630, "片尾句"))
    save(video.root, "done", [Chapter(i*DURATION/15, (i+1)*DURATION/15, f"主题{i:02}", "目录")
                              for i in range(15)])
    events, text = overview(video)
    notes = [e for e in events if e["type"] == "assistant.observation.delta"]
    assert len(notes) == 4
    assert all("原声" in e["delta"] for e in notes)
    assert all(f"主题{i:02}" in text for i in range(15))
    assert "片尾句" in text and "[原声 527:08]" in text
    assert "纯配乐" not in text and "秦统一" not in text
    assert "播放顺序" in text
    checked = next(e["items"] for e in events if e["type"] == "evidence.checked")
    assert [e["start"] for e in checked] == sorted(e["start"] for e in checked)
    assert {int(e["start"] * 4 / DURATION) for e in checked} == set(range(4))


def test_partial_transcript_marks_gaps_and_never_promotes_an_empty_chapter(video):
    video.transcript.segments = [Segment(123, 125, "零星句子"), Segment(15820, 15821, "片段")]
    save(video.root, "done", [Chapter(i*DURATION/4, (i+1)*DURATION/4, name, "臆测")
                              for i, name in enumerate(["片头", "纯配乐", "剧情", "秦统一"])])
    events, text = overview(video, tools=False)
    assert "零星句子" in text and "缺口" in text
    assert "131:48" in text and "395:25" in text
    assert "纯配乐" not in str(events) and "秦统一" not in str(events) and "臆测" not in str(events)


def test_waits_past_first_frames_then_reloads_chapters_and_captions(video, monkeypatch):
    for s in video.slots[:37]:
        s.status = "ok"
        video.frame_path(s.index).write_bytes(b"cached")
    video.transcript.status = "running"
    video.screentext.status = "running"
    waits = []

    async def arrive(seconds):
        waits.append(seconds)
        video.transcript.status = "done"
        video.screentext = ScreenText("done", segments=[Caption(i, i + 2, "新字幕", "bottom")
                                                       for i in range(0, 31631, 120)])
        save(video.root, "done", [Chapter(i*DURATION/4, (i+1)*DURATION/4, f"补充章节{i}", "")
                                  for i in range(4)])

    monkeypatch.setattr(asyncio, "sleep", arrive)
    events, text = overview(video)
    assert waits and "补充章节3" in text and "新字幕" in text and "[画面文字 " in text
    assert any("等待" in e.get("step", "") for e in events)


def test_gap_across_shard_boundary_is_not_hidden_by_two_shorter_halves(video):
    # 131:48 is the first boundary. Neither half of this 419-second gap
    # would reach the five-minute threshold if measured per shard.
    video.transcript.segments = [
        Segment(t, t + 1, "原文") for t in range(0, int(DURATION), 60)
        if not 7740 <= t < 8100
    ]
    events, text = overview(video)
    assert "当前材料不完整" in text
    previews = [e["delta"] for e in events if e["type"] == "assistant.observation.delta"]
    assert "128:01–131:48" in previews[0]
    assert "131:48–135:00" in previews[1]
    assert "1 处缺口" in events[-1]["summary"]


def test_timeout_gives_only_frame_links_and_explicit_gaps(video, monkeypatch):
    video.transcript.status = "running"
    video.slots[0].status = "ok"
    video.frame_path(0).write_bytes(b"cached")
    waits = []

    async def no_progress(seconds):
        waits.append(seconds)
        assert sum(waits) <= 60

    monkeypatch.setattr(asyncio, "sleep", no_progress)
    events, text = overview(video)
    assert 0 < sum(waits) <= 60
    assert "缺口" in text and "转写" in text and "重试" in text
    assert "[原声 " not in text and "纯配乐" not in str(events)
    assert len([e for e in events if e["type"] == "assistant.observation.completed"]) == 4


def test_no_untrusted_markers_in_chapter_or_transcript_and_no_stale_claims(video):
    write_record(video.root, {"status": "done", "provisional": True, "incomplete_chapters": [0],
                              "chapters": [{"start": 0, "end": DURATION, "title": "错误目录"}]})
    video.transcript.segments = [Segment(27600, 27603, "实际内容 [原声 00:01]"), Segment(99999, 100000, "越界")]
    _, text = overview(video)
    assert "错误目录" not in text and "越界" not in text
    assert "[原声 460:00]" in text and "[原声 00:01]" not in text


def test_clip_and_topic_specific_questions_keep_the_interactive_agent():
    from modules.agent.long_overview import applies
    assert applies(DURATION, "请总结一下这个视频的主要内容。", None)
    assert not applies(300, IMPORT_OVERVIEW_PROMPT, None)
    assert not applies(DURATION, "总结一下片尾的拍摄手法", None)
    assert not applies(DURATION, "总结", "核实")


def test_missing_chapters_and_hidden_previews_still_cover_the_tail(video, monkeypatch):
    monkeypatch.setenv("ACTIVE_STREAM_COT", "off")
    video.transcript.segments = [Segment(1, 2, "开头"), Segment(2, 3, "相邻"),
                                 Segment(31625, 31626, "片尾")]
    events, text = overview(video)
    assert "开头 相邻" in text and "[原声 527:05] 「片尾」" in text
    assert not any(e["type"].startswith("assistant.observation") for e in events)
