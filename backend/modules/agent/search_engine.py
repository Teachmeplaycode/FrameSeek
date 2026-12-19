"""BM25 IDF transcript search, 6.0s temporal NMS, sparse-keyframe indexing, and RRF fusion.

Shared by `tools.py:search_transcript` and `active_tools.py:scout_timeline`:
- Primary channel (weight 0.7): original user query tokenized into stopword-filtered CJK N-grams + Latin/numbers.
- Secondary channel (weight 0.3): optional expanded keywords/synonyms.
- Sparse-keyframe channel: lightweight index over ALREADY-EXTRACTED keyframes (zero extra ffmpeg decode).
- Fusion: Reciprocal Rank Fusion `1 / (k + rank)` over ASR, sparse keyframes and optional vector candidates (top 10 each), followed by
  `APART = 6.0s` temporal NMS. Never uses per-channel max-normalization linear blending, so low-IDF
  generic ASR noise cannot drown out strong sparse-keyframe hits.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
import json
import math
from pathlib import Path
import re
from typing import Callable, Sequence, TypeVar

from . import text_search

PRIMARY_QUERY_WEIGHT = 0.7
EXPANDED_QUERY_WEIGHT = 0.3
APART = 6.0                  # seconds between two reported matches (temporal NMS)
BM25_K1 = 1.5
BM25_B = 0.75
RRF_K = 60
RRF_CHANNEL_TOP_K = 10
RRF_MERGE_WINDOW = 3.0       # seconds within which cross-channel hits represent the same moment
KEYFRAME_INDEX_FILE = "keyframe_index.json"

_CJK_RUN = re.compile(r"[\u4e00-\u9fff]+")
_LATIN_NUM = re.compile(r"[A-Za-z][A-Za-z0-9_.-]*|\d+(?:\.\d+)?")
_RAW_SPLIT = re.compile(r"[\s,，、。;；:：?!？！\"'“”‘’()（）\[\]【】《》/]+")

# Single-character Chinese grammatical / interrogative / filler stopwords used to split natural questions.
_CJK_STOP_CHARS = frozenset(
    "的了是在有和就不都这那哪谁啥怎几吗呢啊吧呀哦嗯么着过地得把被给让向往从对与及或而但却也还很太更最"
)

# Multi-character Chinese question / filler phrases that add noise to natural-language queries.
_CJK_STOP_PHRASES = frozenset({
    "什么", "怎么", "怎样", "哪里", "哪儿", "哪个", "哪些", "多少", "为什么", "如何", "请问", "是否",
    "有没有", "什么时候", "在哪里", "一下", "这个", "那个", "视频", "视频里", "画面", "里面", "时候",
    "地方", "问题", "可以", "能够", "应该", "需要", "知道", "告诉", "提到", "说到", "讲到", "介绍",
    "讲解", "展示", "演示", "出现", "关于", "帮我", "找一下", "看看", "一下", "请问", "主要",
})

_EN_STOPWORDS = frozenset({
    "the", "a", "an", "is", "are", "was", "were", "in", "on", "at", "to", "for", "of", "and", "or",
    "it", "this", "that", "what", "where", "when", "how", "why", "which", "who", "do", "does", "did",
    "can", "could", "would", "should", "with", "about", "from", "into", "video",
})

T = TypeVar("T")


def tokenize(text: str, *, filter_stopwords: bool = True) -> list[str]:
    """Tokenize text into CJK bigrams/unigrams + lowercased Latin/number tokens with optional stopword filtering."""
    if not text:
        return []
    tokens: list[str] = []

    # 1. Latin words and numbers.
    for match in _LATIN_NUM.findall(text):
        low = match.lower()
        if filter_stopwords and low in _EN_STOPWORDS:
            continue
        tokens.append(low)

    # 2. CJK runs: strip filler phrases and split on grammatical stop chars for query/doc tokenization.
    for run in _CJK_RUN.findall(text):
        if filter_stopwords:
            cleaned = run
            for phrase in sorted(_CJK_STOP_PHRASES, key=len, reverse=True):
                if phrase in cleaned:
                    cleaned = cleaned.replace(phrase, " ")
            sub_runs = []
            buf: list[str] = []
            for ch in cleaned:
                if ch == " " or ch in _CJK_STOP_CHARS:
                    if buf:
                        sub_runs.append("".join(buf))
                        buf = []
                else:
                    buf.append(ch)
            if buf:
                sub_runs.append("".join(buf))
        else:
            sub_runs = [run]

        for sub in sub_runs:
            if len(sub) == 1:
                tokens.append(sub)
            else:
                for i in range(len(sub) - 1):
                    bg = sub[i:i + 2]
                    if filter_stopwords and bg in _CJK_STOP_PHRASES:
                        continue
                    tokens.append(bg)
                if len(sub) >= 3:
                    for i in range(len(sub) - 2):
                        tokens.append(sub[i:i + 3])

    if not tokens and filter_stopwords:
        # Never drop everything if the user literally searched only stopwords.
        return tokenize(text, filter_stopwords=False)
    return tokens


def query_terms(query: str) -> list[str]:
    """Human-readable non-empty terms split from a query string (for messages/diagnostics)."""
    return [t for t in _RAW_SPLIT.split(str(query or "").strip()) if t]


@dataclass
class SearchDoc:
    start: float
    end: float
    text: str
    source: str = "speech"
    meta: dict = field(default_factory=dict)


@dataclass
class SearchHit:
    start: float
    end: float
    text: str
    source: str
    score: float
    raw_score: float = 0.0
    channels: tuple[str, ...] = ()
    meta: dict = field(default_factory=dict)


def temporal_nms(
    items: Sequence[T],
    *,
    apart: float = APART,
    limit: int = 12,
    time_of: Callable[[T], float] = lambda x: x.start,  # type: ignore[attr-defined]
) -> list[T]:
    """Greedy temporal non-maximum suppression keeping highest-ranked hits at least `apart` seconds apart."""
    if limit <= 0:
        return []
    kept: list[T] = []
    for item in items:
        t = float(time_of(item))
        if apart <= 0 or all(abs(t - float(time_of(k))) >= apart for k in kept):
            kept.append(item)
            if len(kept) >= limit:
                break
    return kept


class BM25Index:
    """Lightweight in-memory BM25 IDF index over `SearchDoc` items."""

    def __init__(self, docs: Sequence[SearchDoc], *, k1: float = BM25_K1, b: float = BM25_B) -> None:
        self.docs = list(docs)
        self.k1 = k1
        self.b = b
        self._tfs: list[Counter[str]] = []
        self._lengths: list[int] = []
        self._df: Counter[str] = Counter()

        for doc in self.docs:
            toks = tokenize(doc.text, filter_stopwords=True)
            tf = Counter(toks)
            self._tfs.append(tf)
            self._lengths.append(len(toks))
            for tok in tf:
                self._df[tok] += 1

        self._n = len(self.docs)
        self._avgdl = (sum(self._lengths) / self._n) if self._n else 1.0

    def idf(self, token: str) -> float:
        df = self._df.get(token, 0)
        if df <= 0 or self._n <= 0:
            return 0.0
        # Non-negative Lucene/RSJ BM25 IDF so small corpora still rank rare terms strictly higher.
        return math.log(1.0 + (self._n - df + 0.5) / (df + 0.5))

    def _score_tokens(self, q_tokens: list[str], doc_idx: int) -> float:
        if not q_tokens:
            return 0.0
        tf_map = self._tfs[doc_idx]
        if not tf_map:
            return 0.0
        dl = self._lengths[doc_idx]
        denom_base = self.k1 * (1.0 - self.b + self.b * (dl / max(1.0, self._avgdl)))
        total = 0.0
        for tok, q_cnt in Counter(q_tokens).items():
            tf = tf_map.get(tok, 0)
            if tf <= 0:
                continue
            term_idf = self.idf(tok)
            if term_idf <= 0.0:
                continue
            tf_norm = (tf * (self.k1 + 1.0)) / (tf + denom_base)
            # Mild sublinear weight for repeated query tokens.
            total += term_idf * tf_norm * (1.0 + 0.25 * (q_cnt - 1))
        return total

    def search(
        self,
        query: str,
        *,
        expanded_keywords: str = "",
        primary_weight: float = PRIMARY_QUERY_WEIGHT,
        expanded_weight: float = EXPANDED_QUERY_WEIGHT,
        top_k: int = 12,
        apart: float = APART,
        channel: str = "asr",
    ) -> list[SearchHit]:
        """Score docs with original-query BM25 IDF (0.7) + optional expanded keywords (0.3) and apply temporal NMS."""
        if not self.docs:
            return []
        primary_tokens = tokenize(query, filter_stopwords=True)
        expanded_tokens = tokenize(expanded_keywords, filter_stopwords=True) if expanded_keywords else []
        if not primary_tokens and not expanded_tokens:
            return []

        raw_primary = [t.lower() for t in query_terms(query) if len(t) >= 2]
        hits: list[SearchHit] = []
        for idx, doc in enumerate(self.docs):
            p_score = self._score_tokens(primary_tokens, idx) if primary_tokens else 0.0
            e_score = self._score_tokens(expanded_tokens, idx) if expanded_tokens else 0.0
            if expanded_tokens:
                combined = primary_weight * p_score + expanded_weight * e_score
            else:
                combined = p_score
            if combined <= 0.0:
                continue
            # Small exact-phrase bonus when a multi-char raw query term appears verbatim in the doc.
            low_doc = doc.text.lower()
            exact_bonus = sum(0.35 for term in raw_primary if term in low_doc)
            final_score = round(combined + exact_bonus, 6)
            hits.append(SearchHit(
                start=float(doc.start),
                end=float(doc.end),
                text=doc.text,
                source=doc.source,
                score=final_score,
                raw_score=final_score,
                channels=(channel,),
                meta=dict(doc.meta),
            ))

        hits.sort(key=lambda h: (-h.score, h.start))
        return temporal_nms(hits, apart=apart, limit=top_k)


@dataclass
class SparseKeyframeEntry:
    slot_index: int
    time: float
    text: str
    path: Path | None = None
    source: str = "keyframe"


class SparseKeyframeIndex:
    """Lightweight sparse-keyframe index operating ONLY on already-extracted keyframes (zero ffmpeg decode)."""

    def __init__(self, entries: Sequence[SparseKeyframeEntry] = ()) -> None:
        self.entries = [e for e in entries if (e.text or "").strip()]
        self._docs = [
            SearchDoc(
                start=float(e.time),
                end=float(e.time),
                text=e.text.strip(),
                source=e.source,
                meta={"slot_index": e.slot_index, "path": str(e.path) if e.path else ""},
            )
            for e in self.entries
        ]
        self._bm25 = BM25Index(self._docs) if self._docs else None

    def __len__(self) -> int:
        return len(self.entries)

    def save(self, path: Path) -> None:
        payload = {
            "entries": [
                {
                    "slot_index": e.slot_index,
                    "time": round(float(e.time), 3),
                    "text": e.text,
                    "source": e.source,
                }
                for e in self.entries
            ]
        }
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    @classmethod
    def load(cls, path: Path, *, frame_path_fn: Callable[[int], Path] | None = None) -> "SparseKeyframeIndex":
        if not path.is_file():
            return cls(())
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return cls(())
        rows = raw.get("entries") if isinstance(raw, dict) else raw
        if not isinstance(rows, list):
            return cls(())
        entries: list[SparseKeyframeEntry] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            text = str(row.get("text") or "").strip()
            if not text:
                continue
            try:
                slot_idx = int(row.get("slot_index", 0))
                t = float(row.get("time", 0.0))
            except (TypeError, ValueError):
                continue
            fpath = frame_path_fn(slot_idx) if frame_path_fn is not None else None
            entries.append(SparseKeyframeEntry(
                slot_index=slot_idx,
                time=t,
                text=text,
                path=fpath if (fpath is not None and fpath.is_file()) else None,
                source=str(row.get("source") or "keyframe"),
            ))
        return cls(entries)

    @classmethod
    def from_job(
        cls,
        job,
        *,
        around: float = 2.0,
        start_sec: float | None = None,
        end_sec: float | None = None,
    ) -> "SparseKeyframeIndex":
        """Build sparse keyframe index strictly from already-extracted keyframes + cached index/screentext.

        Never invokes ffmpeg or extracts any new frames.
        """
        if job is None:
            return cls(())

        ok_slots = [
            s for s in job.in_time_order()
            if s.status == "ok" and job.frame_path(s.index).is_file()
        ]
        if start_sec is not None:
            ok_slots = [s for s in ok_slots if s.time >= start_sec - 0.2]
        if end_sec is not None:
            ok_slots = [s for s in ok_slots if s.time <= end_sec + 0.2]
        if not ok_slots:
            return cls(())

        slot_by_idx = {s.index: s for s in ok_slots}
        text_by_slot: dict[int, list[str]] = {}

        # 1. Load optional cached sparse keyframe visual/caption index (zero ffmpeg).
        index_path = job.root / KEYFRAME_INDEX_FILE
        if index_path.is_file():
            cached = cls.load(index_path, frame_path_fn=job.frame_path)
            for entry in cached.entries:
                if entry.slot_index in slot_by_idx:
                    text_by_slot.setdefault(entry.slot_index, []).append(entry.text)
                else:
                    nearest = min(ok_slots, key=lambda s: abs(s.time - entry.time), default=None)
                    if nearest is not None and abs(nearest.time - entry.time) <= around:
                        text_by_slot.setdefault(nearest.index, []).append(entry.text)

        # 2. Associate existing pre-extracted screentext captions with nearby extracted keyframes.
        screen = getattr(job, "screentext", None)
        captions = screen.segments if screen is not None else []
        if captions:
            for slot in ok_slots:
                nearby = [
                    c.text.strip()
                    for c in captions
                    if c.text.strip() and (c.start - around <= slot.time <= c.end + around)
                ]
                if nearby:
                    existing = text_by_slot.setdefault(slot.index, [])
                    for piece in nearby:
                        if piece not in existing:
                            existing.append(piece)

        entries = [
            SparseKeyframeEntry(
                slot_index=slot.index,
                time=float(slot.time),
                text=" ".join(text_by_slot[slot.index]),
                path=job.frame_path(slot.index),
                source="keyframe",
            )
            for slot in ok_slots
            if text_by_slot.get(slot.index)
        ]
        return cls(entries)

    def search(
        self,
        query: str,
        *,
        expanded_keywords: str = "",
        primary_weight: float = PRIMARY_QUERY_WEIGHT,
        expanded_weight: float = EXPANDED_QUERY_WEIGHT,
        top_k: int = RRF_CHANNEL_TOP_K,
        apart: float = APART,
    ) -> list[SearchHit]:
        if self._bm25 is None or not self.entries:
            return []
        return self._bm25.search(
            query,
            expanded_keywords=expanded_keywords,
            primary_weight=primary_weight,
            expanded_weight=expanded_weight,
            top_k=top_k,
            apart=apart,
            channel="keyframe",
        )


def rrf_fuse(
    channels: Sequence[tuple[str, Sequence[SearchHit]]],
    *,
    k: int = RRF_K,
    top_k: int = 12,
    apart: float = APART,
    merge_window: float = RRF_MERGE_WINDOW,
) -> list[SearchHit]:
    """Fuse ranked hit lists via Reciprocal Rank Fusion `1 / (k + rank)` + temporal NMS.

    Strictly avoids per-channel max-normalization linear blending. Ties in RRF score are broken
    by un-normalized BM25 IDF `raw_score`, so a rare high-IDF keyframe hit outranks a noisy
    low-IDF generic ASR hit at the same rank.
    """
    non_empty = [(name, list(hits)[:RRF_CHANNEL_TOP_K]) for name, hits in channels if hits]
    if not non_empty:
        return []
    if len(non_empty) == 1:
        _, single_hits = non_empty[0]
        ranked = sorted(single_hits, key=lambda h: (-h.score, h.start))
        return temporal_nms(ranked, apart=apart, limit=top_k)

    clusters: list[dict] = []
    for channel_name, hits in non_empty:
        for rank, hit in enumerate(hits, 1):
            rrf_add = 1.0 / (k + rank)
            matched_cluster = None
            for cl in clusters:
                if abs(hit.start - cl["start"]) <= merge_window and channel_name not in cl["channels"]:
                    matched_cluster = cl
                    break
            if matched_cluster is not None:
                matched_cluster["rrf_score"] += rrf_add
                matched_cluster["channels"].add(channel_name)
                if hit.raw_score > matched_cluster["best_raw"]:
                    matched_cluster["best_raw"] = hit.raw_score
                    matched_cluster["rep"] = hit
                    matched_cluster["start"] = hit.start
                matched_cluster["earliest"] = min(matched_cluster["earliest"], hit.start)
                matched_cluster["end"] = max(matched_cluster["end"], hit.end)
            else:
                clusters.append({
                    "start": hit.start,
                    "earliest": hit.start,
                    "end": hit.end,
                    "rrf_score": rrf_add,
                    "best_raw": hit.raw_score,
                    "channels": {channel_name},
                    "rep": hit,
                })

    clusters.sort(key=lambda c: (-round(c["rrf_score"], 9), -c["best_raw"], c["start"]))
    fused_hits = [
        SearchHit(
            # A stronger, later BM25 representative must not hide the proposed raw frame.
            start=c["earliest"] if "vector" in c["channels"] else c["rep"].start,
            end=max(c["rep"].end, c["end"]),
            text="" if "vector" in c["channels"] else c["rep"].text,
            source="vector_candidate" if "vector" in c["channels"] else c["rep"].source,
            score=round(c["rrf_score"], 6),
            raw_score=c["best_raw"],
            channels=tuple(sorted(c["channels"])),
            meta={"requires_raw_verification": True} if "vector" in c["channels"] else dict(c["rep"].meta),
        )
        for c in clusters
    ]
    return temporal_nms(fused_hits, apart=apart, limit=top_k)


def fuse_candidates(
    ranked_text: Sequence[text_search.SearchHit],
    keyframes: Sequence[SearchHit],
    vectors: Sequence[SearchHit],
    *,
    top_k: int,
) -> list[SearchHit]:
    """Use the same timed-text ranking for both tools and the offline evaluation."""
    asr = [
        SearchHit(h.start, max(h.start, h.end), h.text, h.source, h.score, h.score, ("asr",),
                  {"payload": h.payload, "neighbors": h.suppressed_neighbors})
        for h in ranked_text
    ]
    return rrf_fuse([("asr", asr), ("keyframe", keyframes), ("vector", vectors)], top_k=top_k)


def dual_channel_search(
    asr_docs: Sequence[SearchDoc],
    query: str,
    *,
    expanded_keywords: str = "",
    keyframe_index: SparseKeyframeIndex | None = None,
    top_k: int = 12,
    apart: float = APART,
    rrf_k: int = RRF_K,
) -> list[SearchHit]:
    """Run original-query-weighted BM25 IDF on ASR + optional sparse-keyframe channel and fuse via RRF + 6s NMS."""
    asr_hits = BM25Index(asr_docs).search(
        query,
        expanded_keywords=expanded_keywords,
        top_k=max(top_k, RRF_CHANNEL_TOP_K),
        apart=apart,
        channel="asr",
    ) if asr_docs else []

    kf_hits = keyframe_index.search(
        query,
        expanded_keywords=expanded_keywords,
        top_k=RRF_CHANNEL_TOP_K,
        apart=apart,
    ) if (keyframe_index is not None and len(keyframe_index) > 0) else []

    if not kf_hits:
        return asr_hits[:top_k]

    return rrf_fuse(
        [("asr", asr_hits[:RRF_CHANNEL_TOP_K]), ("keyframe", kf_hits[:RRF_CHANNEL_TOP_K])],
        k=rrf_k,
        top_k=top_k,
        apart=apart,
    )
