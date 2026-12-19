"""Offline candidate-ranking replay. Run from backend with python -m evals.multimodal_retrieval_eval.

Fixtures use synthetic unit vectors, not measured model outputs. Latencies include
local ranking only. Each candidate costs one frame, each after the first also
costs one re-inspection. No visual verifier or paid inference runs here.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
from time import perf_counter
from typing import Sequence

from modules.agent.multimodal_embedding import rank_vectors
from modules.agent.search_engine import SparseKeyframeEntry, SparseKeyframeIndex, fuse_candidates
from modules.agent.text_search import rank_timed_texts

ARMS = ("baseline", "vector_only", "rrf_hybrid")


@dataclass(frozen=True)
class Document:
    start: float
    end: float
    source: str
    text: str
    vector: tuple[float, ...]


@dataclass(frozen=True)
class Case:
    scenario: str
    question: str
    target_window: tuple[float, float] | None
    documents: tuple[Document, ...]
    query_vector: tuple[float, ...] = (1., 0.)
    query_origin: str = "frozen"


CASES = (
    Case("silent_object", "无对白的片段里，钥匙掉在了哪里？", (23, 26), (
        Document(8, 8, "keyframe", "", (0., 1.)),
        Document(24, 24, "keyframe", "", (1., 0.)),
    )),
    Case("livestream", "直播中展示保温杯的时间", (39, 44), (
        Document(10, 12, "speech", "下一件保温杯", (.6, .8)),
        Document(40, 42, "speech", "现在看杯盖", (.8, .6)),
        Document(41, 41, "keyframe", "保温杯实物", (1., 0.)),
    )),
    Case("dashcam_multi_object", "行车记录中白车和骑手同时出现", (57, 62), (
        Document(10, 10, "keyframe", "白车单独经过", (1., 0.)),
        Document(35, 35, "keyframe", "路口骑手", (.6, .8)),
        Document(60, 60, "keyframe", "白车和骑手同时出现", (.8, .6)),
    )),
    Case("hard_negative", "红色行李箱在哪里？", None, (
        Document(12, 12, "keyframe", "红色工具箱", (.8, .6)),
        Document(45, 45, "keyframe", "黑色行李箱", (1., 0.)),
    )),
)


def _rank(case: Case, arm: str, limit: int):
    vectors = []
    if arm != "baseline":
        vectors = rank_vectors(case.query_vector, [(d.start, d.end, d.vector) for d in case.documents])
        if arm == "vector_only":
            return vectors[:limit]
    texts = [(d.start, d.end, d.text, d.source) for d in case.documents if d.source != "keyframe"]
    frames = SparseKeyframeIndex([
        SparseKeyframeEntry(i, d.start, d.text) for i, d in enumerate(case.documents) if d.source == "keyframe"
    ])
    ranked = rank_timed_texts(texts, case.question, top_k=limit * 2 if len(frames) else limit)
    if not len(frames) and not vectors:
        return ranked
    return fuse_candidates(ranked, frames.search(case.question, top_k=limit * 2), vectors, top_k=limit)


def evaluate(cases: Sequence[Case] = CASES, *, k: int = 3, frame_budget: int = 3,
             reinspect_budget: int = 2) -> dict:
    """Report per-case metrics by query origin. Undefined metrics are null, never counted as successes.

    Error is the closest top-k interval gap to the target in seconds. FPR is
    candidate-level at the query boundary: any proposal on an absent target.
    """
    if k < 1 or frame_budget < 0 or reinspect_budget < 0:
        raise ValueError("invalid retrieval budgets")
    limit = min(k, frame_budget, 1 + reinspect_budget)
    report = {"frozen": [], "rewritten": []}
    for case in cases:
        if case.query_origin not in report:
            raise ValueError("unknown query origin")
        for arm in ARMS:
            start = perf_counter()
            hits = _rank(case, arm, limit)
            first = perf_counter()
            _rank(case, arm, limit)
            repeat = perf_counter()
            target = case.target_window
            error = None
            if target and hits:
                error = min(max(0., target[0] - hit.end, hit.start - target[1]) for hit in hits)
            report[case.query_origin].append({
                "scenario": case.scenario, "query_origin": case.query_origin, "arm": arm,
                "question": case.question, "target_window": target, "k": k,
                "frame_budget": frame_budget, "reinspect_budget": reinspect_budget,
                "candidate_windows": [(hit.start, hit.end) for hit in hits],
                "recall_at_k": float(error == 0) if target else None,
                "localization_error_sec": error, "false_positive_rate": None if target else float(bool(hits)),
                "first_query_ms": (first - start) * 1000, "repeat_query_ms": (repeat - first) * 1000,
                "external_requests": 0, "estimated_cost": 0.,
            })
    return report


if __name__ == "__main__":
    print(json.dumps(evaluate(), ensure_ascii=False, indent=2))
