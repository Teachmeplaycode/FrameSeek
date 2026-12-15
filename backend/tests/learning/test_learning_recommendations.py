"""Offline fixtures only. A fake search receives exactly the same query as a real provider."""
import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError

from modules.learning import Attempt, diagnose, recommend, transcript_candidates

ACCESSES = [1, 2, 3, 1, 4]
FIFO = [[1], [1, 2], [1, 2, 3], [1, 2, 3], [2, 3, 4]]
LRU = [[1], [1, 2], [1, 2, 3], [2, 3, 1], [3, 1, 4]]
BILI = "https://www.bilibili.com/video/BV1234567890"
YOUTUBE = "https://www.youtube.com/watch?v=abCDeF-g123"


def trace(orders=FIFO, **kwargs):
    return Attempt(topic="LRU", capacity=3, accesses=ACCESSES, orders=orders, **kwargs)


def suggestions(attempt, **kwargs):
    result = asyncio.run(recommend(attempt, **kwargs))
    json.dumps(result, allow_nan=False)
    return result


def hit(text, t=0, source="speech"):
    return {"text": text, "t": t, "source": source}


def test_different_observed_mistakes_change_the_explanation_and_video():
    local = transcript_candidates("compare", "课堂录像", [hit("FIFO 与 LRU 对比调入顺序", 31)])
    local += transcript_candidates("queue", "例题", [hit("LRU 命中后更新访问顺序", 4.25, "screen")])
    refresh = suggestions(trace(), local=local)
    fifo = suggestions(trace(policy="fifo"), local=local)
    assert refresh["diagnosis"]["code"] == "missed_refresh"
    assert fifo["diagnosis"]["code"] == "fifo_confusion"
    assert refresh["diagnosis"]["step"] == fifo["diagnosis"]["step"] == 4
    assert refresh["videos"][0]["video_id"] == "queue"
    assert refresh["videos"][0]["seconds"] == 4.25
    assert "命中" in refresh["videos"][0]["reason"]
    assert fifo["videos"][0]["video_id"] == "compare"
    assert "FIFO" in fifo["videos"][0]["reason"]


def test_no_guess_from_final_count_partial_prefix_or_unsubstantiated_label():
    search = AsyncMock()
    for attempt in (trace([], miss_count=4), trace([LRU[-1]]), trace(LRU[:3], policy="fifo"),
                    Attempt(topic="银行家算法", mistake="resource_release")):
        result = suggestions(attempt, allow_web=True, search=search)
        assert result["diagnosis"]["code"] == "insufficient"
        assert result["diagnosis"]["follow_up"]
        assert not result["videos"] and "ask_follow_up" in result["actions"]
    search.assert_not_called()


def test_bypass_recommendations_for_correct_steps_or_an_isolated_counting_error():
    search = AsyncMock()
    assert suggestions(trace(LRU, miss_count=4), allow_web=True, search=search)["actions"] == ["next_question"]
    assert "recount" in suggestions(trace(LRU, miss_count=3), allow_web=True, search=search)["actions"]
    assert diagnose(trace([[1], [2, 1]]))["code"] == "procedure"
    search.assert_not_called()


@pytest.mark.parametrize("rows", [[[1, 1]], [[1, 2, 3, 4]], [[0]] * 6, [[True]]])
def test_reject_malformed_traces(rows):
    with pytest.raises(ValidationError):
        trace(rows)


def test_local_first_best_segment_per_video_no_time_without_meaningful_hit():
    local = transcript_candidates("other", "LRU", [hit("LRU 命中后刷新访问顺序和更新队尾", 65)])
    local += transcript_candidates("here", "LRU", [
        hit("LRU", 3), hit("命中后更新访问顺序", 0, "keyframe"), hit("休息", 99),
    ], current=True)
    local += transcript_candidates("noise", "LRU", [
        hit("其他", 12), hit("LRU", float("inf")), hit("LRU", -1), hit("LRU", True),
        hit("LRU", 20, "metadata"), hit("", 42), hit("LRU", float("nan")),
    ])
    result = suggestions(trace(), local=local)
    assert [item["video_id"] for item in result["videos"]] == ["here", "other"]
    assert result["videos"][0]["seconds"] == 0
    assert result["videos"][0]["evidence_type"] == "keyframe"
    assert "insert_video" in result["actions"]


def test_public_catalog_queries_exclude_grade_path_and_user_text(monkeypatch):
    monkeypatch.setenv("LLM_WEB", "on")
    private = "private-note:/Users/example/课程.md 题号=123 答案=A"
    attempt = Attempt(topic="银行家算法", mistake="resource_release", evidence=private)
    search = AsyncMock(return_value=[
        {"title": "银行家算法 Work 资源释放", "url": BILI + "?t=60&utm_medium=share", "t": 60},
        {"title": "银行家算法", "url": BILI + "?p=1"},
        {"title": "银行家算法 Work", "url": YOUTUBE + "&t=45", "snippet": "归还资源"},
        {"title": "银行家算法", "url": "https://youtu.be/abCDeF-g123?start=812"},
        {"title": "广告", "url": BILI + "?p=2"},
        {"title": "银行家算法", "url": "https://www.youtube.com.not-a-video.org/watch?v=abCDeF-g123"},
        {"title": "银行家算法", "url": "https://someone@www.youtube.com/watch?v=abCDeF-g124"},
        {"title": "银行家算法", "url": "file:///Users/example/课程.md"},
    ])
    result = suggestions(attempt, allow_web=True, search=search)
    assert {call.args[0] for call in search.await_args_list} == {
        "银行家算法 资源释放 归还 site:bilibili.com", "银行家算法 资源释放 归还 site:youtube.com",
    }
    assert result["web_status"] == "ok"
    cards = result["videos"]
    assert [c["url"] for c in cards] == [BILI, YOUTUBE]
    assert all("seconds" not in c and c["evidence_type"] == "metadata" for c in cards)
    assert result["diagnosis"]["code"] == "resource_release"


def test_disabled_network_private_topics_and_untrusted_platform_names_send_nothing(monkeypatch):
    search = AsyncMock()
    monkeypatch.setenv("LLM_WEB", "off")
    assert suggestions(trace(), allow_web=True, search=search)["web_status"] == "off"
    monkeypatch.setenv("LLM_WEB", "on")
    private = Attempt(topic="LRU /private/note.md", mistake="concept", evidence="private")
    assert suggestions(private, allow_web=True, search=search)["web_status"] == "private_topic"
    assert suggestions(trace(), allow_web=True, search=search, platforms=("path/private",))["web_status"] == "off"
    assert suggestions(trace(), search=search)["web_status"] == "off"
    search.assert_not_called()


def test_platform_failure_does_not_suppress_library_or_other_platform(monkeypatch):
    monkeypatch.setenv("LLM_WEB", "on")

    async def mixed(query):
        if "youtube" in query:
            raise TimeoutError("provider detail must not leak")
        return [{"title": "LRU", "url": BILI}, {"title": "LRU", "url": BILI + "?p=2"}]

    local = transcript_candidates("lesson", "LRU", [hit("访问顺序")], url=BILI + "?t=300")
    result = suggestions(trace(), allow_web=True, search=mixed, local=local)
    assert result["web_status"] == "partial"
    assert [c["url"] for c in result["videos"]] == [BILI, BILI + "?p=2"]
    assert result["videos"][0]["source"] == "library"
    assert "provider detail" not in str(result)
    empty = suggestions(trace(), allow_web=True, search=mixed, platforms=("youtube",))
    assert empty["web_status"] == "unavailable"
    assert empty["actions"] == ["open_source", "retry_variant"]


def test_default_search_adapter_uses_existing_provider_and_platform_preferences(monkeypatch):
    from modules.agent import web
    monkeypatch.setenv("LLM_WEB", "on")
    search = AsyncMock(return_value=[web.SearchResult("LRU 命中", YOUTUBE, "更新"), web.SearchResult("LRU", BILI, "")])
    monkeypatch.setattr(web, "search", search)
    result = suggestions(trace(), allow_web=True, platforms=("youtube", "youtube"))
    search.assert_awaited_once_with("LRU 页面置换 命中 访问顺序 site:youtube.com", limit=5)
    assert [item["url"] for item in result["videos"]] == [YOUTUBE]


def test_frame_job_search_uses_real_local_index_and_limits_to_playable_content(tmp_path):
    from modules.frames import FrameJob
    from modules.learning import video_candidates
    from modules.transcript import Segment, Transcript
    from modules.video_source import ResolvedVideo

    video = ResolvedVideo("bilibili", "BV1234567890", BILI, "操作系统课堂", 90, [], playable_duration=40)
    job = FrameJob("session", video, None, tmp_path / "lesson", count=1)
    job.transcript = Transcript("done", "", [
        Segment(2, 4, "开场"),
        Segment(10.5, 14, "LRU 命中后要更新访问顺序"),
        Segment(70, 74, "LRU 命中后刷新访问顺序"),
    ])
    clips = asyncio.run(video_candidates(trace(), job, current=True))
    assert [clip.seconds for clip in clips] == [10.5]
    result = suggestions(trace(), local=clips)
    assert result["videos"][0]["video_id"] == "session"
    assert result["videos"][0]["url"] == BILI
    assert result["videos"][0]["source"] == "current"
    assert not asyncio.run(video_candidates(trace([]), job))


def test_suggestions_keeps_real_evidence_over_stale_lru_hit():
    local = transcript_candidates(
        "v",
        "LRU 页面置换",
        [
            hit("先更新软件，刷新一下网页", 1),
            hit("LRU 页面置换算法，命中时移动到队尾", 50),
        ],
        current=True,
    )
    videos = suggestions(trace(), local=local)["videos"]
    assert len(videos) == 1
    assert videos[0]["seconds"] == 50
    assert "LRU 页面置换算法" in videos[0]["evidence"]


def test_suggestions_empty_when_only_noise():
    local = transcript_candidates(
        "v",
        "LRU 页面置换",
        [hit("先更新软件，刷新一下网页", 1)],
        current=True,
    )
    assert suggestions(trace(), local=local)["videos"] == []


def test_lru_page_replacement_recommends_only_50s_clip():
    title = "LRU 页面置换"
    noise = hit("手游命中率排行榜", 1)
    clips = transcript_candidates("v", title, [noise])
    assert suggestions(trace(), local=clips)["videos"] == []
    clips = transcript_candidates("v", title, [noise, hit("命中后移动到队尾", 50)])
    videos = suggestions(trace(), local=clips)["videos"]
    assert [video["seconds"] for video in videos] == [50]


@pytest.mark.parametrize("attempt,title,noise,lesson", [
    (trace(policy="fifo"), "LRU", "对比两个窗口", "FIFO 是先进先出"),
    (Attempt(topic="银行家算法", mistake="resource_release", evidence="未释放"),
     "银行家算法", "network 连接与归还书籍", "归还资源并更新 Work"),
    (Attempt(topic="死锁", mistake="procedure", evidence="步骤错误"),
     "死锁", "下面看例题步骤", "死锁的必要条件"),
])
def test_generic_focus_word_needs_passage_evidence(attempt, title, noise, lesson):
    clips = transcript_candidates("v", title, [hit(noise, 1), hit(lesson, 7)])
    assert not suggestions(attempt, local=clips[:1])["videos"]
    [video] = suggestions(attempt, local=clips)["videos"]
    assert video["seconds"] == 7
