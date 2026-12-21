"""Authoritative question source protocol, local source pool, Anki .apkg importer, and public API adapters (Issue #199).

Compliance & safety guarantees:
- Zero unauthorized scraping of commercial/paywalled question banks.
- Every source pack and recalled question carries explicit ``sourceTag``, ``originKind``, and ``license`` metadata.
- Lazy-loaded on demand: zero work or network I/O during application startup.
"""
from __future__ import annotations

import asyncio
import hashlib
import html
import io
import json
import re
import sqlite3
import tempfile
import time
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol
from uuid import uuid4

import httpx
from pydantic import BaseModel, Field, field_validator

from .code_statement import code_stem, complete_code_statement, is_short_listing
from .evidence import safe_url
from .question_types import QUESTION_TYPES, RecallQuestionType, matches_allowed_types, normalize_programming

SourceKind = Literal["personal_pool", "anki_pack", "open_dataset", "public_api"]
OriginKind = Literal["authoritative", "source_variant", "ai_generated", "user_original"]

MAX_APKG_BYTES = 25 * 1024 * 1024
MAX_APKG_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
MAX_PACK_QUESTIONS = 2000
CODEFORCES_API_URL = "https://codeforces.com/api/problemset.problems"
CODEFORCES_CACHE_TTL = 600.0
PACK_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")

# Bilingual keyword -> official Codeforces problemset tag mapping
CF_TAG_MAP: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"二分|binary\s*search", re.I), "binary search"),
    (re.compile(r"动态规划|\bdp\b|背包|状态转移", re.I), "dp"),
    (re.compile(r"最短路|dijkstra|bellman|floyd|shortest\s*path", re.I), "shortest paths"),
    (re.compile(r"图论|拓扑排序|连通分量|\bbfs\b|graphs?", re.I), "graphs"),
    (re.compile(r"深搜|\bdfs\b|回溯|backtrack", re.I), "dfs and similar"),
    (re.compile(r"贪心|greedy", re.I), "greedy"),
    (re.compile(r"二叉树|线段树|树状数组|最近公共祖先|\blca\b|\btrees?\b", re.I), "trees"),
    (re.compile(r"数论|素数|质数|最大公约数|\bgcd\b|同余|number\s*theory", re.I), "number theory"),
    (re.compile(r"字符串|kmp|后缀|回文|strings?", re.I), "strings"),
    (re.compile(r"排序|归并|快排|sortings?", re.I), "sortings"),
    (re.compile(r"双指针|滑动窗口|two\s*pointers?", re.I), "two pointers"),
    (re.compile(r"数据结构|并查集|堆|优先队列|栈|队列|data\s*structures?", re.I), "data structures"),
    (re.compile(r"组合数学|排列组合|combinatorics", re.I), "combinatorics"),
    (re.compile(r"位运算|异或|bitmasks?", re.I), "bitmasks"),
]

ALGO_HINT_RE = re.compile(
    r"算法|编程|代码|\bleetcode\b|\bcodeforces\b|\bacm\b|\bicpc\b|\boi\b|数据结构|二分|动态规划|图论|最短路|贪心|排序|双指针|并查集|二叉树|链表|字符串|数论|\bdp\b|\bdfs\b|\bbfs\b",
    re.I,
)


def default_pool_dir() -> Path:
    return Path(__file__).resolve().parents[3] / "datas" / "study_sources"


class SourceOption(BaseModel):
    label: str = Field(min_length=1, max_length=8)
    text: str = Field(min_length=1, max_length=900)


class SourceQuestionInput(BaseModel):
    type: RecallQuestionType = "short"
    stem: str = Field(min_length=1, max_length=2400)
    passage: str = Field(default="", max_length=12000)
    options: list[SourceOption] = Field(default_factory=list, max_length=8)
    answer: str = Field(default="", max_length=3000)
    explanation: str = Field(default="", max_length=1800)
    blankAnswers: list[list[str]] = Field(default_factory=list, max_length=12)
    programming: dict[str, Any] | None = None
    tags: list[str] = Field(default_factory=list, max_length=16)
    difficulty: int = Field(default=2, ge=1, le=3)
    referenceUrl: str = Field(default="", max_length=2048)
    indexOnly: bool = False

    @field_validator("referenceUrl")
    @classmethod
    def check_url(cls, value: str) -> str:
        cleaned = value.strip()
        if cleaned and not safe_url(cleaned):
            raise ValueError("题目出处链接仅支持 http/https")
        return cleaned


class QuestionSourcePackInput(BaseModel):
    id: str | None = None
    name: str = Field(min_length=1, max_length=120)
    sourceTag: str = Field(min_length=1, max_length=80)
    sourceKind: SourceKind = "personal_pool"
    license: str = Field(min_length=1, max_length=160)
    attribution: str = Field(default="", max_length=300)
    enabled: bool = True
    questions: list[SourceQuestionInput] = Field(min_length=1, max_length=MAX_PACK_QUESTIONS)

    @field_validator("id")
    @classmethod
    def check_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not PACK_ID_RE.fullmatch(cleaned):
            raise ValueError("题源包 ID 仅允许字母、数字、下划线与连字符（1-64 字符）")
        return cleaned


@dataclass
class SourceQuestion:
    pack_id: str
    source_tag: str
    source_kind: SourceKind
    license: str
    type: str
    stem: str
    passage: str = ""
    answer: str = ""
    explanation: str = ""
    options: list[dict[str, str]] = field(default_factory=list)
    blank_answers: list[list[str]] = field(default_factory=list)
    programming: dict[str, Any] | None = None
    tags: list[str] = field(default_factory=list)
    difficulty: int = 2
    reference_url: str = ""
    reference_title: str = ""
    score: float = 0.0
    index_only: bool = False
    question_id: str = ""

    def __post_init__(self) -> None:
        if not self.question_id:
            self.question_id = question_fingerprint(self.type, self.stem, self.passage, self.options)

    @property
    def playable(self) -> bool:
        if self.index_only or not (self.stem or "").strip():
            return False
        if self.type == "choice" and len(self.options) < 2:
            return False
        if self.type == "code":
            return complete_code_statement(code_stem(self.stem, self.passage), self.programming)
        return self.type != "short" or not is_short_listing(self.stem)

    def index_reference(self) -> dict | None:
        if not self.reference_url or not safe_url(self.reference_url):
            return None
        return {
            "title": self.reference_title or self.source_tag,
            "url": self.reference_url,
            "sourceTag": self.source_tag,
            "sourceLicense": self.license,
            "tags": self.tags,
        }


class QuestionSourceProvider(Protocol):
    id: str
    name: str
    license: str
    source_kind: SourceKind

    async def search(
        self,
        query: str,
        *,
        tags: list[str],
        allowed_types: set[str],
        limit: int,
    ) -> list[SourceQuestion]:
        ...


def _tokenize(text: str) -> set[str]:
    """Extract lowercase ASCII words and CJK unigrams/bigrams for lightweight bilingual matching."""
    cleaned = (text or "").lower()
    tokens: set[str] = set()
    for word in re.findall(r"[a-z0-9_+#-]{2,}", cleaned):
        tokens.add(word)
    for run in re.findall(r"[\u4e00-\u9fff]{2,}", cleaned):
        if len(run) <= 6:
            tokens.add(run)
        for i in range(len(run) - 1):
            tokens.add(run[i:i + 2])
    return tokens


def _normalize_stem_key(stem: str) -> str:
    return re.sub(r"\s+", "", stem or "").casefold()


def _normalize_fingerprint_text(text: str, *, preserve_indentation: bool) -> str:
    cleaned = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    if preserve_indentation or "```" in cleaned:
        lines = [line.rstrip() for line in cleaned.split("\n")]
        while lines and not lines[0]:
            lines.pop(0)
        while lines and not lines[-1]:
            lines.pop()
        return "\n".join(lines)
    return re.sub(r"\s+", " ", cleaned.strip())


def question_fingerprint(
    q_type: str,
    stem: str,
    passage: str = "",
    options: list[Any] | None = None,
) -> str:
    """Stable cross-bank content fingerprint used for idempotent imports, dedup, and variant lineage."""
    is_code = str(q_type or "") == "code"
    norm_stem = _normalize_fingerprint_text(stem, preserve_indentation=is_code)
    norm_passage = _normalize_fingerprint_text(passage, preserve_indentation=is_code)
    norm_opts: list[str] = []
    for opt in options or []:
        if isinstance(opt, dict):
            text = _normalize_fingerprint_text(str(opt.get("text") or ""), preserve_indentation=is_code)
        else:
            text = _normalize_fingerprint_text(str(getattr(opt, "text", "") or ""), preserve_indentation=is_code)
        if text:
            norm_opts.append(text)
    basis = json.dumps(
        {"t": str(q_type or "short"), "s": norm_stem, "p": norm_passage, "o": norm_opts},
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return "src_" + hashlib.sha256(basis).hexdigest()[:16]


def pack_fingerprint(pack: QuestionSourcePackInput) -> str:
    """Deterministic pack ID for idempotent re-imports when callers omit an explicit pack ID."""
    fps = sorted({
        question_fingerprint(q.type, q.stem, q.passage, q.options)
        for q in pack.questions
    })
    basis = json.dumps(
        {
            "k": pack.sourceKind,
            "n": pack.name.strip(),
            "l": pack.license.strip(),
            "q": fps,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    prefix = "anki_" if pack.sourceKind == "anki_pack" else "pack_"
    return prefix + hashlib.sha256(basis).hexdigest()[:16]


def _clean_html(raw: str) -> str:
    text = re.sub(r"<br\s*/?>", "\n", raw or "", flags=re.I)
    text = re.sub(r"</?(?:div|p|li|tr)[^>]*>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


_ANKI_CLOZE_START_RE = re.compile(r"\{\{c\d+::")


def _extract_anki_clozes(text: str) -> tuple[str, list[str]]:
    """Parse Anki {{c1::answer}} / {{c1::answer::hint}} deletions while allowing colons and nested braces inside answers."""
    if not text or "{{c" not in text:
        return text, []
    out: list[str] = []
    answers: list[str] = []
    pos = 0
    n = len(text)
    while pos < n:
        match = _ANKI_CLOZE_START_RE.search(text, pos)
        if not match:
            out.append(text[pos:])
            break
        out.append(text[pos:match.start()])
        cursor = match.end()
        brace_depth = 0
        close_at = -1
        while cursor < n - 1:
            ch = text[cursor]
            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                if brace_depth > 0:
                    brace_depth -= 1
                elif text[cursor + 1] == "}":
                    close_at = cursor
                    break
            cursor += 1
        if close_at < 0:
            out.append(text[match.start():])
            break
        inner = text[match.end():close_at]
        # Strip optional ::hint only at brace depth 0 (preserving single ':' like 12:30 and nested braces like \(x^{2}\))
        hint_sep = -1
        depth = 0
        for idx in range(len(inner) - 1):
            c = inner[idx]
            if c == "{":
                depth += 1
            elif c == "}" and depth > 0:
                depth -= 1
            elif depth == 0 and inner[idx:idx + 2] == "::":
                hint_sep = idx
                break
        answer_text = (inner[:hint_sep] if hint_sep >= 0 else inner).strip()
        if answer_text:
            answers.append(answer_text)
            out.append("______")
        else:
            out.append(text[match.start():close_at + 2])
        pos = close_at + 2
    return "".join(out), answers


def parse_apkg_bytes(
    data: bytes,
    *,
    deck_name: str = "Anki 牌组",
    license_text: str = "User Imported Anki Deck",
    max_cards: int = 500,
) -> QuestionSourcePackInput:
    """Safely parse an Anki .apkg archive into a standard QuestionSourcePackInput."""
    if len(data) > MAX_APKG_BYTES:
        raise ValueError("Anki 牌包超过 25 MB 大小限制")
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise ValueError("无法读取 .apkg 压缩包，请确认文件完整") from exc

    with zf:
        total_uncompressed = sum(info.file_size for info in zf.infolist())
        if total_uncompressed > MAX_APKG_UNCOMPRESSED_BYTES:
            raise ValueError("Anki 牌包解压体积过大，已拒绝导入")
        db_member = next(
            (name for name in ("collection.anki21", "collection.anki2") if name in zf.namelist()),
            None,
        )
        if db_member is None:
            raise ValueError("该 .apkg 未包含兼容的 Anki SQLite 牌库（collection.anki2 / anki21）")
        raw_db = zf.read(db_member)

    questions: list[SourceQuestionInput] = []
    seen_stems: set[str] = set()

    with tempfile.TemporaryDirectory() as tmpdir:
        db_path = Path(tmpdir) / "anki.sqlite"
        db_path.write_bytes(raw_db)
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            rows = conn.execute("SELECT flds, tags FROM notes LIMIT ?", (max_cards * 2,)).fetchall()
        except sqlite3.DatabaseError as exc:
            raise ValueError("无法解析 Anki 数据库 notes 表") from exc
        finally:
            conn.close()

    for flds, raw_tags in rows:
        if len(questions) >= max_cards:
            break
        fields = [part for part in str(flds or "").split("\x1f")]
        if not fields:
            continue
        tags = [t.strip() for t in str(raw_tags or "").split() if t.strip()][:12]
        front = _clean_html(fields[0])
        if not front:
            continue

        cloze_stem, cloze_matches = _extract_anki_clozes(front)
        if cloze_matches:
            stem = cloze_stem[:2400]
            blank_groups = [[m.strip()] for m in cloze_matches if m.strip()][:12]
            answer = "；".join(g[0] for g in blank_groups)
            explanation = _clean_html(fields[1])[:1800] if len(fields) > 1 else ""
            q_type: RecallQuestionType = "blank"
        else:
            back = _clean_html(fields[1]) if len(fields) > 1 else ""
            if not back:
                continue
            stem = front[:2400]
            answer = back[:3000]
            explanation = _clean_html(fields[2])[:1800] if len(fields) > 2 else ""
            blank_groups = []
            q_type = "short"

        key = _normalize_stem_key(stem)
        if not key or key in seen_stems:
            continue
        seen_stems.add(key)
        questions.append(SourceQuestionInput(
            type=q_type,
            stem=stem,
            answer=answer,
            explanation=explanation,
            blankAnswers=blank_groups,
            tags=tags,
            difficulty=2,
        ))

    if not questions:
        raise ValueError("该 Anki 牌包中没有可导入的问答或完形卡片")

    clean_name = deck_name.strip()[:80] or "Anki 牌组"
    content_hash = hashlib.sha256(data).hexdigest()[:16]
    return QuestionSourcePackInput(
        id=f"anki_{content_hash}",
        name=clean_name,
        sourceTag=f"Anki 牌组 · {clean_name}"[:80],
        sourceKind="anki_pack",
        license=license_text.strip()[:160] or "User Imported Anki Deck",
        attribution=f"用户本地导入 Anki 牌组（{len(questions)} 题）",
        enabled=True,
        questions=questions,
    )


class LocalPoolProvider:
    """Lazy-loaded local JSON question source pool (personal exam banks, Anki packs, open-license datasets)."""

    id = "local_pool"
    name = "本地题源池（个人真题 / Anki / 开源题集）"
    license = "Per-pack explicit license"
    source_kind: SourceKind = "personal_pool"

    def __init__(self, pool_dir: Path | None = None):
        self.pool_dir = (pool_dir or default_pool_dir()).resolve()

    def _pack_path(self, pack_id: str) -> Path:
        if not PACK_ID_RE.fullmatch(pack_id):
            raise ValueError("无效的题源包 ID")
        candidate = (self.pool_dir / f"{pack_id}.json").resolve()
        if candidate.parent != self.pool_dir:
            raise ValueError("非法的题源包路径")
        return candidate

    def list_packs(self) -> list[dict[str, Any]]:
        if not self.pool_dir.exists():
            return []
        packs: list[dict[str, Any]] = []
        for path in sorted(self.pool_dir.glob("*.json")):
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(raw, dict):
                    continue
                packs.append({
                    "id": str(raw.get("id") or path.stem),
                    "name": str(raw.get("name") or path.stem),
                    "sourceTag": str(raw.get("sourceTag") or raw.get("name") or path.stem),
                    "sourceKind": str(raw.get("sourceKind") or "personal_pool"),
                    "license": str(raw.get("license") or "Unspecified"),
                    "attribution": str(raw.get("attribution") or ""),
                    "enabled": bool(raw.get("enabled", True)),
                    "questionCount": len(raw.get("questions") or []),
                })
            except (OSError, ValueError):
                continue
        return packs

    def save_pack(self, pack: QuestionSourcePackInput) -> dict[str, Any]:
        self.pool_dir.mkdir(parents=True, exist_ok=True)
        pack_id = pack.id or pack_fingerprint(pack)
        path = self._pack_path(pack_id)

        # Deduplicate questions within the incoming pack (preferring playable copies over
        # index-only/incomplete listings) and stamp stable sourceQuestionId/fingerprint.
        deduped_questions: list[dict[str, Any]] = []
        idx_by_fp: dict[str, int] = {}
        playable_by_fp: dict[str, bool] = {}
        for q in pack.questions:
            fp = question_fingerprint(q.type, q.stem, q.passage, q.options)
            dumped = q.model_dump()
            dumped["sourceQuestionId"] = fp
            opts_list = [{"label": o.label.upper(), "text": o.text} for o in q.options]
            is_playable = SourceQuestion(
                pack_id=pack_id,
                source_tag=pack.sourceTag,
                source_kind=pack.sourceKind,
                license=pack.license,
                type=q.type,
                stem=q.stem,
                passage=q.passage,
                answer=q.answer,
                explanation=q.explanation,
                options=opts_list,
                blank_answers=q.blankAnswers,
                programming=normalize_programming(q.programming) if q.type == "code" else None,
                index_only=q.indexOnly,
                question_id=fp,
            ).playable
            if fp in idx_by_fp:
                if is_playable and not playable_by_fp[fp]:
                    deduped_questions[idx_by_fp[fp]] = dumped
                    playable_by_fp[fp] = True
                continue
            idx_by_fp[fp] = len(deduped_questions)
            playable_by_fp[fp] = is_playable
            deduped_questions.append(dumped)
        seen_fps = set(idx_by_fp)

        # Check cross-pack overlap (purely informational; existing packs stay untouched).
        existing_other_fps: set[str] = set()
        for other_path in sorted(self.pool_dir.glob("*.json")):
            if other_path.resolve() == path:
                continue
            try:
                raw_other = json.loads(other_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(raw_other, dict):
                continue
            for item in (raw_other.get("questions") or [])[:MAX_PACK_QUESTIONS]:
                if not isinstance(item, dict):
                    continue
                fp = str(item.get("sourceQuestionId") or "") or question_fingerprint(
                    str(item.get("type") or "short"),
                    str(item.get("stem") or ""),
                    str(item.get("passage") or ""),
                    item.get("options") if isinstance(item.get("options"), list) else [],
                )
                existing_other_fps.add(fp)
        cross_pack_duplicates = len(seen_fps & existing_other_fps)

        payload = {
            "id": pack_id,
            "name": pack.name,
            "sourceTag": pack.sourceTag,
            "sourceKind": pack.sourceKind,
            "license": pack.license,
            "attribution": pack.attribution,
            "enabled": pack.enabled,
            "questions": deduped_questions,
        }
        serialized = json.dumps(payload, ensure_ascii=False, indent=2)
        already_identical = False
        if path.exists():
            try:
                already_identical = path.read_text(encoding="utf-8") == serialized
            except OSError:
                already_identical = False
        if not already_identical:
            path.write_text(serialized, encoding="utf-8")
        return {
            "id": pack_id,
            "name": pack.name,
            "sourceTag": pack.sourceTag,
            "sourceKind": pack.sourceKind,
            "license": pack.license,
            "attribution": pack.attribution,
            "enabled": pack.enabled,
            "questionCount": len(deduped_questions),
            "deduplicatedInPack": len(pack.questions) - len(deduped_questions),
            "crossPackDuplicates": cross_pack_duplicates,
            "idempotent": already_identical,
        }

    def delete_pack(self, pack_id: str) -> bool:
        path = self._pack_path(pack_id)
        if not path.exists():
            return False
        path.unlink()
        return True

    def _load_enabled_questions(self) -> list[SourceQuestion]:
        if not self.pool_dir.exists():
            return []
        loaded: list[SourceQuestion] = []
        for path in sorted(self.pool_dir.glob("*.json")):
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(raw, dict) or not raw.get("enabled", True):
                continue
            pack_id = str(raw.get("id") or path.stem)
            source_tag = str(raw.get("sourceTag") or raw.get("name") or pack_id)
            source_kind = raw.get("sourceKind") if raw.get("sourceKind") in {"personal_pool", "anki_pack", "open_dataset", "public_api"} else "personal_pool"
            license_str = str(raw.get("license") or "User Imported")
            for item in (raw.get("questions") or [])[:MAX_PACK_QUESTIONS]:
                if not isinstance(item, dict):
                    continue
                kind = str(item.get("type") or "short")
                stem = str(item.get("stem") or "").strip()
                if kind not in QUESTION_TYPES or not stem:
                    continue
                options = [
                    {"label": str(o.get("label", "")).upper(), "text": str(o.get("text", ""))}
                    for o in (item.get("options") or [])
                    if isinstance(o, dict) and o.get("label") and o.get("text")
                ]
                loaded.append(SourceQuestion(
                    pack_id=pack_id,
                    source_tag=source_tag,
                    source_kind=source_kind,
                    license=license_str,
                    type=kind,
                    stem=stem,
                    passage=str(item.get("passage") or "").strip(),
                    answer=str(item.get("answer") or ""),
                    explanation=str(item.get("explanation") or ""),
                    options=options,
                    blank_answers=item.get("blankAnswers") if isinstance(item.get("blankAnswers"), list) else [],
                    programming=normalize_programming(item.get("programming")) if kind == "code" else None,
                    tags=[str(t).strip() for t in (item.get("tags") or []) if str(t).strip()],
                    difficulty=int(item.get("difficulty") or 2),
                    reference_url=str(item.get("referenceUrl") or ""),
                    reference_title=source_tag,
                    index_only=bool(item.get("indexOnly", False)),
                    question_id=str(item.get("sourceQuestionId") or ""),
                ))
        return loaded

    async def search(
        self,
        query: str,
        *,
        tags: list[str],
        allowed_types: set[str],
        limit: int,
    ) -> list[SourceQuestion]:
        questions = await asyncio.to_thread(self._load_enabled_questions)
        if not questions or limit <= 0:
            return []
        query_tokens = _tokenize(query)
        tag_tokens = {t.lower().strip() for t in tags if t.strip()}
        for t in tags:
            query_tokens.update(_tokenize(t))
        if not query_tokens and not tag_tokens:
            return []

        scored: list[SourceQuestion] = []
        for q in questions:
            effective_answer = q.answer
            if q.type == "choice" or (q.type in ("reading", "passage_cloze") and len(q.options) >= 2):
                normalized_key, invalid = _normalize_source_choice_answer(q.answer, q.options)
                if not invalid and normalized_key:
                    effective_answer = normalized_key
            if allowed_types and not matches_allowed_types(q.type, effective_answer, allowed_types):
                continue
            q_tag_set = {t.lower() for t in q.tags}
            q_tag_tokens = _tokenize(" ".join(q.tags))
            q_body_tokens = _tokenize(f"{q.stem} {q.explanation} {q.source_tag}")

            exact_tag_hits = len(tag_tokens & q_tag_set)
            tag_token_hits = len(query_tokens & q_tag_tokens)
            body_hits = len(query_tokens & q_body_tokens)
            score = exact_tag_hits * 5.0 + tag_token_hits * 2.5 + body_hits * 1.0
            if score >= 2.0:
                q.score = score
                scored.append(q)

        # An unusable high-scoring listing must never crowd out a complete local task,
        # and cross-pack duplicates must not consume result slots before distinct questions.
        scored.sort(key=lambda item: (not item.playable, -item.score, item.difficulty))
        deduped: list[SourceQuestion] = []
        seen_fps: set[str] = set()
        for item in scored:
            fp = item.question_id or question_fingerprint(item.type, item.stem, item.passage, item.options)
            if fp in seen_fps:
                continue
            seen_fps.add(fp)
            deduped.append(item)
            if len(deduped) >= limit:
                break
        return deduped


class CodeforcesProvider:
    """Official public Codeforces Problemset API adapter (metadata + problem links, zero scraping)."""

    id = "codeforces_public"
    name = "Codeforces 公开算法题库"
    license = "Codeforces Public Problemset API (metadata & link)"
    source_kind: SourceKind = "public_api"

    def __init__(self, *, timeout: float = 10.0, fetcher=None):
        self.timeout = timeout
        self._fetcher = fetcher
        self._cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}

    @staticmethod
    def infer_cf_tags(query: str, tags: list[str]) -> list[str]:
        haystack = " ".join([query, *tags])
        matched: list[str] = []
        for pattern, cf_tag in CF_TAG_MAP:
            if pattern.search(haystack) and cf_tag not in matched:
                matched.append(cf_tag)
        return matched[:3]

    async def _fetch_problems(self, cf_tags: list[str]) -> list[dict[str, Any]]:
        key = ";".join(sorted(cf_tags))
        now = time.monotonic()
        cached = self._cache.get(key)
        if cached and now - cached[0] < CODEFORCES_CACHE_TTL:
            return cached[1]

        if self._fetcher is not None:
            problems = await self._fetcher(cf_tags)
        else:
            params = {"tags": ";".join(cf_tags)} if cf_tags else {}
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(CODEFORCES_API_URL, params=params)
                response.raise_for_status()
                payload = response.json()
            if payload.get("status") != "OK":
                return []
            problems = (payload.get("result") or {}).get("problems") or []

        self._cache[key] = (now, problems)
        return problems

    async def search(
        self,
        query: str,
        *,
        tags: list[str],
        allowed_types: set[str],
        limit: int,
    ) -> list[SourceQuestion]:
        if limit <= 0:
            return []
        if allowed_types and not matches_allowed_types("code", "print(0)", allowed_types):
            return []
        cf_tags = self.infer_cf_tags(query, tags)
        if not cf_tags and not ALGO_HINT_RE.search(" ".join([query, *tags])):
            return []
        try:
            problems = await self._fetch_problems(cf_tags[:1])
        except Exception:
            return []

        results: list[SourceQuestion] = []
        target_tag_set = set(cf_tags)
        for prob in problems:
            contest_id = prob.get("contestId")
            index = prob.get("index")
            name = str(prob.get("name") or "").strip()
            prob_tags = [str(t) for t in (prob.get("tags") or []) if isinstance(t, str)]
            rating = prob.get("rating")
            if not contest_id or not index or not name:
                continue
            # Prefer reasonable practice difficulty (800-1800) when rated
            if isinstance(rating, int) and (rating < 800 or rating > 2000):
                continue
            overlap = len(target_tag_set & set(prob_tags))
            url = f"https://codeforces.com/problemset/problem/{contest_id}/{index}"
            diff = 1 if isinstance(rating, int) and rating <= 1100 else (3 if isinstance(rating, int) and rating >= 1600 else 2)
            rating_note = f"（Rating {rating}）" if isinstance(rating, int) else ""
            title = f"Codeforces {contest_id}{index} · {name}{rating_note}"
            # problemset.problems is only a catalog. It cannot supply a statement or tests.
            results.append(SourceQuestion(
                pack_id=self.id,
                source_tag="公开题源 · Codeforces",
                source_kind=self.source_kind,
                license=self.license,
                type="code",
                stem=title,
                index_only=True,
                tags=prob_tags[:8],
                difficulty=diff,
                reference_url=url,
                reference_title=title,
                score=5.0 + overlap * 3.0 + (1.0 if isinstance(rating, int) and 900 <= rating <= 1500 else 0.0),
            ))
            if len(results) >= limit * 3:
                break

        results.sort(key=lambda item: (-item.score, item.difficulty))
        return results[:limit]


def _normalize_source_choice_answer(answer: str, options: list[dict[str, str]]) -> tuple[str, bool]:
    """Canonicalize source choice keys like 'A,B' or 'ab' to 'AB' and verify every label exists."""
    cleaned = answer.strip()
    if not cleaned:
        return "", False
    labels = {opt["label"].strip().upper() for opt in options if opt.get("label")}
    if len(labels) < 2:
        return "", True
    compact = re.sub(r"[\s、,，;；/]+", "", cleaned.upper())
    if compact.startswith("(") and compact.endswith(")"):
        compact = compact[1:-1]
    if re.fullmatch(r"[A-H]+", compact):
        deduped = "".join(dict.fromkeys(compact))
        if set(deduped) <= labels:
            return deduped, False
        return "", True
    matches = [opt["label"].strip().upper() for opt in options if opt.get("text", "").strip() == cleaned]
    if len(matches) == 1:
        return matches[0], False
    return "", True


def source_question_to_native(
    item: SourceQuestion,
    *,
    knowledge_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Convert a recalled SourceQuestion into a native FrameSeek/Recall study question dict."""
    if not item.playable:
        raise ValueError("题面不完整，不能作为练习题或变式母题")
    stem = code_stem(item.stem, item.passage) if item.type == "code" else item.stem
    answer = item.answer.strip()
    answer_needs_review = False
    is_option_choice = item.type == "choice" or (item.type in ("reading", "passage_cloze") and len(item.options) >= 2)
    if is_option_choice and answer:
        answer, answer_needs_review = _normalize_source_choice_answer(answer, item.options)
    has_answer = bool(answer or item.blank_answers)
    warnings: list[str] = []
    if answer_needs_review:
        warnings.append(f"题源答案「{item.answer.strip()[:40]}」与选项不匹配，请核对标准答案")
    elif not has_answer:
        warnings.append("题源未提供参考答案，请自行核对")
    result: dict[str, Any] = {
        "id": "q_" + uuid4().hex[:16],
        "type": item.type,
        "stem": stem,
        "options": item.options,
        "answer": answer,
        "explanation": item.explanation,
        "answerSource": "source" if has_answer else "missing",
        "originKind": "authoritative",
        "sourceTag": item.source_tag,
        "sourceKind": item.source_kind,
        "sourcePackId": item.pack_id,
        "sourceQuestionId": item.question_id,
        "sourceLicense": item.license,
        "sourceLabel": item.source_tag,
        "knowledgeIds": list(knowledge_ids or []),
        "blankAnswers": item.blank_answers,
        "warnings": warnings,
        "raw": stem,
        "confidence": 1.0 if has_answer else 0.9,
        "enabled": True,
    }
    if answer_needs_review:
        result["answerNeedsReview"] = True
    if item.passage and item.type != "code":
        result["passage"] = item.passage
    if item.programming:
        result["programming"] = item.programming
    if item.reference_url and safe_url(item.reference_url):
        result["reference"] = {"title": item.reference_title or item.source_tag, "url": item.reference_url}
    return result


async def recall_authoritative_questions(
    query: str,
    *,
    tags: list[str] | None = None,
    allowed_types: set[str] | None = None,
    limit: int = 10,
    pool: LocalPoolProvider | None = None,
    public_providers: list[QuestionSourceProvider] | None = None,
    references_out: list[dict] | None = None,
) -> tuple[list[SourceQuestion], list[str]]:
    """Recall matching questions from enabled local packs first, then compliant public APIs."""
    local = pool or LocalPoolProvider()
    tag_list = list(tags or [])
    type_set = set(allowed_types or ())
    notes: list[str] = []
    recalled: list[SourceQuestion] = []
    seen_stems: set[str] = set()
    seen_fps: set[str] = set()

    seen_urls: set[str] = set()
    providers = public_providers if public_providers is not None else [CodeforcesProvider()]
    for provider in [local, *providers]:
        remaining = limit - len(recalled)
        if remaining <= 0:
            break
        hits = await provider.search(query, tags=tag_list, allowed_types=type_set, limit=remaining)
        added = skipped = 0
        for item in hits:
            if not item.playable:
                skipped += 1
                if references_out is not None and len(references_out) < limit:
                    ref = item.index_reference()
                    if ref and ref["url"] not in seen_urls:
                        seen_urls.add(ref["url"])
                        references_out.append(ref)
                continue
            key = _normalize_stem_key(code_stem(item.stem, item.passage))
            fp = item.question_id or question_fingerprint(item.type, item.stem, item.passage, item.options)
            if key in seen_stems or fp in seen_fps:
                continue
            seen_stems.add(key)
            seen_fps.add(fp)
            recalled.append(item)
            added += 1
            if len(recalled) == limit:
                break
        name = "本地题源池" if provider is local else provider.name
        if added:
            notes.append(f"{name}命中 {added} 道可作答题目")
        if skipped:
            notes.append(f"{name}有 {skipped} 条记录缺少完整题面，已跳过，未用作练习题或变式母题")

    return recalled, notes
