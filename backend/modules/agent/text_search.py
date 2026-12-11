"""Original-query-weighted CJK N-gram BM25 + IDF search with temporal NMS (#213).

Replaces naive whitespace/punctuation splitting in `search_transcript` and unweighted bigrams in
`scout_timeline` so natural Chinese questions retrieve spoken / on-screen evidence with zero
import-time overhead:
  score(d) = 0.7 * BM25_orig(d) + 0.3 * BM25_exp(d), followed by `APART = 6.0s` temporal NMS.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Iterable

ORIG_WEIGHT = 0.7
EXP_WEIGHT = 0.3
DEFAULT_APART = 6.0
BM25_K1 = 1.5
BM25_B = 0.35

_ASCII_TOKEN_RE = re.compile(r"[a-z0-9]+(?:[+._/-][a-z0-9]+)*", re.IGNORECASE)
_CAMEL_SPLIT_RE = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|\d|\b)|\d+")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
_CONTENT_CHAR_RE = re.compile(r"[\u4e00-\u9fff]|[a-z0-9]+", re.IGNORECASE)
_SPLIT_DELIM_RE = re.compile(r"[\s,，、。！？；;：:()（）【】\[\]「」『』\"'“”‘’/?？!！]+")

# Conversational / interrogative boilerplate stripped from natural questions when content remains.
_BOILERPLATE_RE = re.compile(
    r"请问|帮我(?:查一下|搜一下|看看|找找|找一下)?|告诉我|"
    r"(?:这段|这个|这条|整段|整个)?视频(?:里(?:面)?|中|上)?|"
    r"第几(?:秒|分钟|步|个)|什么(?:时候|位置|地方)|"
    r"在(?:哪个|什么)(?:位置|地方|菜单|面板)?|在哪(?:里|儿|一步)?|"
    r"是(?:怎么|如何)|(?:怎么|如何)(?:做|操作|设置|弄)?|为什么|是什么|"
    r"哪(?:两个|几个|一个|些|里|儿|个)|多少|一下|的时候|有没有"
)

# High-frequency grammatical function characters excluded from standalone N-gram boundaries.
_CJK_STOP_CHARS = frozenset(
    "的了是在有和与或把被让给向从到对将就都也还又很更最这那哪什怎吗呢吧啊呀哦嗯个位次处里中他她它你我"
)
_CJK_STOP_SPLIT_RE = re.compile(f"[{''.join(_CJK_STOP_CHARS)}]+")

# Lightweight bidirectional tutorial/UI term expansions for the low-weight (0.3) auxiliary path.
_TUTORIAL_SYNONYMS: dict[str, tuple[str, ...]] = {
    "导出": ("export",),
    "export": ("导出",),
    "导入": ("import",),
    "import": ("导入",),
    "挤出": ("extrude",),
    "extrude": ("挤出",),
    "倒角": ("bevel",),
    "bevel": ("倒角",),
    "细分": ("subdivision", "subdivide"),
    "subdivision": ("细分",),
    "修改器": ("modifier",),
    "modifier": ("修改器",),
    "布尔": ("boolean",),
    "boolean": ("布尔",),
    "着色器": ("shader",),
    "shader": ("着色器",),
    "材质": ("material", "bsdf"),
    "关键帧": ("keyframe",),
    "keyframe": ("关键帧",),
    "快捷键": ("shortcut", "hotkey", "组合键"),
    "组合键": ("快捷键", "shortcut"),
    "透视表": ("pivottable", "数据透视"),
    "单元格": ("cell",),
    "图层": ("layer",),
    "layer": ("图层",),
    "蒙版": ("mask",),
    "mask": ("蒙版",),
    "羽化": ("feather",),
    "feather": ("羽化",),
    "渲染": ("render",),
    "render": ("渲染",),
    "节点": ("node",),
    "node": ("节点",),
    "缩放": ("scale",),
    "scale": ("缩放",),
    "旋转": ("rotate",),
    "rotate": ("旋转",),
}


@dataclass(frozen=True)
class QueryPlan:
    orig_terms: tuple[tuple[str, float], ...]
    exp_terms: tuple[tuple[str, float], ...]

    @property
    def empty(self) -> bool:
        return not self.orig_terms and not self.exp_terms


@dataclass
class SearchHit:
    index: int
    start: float
    end: float
    text: str
    source: str
    score: float
    orig_score: float = 0.0
    exp_score: float = 0.0
    payload: object = None
    suppressed_neighbors: list["SearchHit"] = field(default_factory=list)


def has_query_terms(query: str) -> bool:
    cleaned = _SPLIT_DELIM_RE.sub("", str(query or ""))
    return bool(cleaned)


def _dedup_weighted(items: Iterable[tuple[str, float]]) -> tuple[tuple[str, float], ...]:
    best: dict[str, float] = {}
    for term, weight in items:
        t = term.strip().lower()
        if not t:
            continue
        if weight > best.get(t, 0.0):
            best[t] = weight
    return tuple((t, best[t]) for t in best)


def build_query_plan(query: str, extra_terms: Iterable[str] | None = None) -> QueryPlan:
    """Decompose `query` into primary original-query N-grams (`0.7`) and expansion tokens (`0.3`)."""
    raw = str(query or "").strip()
    if not has_query_terms(raw):
        return QueryPlan((), ())

    orig: list[tuple[str, float]] = []
    exp: list[tuple[str, float]] = []

    # 1. ASCII / shortcut / numeric tokens from raw query (before CJK boilerplate stripping)
    for raw_match in _ASCII_TOKEN_RE.finditer(raw):
        tok_raw = raw_match.group(0)
        tok = tok_raw.lower()
        orig.append((tok, 1.25 if len(tok) >= 3 else 1.0))
        sub_parts = [p.lower() for p in _CAMEL_SPLIT_RE.findall(tok_raw) if len(p) >= 2]
        for part in sub_parts:
            if part != tok:
                exp.append((part, 0.9))
        for punct_part in re.split(r"[+._/-]+", tok):
            if len(punct_part) >= 2 and punct_part != tok:
                exp.append((punct_part, 0.85))

    # 2. Strip interrogative boilerplate only if substantive characters remain
    stripped = _BOILERPLATE_RE.sub(" ", raw)
    if not _CONTENT_CHAR_RE.search(stripped):
        stripped = raw

    # Short explicit delimiter-separated chunks (e.g. LLM keyword queries "体重", "应用修改器")
    for chunk in _SPLIT_DELIM_RE.split(stripped):
        c = chunk.strip().lower()
        if not c:
            continue
        if 2 <= len(c) <= 8 and not all(ch in _CJK_STOP_CHARS for ch in c):
            orig.append((c, 1.0 if len(c) == 2 else 0.55))

    # 3. Contiguous CJK content runs -> primary 2-gram backbone + damped 3-gram/phrase cohesion bonus
    raw_cjk_runs = _CJK_RUN_RE.findall(stripped)
    content_runs: list[str] = []
    for run in raw_cjk_runs:
        parts = [p for p in _CJK_STOP_SPLIT_RE.split(run) if p]
        content_runs.extend(parts)
    if not content_runs and raw_cjk_runs:
        content_runs = raw_cjk_runs

    for run in content_runs:
        n = len(run)
        if n == 1:
            orig.append((run, 0.95))
        else:
            if 3 <= n <= 6:
                orig.append((run, 0.55))
            for i in range(n - 1):
                orig.append((run[i:i + 2], 1.0))
            if n >= 3:
                for i in range(n - 2):
                    orig.append((run[i:i + 3], 0.45))
            for ch in run:
                if ch not in _CJK_STOP_CHARS:
                    exp.append((ch, 0.42))

    # 4. Bilingual / domain synonym expansion + caller-supplied terms on the 0.3 auxiliary channel
    orig_dedup = _dedup_weighted(orig)
    orig_keys = {t for t, _ in orig_dedup}
    for term in list(orig_keys):
        for syn in _TUTORIAL_SYNONYMS.get(term, ()):
            if syn.lower() not in orig_keys:
                exp.append((syn.lower(), 0.95))
    for ext in extra_terms or ():
        e_clean = str(ext or "").strip().lower()
        if e_clean and e_clean not in orig_keys:
            exp.append((e_clean, 0.85))

    exp_dedup = tuple((t, w) for t, w in _dedup_weighted(exp) if t not in orig_keys)
    return QueryPlan(orig_dedup, exp_dedup)


def _term_tf(doc_low: str, term: str) -> int:
    """Count occurrences of `term` in lowercased `doc_low`, enforcing boundaries on short ASCII."""
    if not term or term not in doc_low:
        return 0
    if term.isascii() and (len(term) <= 2 or term.isdigit()):
        return len(re.findall(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])", doc_low))
    return doc_low.count(term)


def _doc_length(text: str) -> int:
    return max(1, sum(len(m.group(0)) if not m.group(0).isascii() else 1 for m in _CONTENT_CHAR_RE.finditer(text)))


def temporal_nms(hits: list[SearchHit], *, top_k: int = 12, apart: float = DEFAULT_APART) -> list[SearchHit]:
    """Select up to `top_k` highest-scoring hits separated by at least `apart` seconds."""
    if not hits or top_k <= 0:
        return []
    ranked = sorted(hits, key=lambda h: (-h.score, h.start, h.index))
    if apart <= 0:
        return ranked[:top_k]

    kept: list[SearchHit] = []
    for cand in ranked:
        cand_mid = (cand.start + cand.end) / 2.0
        suppressor: SearchHit | None = None
        for anchor in kept:
            anchor_mid = (anchor.start + anchor.end) / 2.0
            gap = max(0.0, max(cand.start - anchor.end, anchor.start - cand.end))
            if gap < apart and abs(cand_mid - anchor_mid) < max(apart, (anchor.end - anchor.start) * 0.75 + apart * 0.5):
                suppressor = anchor
                break
        if suppressor is not None:
            suppressor.suppressed_neighbors.append(cand)
            continue
        kept.append(cand)
        if len(kept) >= top_k:
            break
    return kept


def rank_timed_texts(
    items: list[tuple[float, float, str, str] | tuple[float, float, str, str, object]],
    query: str,
    *,
    top_k: int = 12,
    apart: float = DEFAULT_APART,
    extra_terms: Iterable[str] | None = None,
    source_boost: dict[str, float] | None = None,
) -> list[SearchHit]:
    """Score `(start, end, text, source[, payload])` items with `0.7 * BM25_orig + 0.3 * BM25_exp` + NMS."""
    plan = build_query_plan(query, extra_terms=extra_terms)
    if plan.empty or not items:
        return []

    n_docs = len(items)
    docs_low: list[str] = []
    doc_lens: list[int] = []
    for row in items:
        txt = str(row[2] or "")
        docs_low.append(txt.lower())
        doc_lens.append(_doc_length(txt))
    avgdl = sum(doc_lens) / max(1, n_docs)

    all_terms = [t for t, _ in plan.orig_terms] + [t for t, _ in plan.exp_terms]
    dfs: dict[str, int] = {}
    tfs_per_term: dict[str, list[int]] = {}
    for term in all_terms:
        if term in tfs_per_term:
            continue
        counts = [_term_tf(d_low, term) for d_low in docs_low]
        tfs_per_term[term] = counts
        dfs[term] = sum(1 for c in counts if c > 0)

    idfs: dict[str, float] = {
        term: math.log(1.0 + (n_docs - df + 0.5) / (df + 0.5)) if df > 0 else 0.0
        for term, df in dfs.items()
    }

    scored: list[SearchHit] = []
    for idx, row in enumerate(items):
        start, end, txt, src = float(row[0]), float(row[1]), str(row[2] or ""), str(row[3] or "")
        payload = row[4] if len(row) > 4 else None
        dl = doc_lens[idx]
        norm_denom = BM25_K1 * (1.0 - BM25_B + BM25_B * (dl / max(1.0, avgdl)))

        orig_score = 0.0
        for term, weight in plan.orig_terms:
            tf = tfs_per_term[term][idx]
            if tf > 0:
                orig_score += idfs[term] * weight * (tf * (BM25_K1 + 1.0)) / (tf + norm_denom)

        exp_score = 0.0
        exp_multi_hit = False
        exp_single_hits = 0
        for term, weight in plan.exp_terms:
            tf = tfs_per_term[term][idx]
            if tf > 0:
                exp_score += idfs[term] * weight * (tf * (BM25_K1 + 1.0)) / (tf + norm_denom)
                if len(term) >= 2:
                    exp_multi_hit = True
                else:
                    exp_single_hits += 1

        # Guard against single-character noise when zero original N-grams/tokens matched.
        if orig_score <= 0.0 and not (exp_multi_hit or exp_single_hits >= 2):
            continue

        total = ORIG_WEIGHT * orig_score + EXP_WEIGHT * exp_score
        if source_boost and src in source_boost:
            total *= source_boost[src]
        if total > 0.0:
            scored.append(
                SearchHit(
                    index=idx,
                    start=start,
                    end=max(start, end),
                    text=txt,
                    source=src,
                    score=round(total, 4),
                    orig_score=round(orig_score, 4),
                    exp_score=round(exp_score, 4),
                    payload=payload,
                )
            )

    return temporal_nms(scored, top_k=top_k, apart=apart)
