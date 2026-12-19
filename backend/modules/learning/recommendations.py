"""Rank local timecoded evidence and optional public metadata. No grading side effects."""
from __future__ import annotations

import asyncio
import math
import re
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urlsplit

from .diagnosis import Attempt, LRU_TOPICS, diagnose

if TYPE_CHECKING:
    from modules.frames import FrameJob

# Public queries are constructed only from catalog literals. Unknown or private
# topics still support local retrieval. Do not fall back to the user's wording.
PUBLIC_TOPICS = {
    **dict.fromkeys(LRU_TOPICS, "LRU 页面置换"),
    "银行家算法": "银行家算法", "死锁": "死锁", "二分查找": "二分查找",
    "链表反转": "链表反转", "进程调度": "进程调度", "动态规划": "动态规划",
}
FOCUS = {
    "missed_refresh": ("命中", "访问顺序", "队尾", "刷新", "更新"),
    "fifo_confusion": ("FIFO", "先进先出", "对比", "调入"),
    "resource_release": ("资源释放", "归还", "Work", "Allocation"),
    "procedure": ("步骤", "过程", "推演", "例题"),
    "concept": ("概念", "原理", "基础"),
    "calculation": ("计算", "例题", "验算"),
}
SITES = {"bilibili": "bilibili.com", "youtube": "youtube.com"}

# Search terms improve recall, but generic words such as 更新 and 步骤
# cannot locate a passage on their own, even in a correctly titled video.
PASSAGE_CUES = {
    "missed_refresh": re.compile(r"访问顺序|队尾|最近访问|页面命中|缓存命中|命中.{0,8}(?:刷新|更新|移动|调序)"),
    "fifo_confusion": re.compile(r"(?<![a-z])fifo(?![a-z])|先进先出", re.I),
    "resource_release": re.compile(r"资源释放|释放资源|归还资源|(?<![a-z])allocation(?![a-z])", re.I),
}


@dataclass(frozen=True)
class Clip:
    video_id: str
    title: str
    current: bool
    url: str
    text: str
    seconds: float
    source: str


def transcript_candidates(video_id: str, title: str, hits: Iterable[dict], *,
                          current: bool = False, url: str = "") -> list[Clip]:
    """Adapt AgentTools.search_transcript.data['hits'] for an authorized video."""
    clips = []
    for hit in hits:
        t, text, source = hit.get("t"), hit.get("text"), hit.get("source")
        if not isinstance(text, str) or not text.strip() or source not in ("speech", "screen", "keyframe"):
            continue
        if type(t) not in (int, float) or not 0 <= t < math.inf:
            continue
        clips.append(Clip(video_id, title, current, url, text.strip(), t, source))
    return clips


async def video_candidates(attempt: Attempt, job: FrameJob, *, current: bool = False) -> list[Clip]:
    """Search a job already authorized by the caller. Reads only existing indexes."""
    from modules.agent.tools import AgentTools
    from modules.frames import images

    focus = FOCUS.get(diagnose(attempt)["code"])
    if not focus or images.is_images(job.video):
        return []
    if not isinstance(job.video.title, str) or not isinstance(job.video.canonical_url, str):
        return []
    result = await AgentTools(job, enable_multimodal_embedding=False).search_transcript(attempt.topic, expanded_keywords=" ".join(focus))
    clips = transcript_candidates(job.id, job.video.title, result.data.get("hits", []),
                                  current=current, url=job.video.canonical_url)
    duration = job.video.playable_duration if job.video.playable_duration is not None else job.video.duration
    return [clip for clip in clips if clip.seconds < duration]


def _video(url: str) -> tuple[str, str] | None:
    """Normalize platform aliases and discard trackers, deep links and guessed timestamps."""
    try:
        u = urlsplit(url)
        if u.scheme != "https" or u.username is not None or u.port is not None:
            return None
        query = parse_qs(u.query, max_num_fields=32)
    except ValueError:
        return None
    if u.hostname in ("bilibili.com", "www.bilibili.com", "m.bilibili.com"):
        match = re.fullmatch(r"/video/(BV[A-Za-z0-9]{10}|av[0-9]+)/?", u.path)
        if match:
            part = query.get("p", ["1"])[0]
            if not re.fullmatch(r"[1-9][0-9]{0,4}", part):
                return None
            suffix = "" if part == "1" else "?p=" + part
            return "bilibili", "https://www.bilibili.com/video/" + match[1] + suffix
    if u.hostname == "youtu.be":
        key = u.path.strip("/")
    elif u.hostname in ("youtube.com", "www.youtube.com", "m.youtube.com") and u.path == "/watch":
        key = query.get("v", [""])[0]
    else:
        return None
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", key):
        return "youtube", "https://www.youtube.com/watch?v=" + key
    return None


def _matches(text: str, topic: str) -> bool:
    if topic in LRU_TOPICS:
        return bool(re.search(r"(?<![a-z])lru(?![a-z])|最近最久未使用", text, re.I))
    return topic in text.casefold()


def _rank(attempt: Attempt, code: str, local: Iterable[Clip], remote: list[dict],
          platforms: list[str], limit: int) -> list[dict]:
    topic = attempt.topic.casefold()
    candidates = []

    def add(priority: int, card: dict, text: str, reason: str):
        matches = [word for word in FOCUS[code] if word.casefold() in text.casefold()]
        card["reason"] = reason + "，" + ("涉及" + "、".join(matches) if matches else "主题相关，未核实具体步骤")
        rank = platforms.index(card["platform"]) if card["platform"] in platforms else len(platforms)
        candidates.append(((priority, -len(matches), rank), card))

    cue = PASSAGE_CUES.get(code)
    for clip in local:
        if not clip.video_id:
            continue
        if not _matches(clip.text, topic) and not (
            cue and _matches(clip.title, topic) and cue.search(clip.text)
        ):
            continue
        platform, url = _video(clip.url) or ("local", "")
        add(0 if clip.current else 1, {
            "source": "current" if clip.current else "library", "platform": platform,
            "url": url, "video_id": clip.video_id, "title": clip.title,
            "seconds": clip.seconds, "evidence": clip.text[:240], "evidence_type": clip.source,
        }, clip.text, "本节视频内容命中" if clip.current else "知识库视频内容命中")
    for result in remote:
        title, url = result.get("title"), result.get("url")
        if not isinstance(title, str) or not title.strip() or not isinstance(url, str):
            continue
        target = _video(url)
        if not target or target[0] not in platforms:
            continue
        snippet = str(result.get("snippet") or "")[:400]
        if not _matches(title + " " + snippet, topic):
            continue
        add(2, {"source": "web", "platform": target[0], "url": target[1], "title": title[:180],
                "evidence": snippet[:240] or title[:180], "evidence_type": "metadata"},
            title + " " + snippet, "依据平台标题或摘要，未核实视频片段")

    seen, videos = set(), []
    for _, card in sorted(candidates, key=lambda pair: pair[0]):
        keys = {card.get("video_id"), card["url"]} - {"", None}
        if seen.isdisjoint(keys):
            seen.update(keys)
            videos.append(card)
            if len(videos) >= limit:
                break
    return videos


async def _web_search(query: str) -> list[dict]:
    from modules.agent.web import search
    return [{"title": r.title, "url": r.url, "snippet": r.snippet} for r in await search(query, limit=5)]


async def recommend(attempt: Attempt, *, local: Iterable[Clip] = (), allow_web: bool = False,
                    search: Callable[[str], Awaitable[list[dict]]] | None = None,
                    platforms: tuple[str, ...] = ("bilibili", "youtube"), limit: int = 3) -> dict:
    """Return JSON-ready, source-backed suggestions. Only public terms reach search()."""
    diagnosis = diagnose(attempt)
    code = diagnosis["code"]
    actions = {"correct": ["next_question"], "count": ["open_source", "recount"],
               "insufficient": ["ask_follow_up", "open_source"]}
    if code in actions:
        return {"diagnosis": diagnosis, "videos": [], "actions": actions[code], "web_status": "skipped"}

    sites = list(dict.fromkeys(site for site in platforms if site in SITES))
    topic = PUBLIC_TOPICS.get(attempt.topic.casefold())
    remote, status = [], "off"
    if allow_web is True and sites and not topic:
        status = "private_topic"
    elif allow_web is True and sites:
        from modules.agent.tools import web_enabled
        if web_enabled():
            provider = search or _web_search
            terms = " ".join(FOCUS[code][:2])
            responses = await asyncio.gather(*(
                asyncio.wait_for(provider(f"{topic} {terms} site:{SITES[site]}"), timeout=8)
                for site in sites
            ), return_exceptions=True)
            succeeded = [rows for rows in responses if isinstance(rows, list)]
            remote = [row for rows in succeeded for row in rows[:10] if isinstance(row, dict)]
            status = "ok" if len(succeeded) == len(sites) else ("partial" if succeeded else "unavailable")

    videos = _rank(attempt, code, local, remote, sites, min(10, max(1, limit)))
    return {"diagnosis": diagnosis, "videos": videos, "web_status": status,
            "actions": ["open_source", *(["insert_video"] if videos else []), "retry_variant"]}
