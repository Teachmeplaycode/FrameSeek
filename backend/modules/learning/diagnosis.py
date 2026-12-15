"""Process evidence for feedback. Never infer a method from just a final answer."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

# Preserve exact page IDs across JSON and the JavaScript client.
MAX_SAFE_INTEGER = 2**53 - 1
Page = Annotated[int, Field(ge=0, le=MAX_SAFE_INTEGER, strict=True)]
Order = Annotated[list[Page], Field(min_length=1, max_length=64)]


class Attempt(BaseModel):
    """orders[i] is the learner's oldest-to-newest order after accesses[i].

    Physical page frames alone don't encode recency. Pass no orders when only
    the final page frames are available. Generic mistakes come from the grader
    with an observed step, never from parsing free-form private text here.
    """
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    topic: str = Field(min_length=1, max_length=120)
    mistake: Literal["concept", "procedure", "calculation", "resource_release"] | None = None
    evidence: str = Field(default="", max_length=600)
    accesses: list[Page] = Field(default_factory=list, max_length=256)
    capacity: int = Field(default=3, ge=1, le=64, strict=True)
    orders: list[Order] = Field(default_factory=list, max_length=256)
    policy: Literal["fifo", "lru"] | None = None  # only if explicitly stated by the learner
    miss_count: int | None = Field(default=None, ge=0, le=MAX_SAFE_INTEGER, strict=True)

    @model_validator(mode="after")
    def valid_trace(self):
        if len(self.orders) > len(self.accesses):
            raise ValueError("each order requires an access")
        for row in self.orders:
            if len(row) > self.capacity or len(row) != len(set(row)):
                raise ValueError("invalid page order")
        return self


LRU_TOPICS = {"lru", "lru页面置换", "lru页面置换算法", "最近最久未使用算法"}


def _trace(attempt: Attempt, *, fifo: bool) -> tuple[list[list[int]], int]:
    rows, queue, misses = [], [], 0
    for page in attempt.accesses:
        if page in queue:
            if not fifo:
                queue.remove(page)
                queue.append(page)
        else:
            misses += 1
            if len(queue) == attempt.capacity:
                queue.pop(0)
            queue.append(page)
        rows.append(queue.copy())
    return rows, misses


def _lru(attempt: Attempt) -> dict:
    expected, misses = _trace(attempt, fifo=False)
    observed = attempt.orders
    # A final frame set or a trace with skipped rows cannot be treated as a
    # complete oldest-to-newest prefix beginning at access 1.
    seen = set()
    for i, row in enumerate(observed):
        seen.add(attempt.accesses[i])
        if len(row) != len(expected[i]) or not seen.issuperset(row):
            return {"code": "insufficient", "reason": "提供的顺序表与访问步骤没有对齐。",
                    "follow_up": "请从第一次访问开始，按最久到最近的顺序填写每一步。"}
    first = next((i for i, row in enumerate(observed) if row != expected[i]), None)
    if first is None:
        if observed and len(observed) == len(expected):
            if attempt.miss_count is not None and attempt.miss_count != misses:
                return {"code": "count", "reason": "各步访问顺序正确，请只统计页面不在内存中的访问。"}
            return {"code": "correct", "reason": "已提交的访问顺序与 LRU 一致。"}
        return {"code": "insufficient", "reason": "现有记录不足以区分访问顺序和置换策略。",
                "follow_up": "命中一个已有页面时，你会把它移到最近访问的一端吗？请写出命中前后的顺序。"}

    page = attempt.accesses[first]
    at = f"第 {first + 1} 次访问页面 {page}"
    fifo, _ = _trace(attempt, fifo=True)
    if attempt.policy == "fifo" and observed == fifo[:len(observed)]:
        return {"code": "fifo_confusion", "step": first + 1,
                "reason": f"{at}后，你标明的 FIFO 调入顺序开始与 LRU 访问顺序不同。"}
    if first and page in expected[first - 1] and observed[first] == expected[first - 1]:
        # The same row can result from a single lapse or applying FIFO throughout.
        # Report the observable missed refresh unless there is explicit policy evidence.
        return {"code": "missed_refresh", "step": first + 1,
                "reason": f"{at}时命中，但最近访问顺序没有更新，需要把它移到队尾。"}
    return {"code": "procedure", "step": first + 1, "reason": f"{at}后的顺序首次偏离 LRU，请对照这一步。"}


def diagnose(attempt: Attempt) -> dict:
    if attempt.topic.casefold() in LRU_TOPICS:
        return _lru(attempt)
    if attempt.mistake and attempt.evidence:
        return {"code": attempt.mistake, "reason": attempt.evidence}
    return {"code": "insufficient", "reason": "尚缺能定位错误的作答步骤。",
            "follow_up": "能补充你不确定的那一步，以及当时使用的规则吗？"}
