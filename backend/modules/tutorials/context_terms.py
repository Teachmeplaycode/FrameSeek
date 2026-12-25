"""Per-job tutorial context state machine for ASR hotword injection, prompt grounding, and post-correction (#168).

Maintains a lightweight glossary of software names, UI controls, technical terms, and
keyboard shortcuts per job. Events from each processing stage (`imported`, `screentext`,
`transcript_done`, `steps_done`) incrementally merge into the state machine in an
idempotent, order-independent manner with no coupling to frontend protocols.
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from dataclasses import dataclass, field
from typing import Any

from modules.config.settings import settings, settings_int

DEFAULT_MAX_CHARS = 400
DEFAULT_ASR_MAX_TERMS = 20
DEFAULT_ASR_MAX_CHARS = 200

SOURCE_PRIORITY = {
    "steps_done": 4,
    "screentext": 3,
    "imported": 2,
    "transcript_done": 1,
}

KNOWN_SOFTWARE: tuple[tuple[str, str], ...] = (
    ("blender", "Blender"),
    ("solidworks", "SolidWorks"),
    ("autocad", "AutoCAD"),
    ("photoshop", "Photoshop"),
    ("premiere pro", "Premiere Pro"),
    ("premiere", "Premiere"),
    ("after effects", "After Effects"),
    ("davinci resolve", "DaVinci Resolve"),
    ("illustrator", "Illustrator"),
    ("figma", "Figma"),
    ("unreal engine", "Unreal Engine"),
    ("ue5", "UE5"),
    ("ue4", "UE4"),
    ("unity", "Unity"),
    ("cinema 4d", "Cinema 4D"),
    ("c4d", "C4D"),
    ("maya", "Maya"),
    ("3ds max", "3ds Max"),
    ("zbrush", "ZBrush"),
    ("fusion 360", "Fusion 360"),
    ("rhino", "Rhino"),
    ("excel", "Excel"),
    ("powerpoint", "PowerPoint"),
    ("word", "Word"),
    ("vs code", "VS Code"),
    ("vscode", "VS Code"),
    ("pycharm", "PyCharm"),
    ("git", "Git"),
    ("docker", "Docker"),
    ("python", "Python"),
    ("matlab", "MATLAB"),
    ("obs", "OBS"),
    ("剪映", "剪映"),
)

_MODIFIER_MAP = {
    "ctrl": "Ctrl",
    "control": "Ctrl",
    "shift": "Shift",
    "alt": "Alt",
    "opt": "Option",
    "option": "Option",
    "cmd": "Cmd",
    "command": "Cmd",
    "win": "Win",
    "meta": "Meta",
    "super": "Super",
}

_SHORTCUT_RE = re.compile(
    r"(?<![A-Za-z0-9])"
    r"((?:Ctrl|Control|Shift|Alt|Opt|Option|Cmd|Command|Win|Meta)"
    r"(?:\s*\+\s*(?:Ctrl|Control|Shift|Alt|Opt|Option|Cmd|Command|Win|Meta|[A-Za-z0-9]|F(?:1[0-2]|[1-9])|Tab|Enter|Esc|Space|Del|Delete|Backspace))+)"
    r"(?![A-Za-z0-9])",
    re.IGNORECASE,
)

_MENU_PATH_RE = re.compile(
    r"([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._+-]{0,20}"
    r"(?:\s*(?:->|→|＞|>)\s*[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._+-]{0,20}){1,4})"
)

_BRACKET_CONTROL_RE = re.compile(r"[「『【]([^「」『』【】\n]{1,24})[」』】]")

_CAMEL_OR_TECH_RE = re.compile(
    r"(?<![A-Za-z0-9_])("
    r"[A-Z][a-z]+[A-Z][A-Za-z0-9]*"  # PascalCase / CamelCase e.g. BooleanModifier, ShaderNode
    r"|[a-z]+[A-Z][A-Za-z0-9]*"     # lowerCamelCase e.g. useState
    r"|[A-Z][a-z]{3,20}"            # Capitalized technical word e.g. Extrude, Bevel, Render
    r"|[A-Z]{2,6}[0-9]?"            # Acronyms e.g. FBX, UV, RGB, HDR, SQL, UE5
    r")(?![A-Za-z0-9_])"
)

_EN_STOPWORDS = frozenset({
    "The", "This", "That", "With", "From", "Into", "Your", "Here", "When", "What",
    "Where", "Which", "There", "About", "After", "Before", "Under", "Over", "Just",
    "Only", "Also", "More", "Most", "Some", "Many", "Very", "Make", "Made", "Then",
    "Than", "Will", "Have", "Been", "Were", "They", "Them", "Their", "Step", "Part",
    "Video", "Tutorial", "Demo", "Test", "HTTP", "HTTPS", "HTML", "JSON", "TRUE", "FALSE",
})

_ZH_PHRASE_RE = re.compile(r"[\u4e00-\u9fff]{2,6}")
_ZH_STOPWORDS = frozenset({
    "我们", "你们", "他们", "这个", "那个", "这里", "那里", "可以", "就是", "然后",
    "现在", "一下", "一个", "这样", "那样", "大家", "今天", "视频", "教程", "需要",
    "已经", "因为", "所以", "如果", "但是", "还是", "或者", "非常", "比较", "直接",
    "点击", "选择", "打开", "关闭", "进入", "看到", "使用", "进行", "完成", "开始",
})


@dataclass
class TermEntry:
    text: str
    source: str
    count: int = 1
    first_seen: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "text": self.text,
            "source": self.source,
            "count": self.count,
            "first_seen": self.first_seen,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> TermEntry:
        return cls(
            text=str(data.get("text") or "").strip(),
            source=str(data.get("source") or "imported").strip() or "imported",
            count=max(1, int(data.get("count") or 1)),
            first_seen=str(data.get("first_seen") or "").strip(),
        )


def _normalize_shortcut(raw: str) -> str:
    parts = [p.strip() for p in raw.split("+") if p.strip()]
    normalized = []
    for part in parts:
        lower = part.lower()
        if lower in _MODIFIER_MAP:
            normalized.append(_MODIFIER_MAP[lower])
        elif len(part) == 1:
            normalized.append(part.upper())
        elif re.fullmatch(r"f(?:1[0-2]|[1-9])", lower):
            normalized.append(part.upper())
        else:
            normalized.append(part[:1].upper() + part[1:].lower())
    return "+".join(normalized)


def _detect_software(texts: list[str]) -> str:
    joined = "\n".join(texts).lower()
    for needle, canonical in KNOWN_SOFTWARE:
        if re.search(rf"(?<![a-z0-9]){re.escape(needle)}(?![a-z0-9])", joined):
            return canonical
    return ""


def extract_deterministic(texts: list[str]) -> tuple[str, list[str], list[str]]:
    """Deterministically extract `(software, terms, shortcuts)` from a list of text snippets."""
    software = _detect_software(texts)
    shortcuts_seen: dict[str, None] = {}
    terms_seen: dict[str, str] = {}  # lower -> preferred casing
    zh_counts: Counter[str] = Counter()

    def add_term(candidate: str) -> None:
        cleaned = re.sub(r"\s+", " ", candidate).strip(" ,.;:!?，。；：！？()（）")
        if len(cleaned) < 2 or len(cleaned) > 36:
            return
        if cleaned in _EN_STOPWORDS or cleaned in _ZH_STOPWORDS:
            return
        key = cleaned.lower()
        if key not in terms_seen:
            terms_seen[key] = cleaned

    if software:
        add_term(software)

    for text in texts:
        if not text:
            continue
        for m in _SHORTCUT_RE.finditer(text):
            shortcuts_seen[_normalize_shortcut(m.group(1))] = None
        for m in _MENU_PATH_RE.finditer(text):
            menu = re.sub(r"\s*(?:->|→|＞|>)\s*", " > ", m.group(1)).strip()
            add_term(menu)
        for m in _BRACKET_CONTROL_RE.finditer(text):
            add_term(m.group(1))
        for m in _CAMEL_OR_TECH_RE.finditer(text):
            token = m.group(1)
            if token not in _EN_STOPWORDS:
                add_term(token)
        for m in _ZH_PHRASE_RE.finditer(text):
            phrase = m.group(0)
            if phrase not in _ZH_STOPWORDS:
                zh_counts[phrase] += 1

    # Add high-frequency Chinese phrases (appeared >= 2 times across snippets).
    for phrase, cnt in zh_counts.most_common(12):
        if cnt >= 2:
            add_term(phrase)

    return software, list(terms_seen.values()), list(shortcuts_seen.keys())


def imported_payload(video: Any) -> dict[str, Any]:
    """The import stage's contribution: title, description, and platform tags (#168).

    These arrive before transcription, so they are the first terms an ASR request can use.
    """
    extra = getattr(video, "extra", None) or {}
    return {
        "title": str(getattr(video, "title", "") or ""),
        "description": str(getattr(video, "description", "") or ""),
        "tags": [str(t).strip() for t in (extra.get("tags") or []) if str(t).strip()],
    }


def _event_fingerprint(event_type: str, payload: Any) -> str:
    serialized = json.dumps({"event": event_type, "payload": payload}, ensure_ascii=False, sort_keys=True, default=str)
    digest = hashlib.sha1(serialized.encode("utf-8")).hexdigest()[:16]
    return f"{event_type}:{digest}"


@dataclass
class ContextTerms:
    software: str = ""
    terms: list[TermEntry] = field(default_factory=list)
    shortcuts: list[str] = field(default_factory=list)
    applied_events: list[str] = field(default_factory=list)
    # Local correction evidence only. Never inject the user's list into a remote ASR/LLM prompt.
    entity_terms: list[str] = field(default_factory=list)

    def empty(self) -> bool:
        return not (self.software or self.terms or self.shortcuts)

    def as_dict(self) -> dict[str, Any]:
        return {
            "software": self.software,
            "terms": [t.as_dict() for t in self.terms],
            "shortcuts": list(self.shortcuts),
            "applied_events": list(self.applied_events),
            **({"entity_terms": list(self.entity_terms)} if self.entity_terms else {}),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> ContextTerms:
        if not data or not isinstance(data, dict):
            return cls()
        terms = [TermEntry.from_dict(item) for item in (data.get("terms") or []) if isinstance(item, dict) and item.get("text")]
        shortcuts = [str(s).strip() for s in (data.get("shortcuts") or []) if str(s).strip()]
        applied = [str(e).strip() for e in (data.get("applied_events") or []) if str(e).strip()]
        from modules.transcript.entity_review import valid_term
        local = data.get("entity_terms")
        return cls(
            software=str(data.get("software") or "").strip(),
            terms=terms,
            shortcuts=shortcuts,
            applied_events=applied,
            entity_terms=[s for s in local[:64] if valid_term(s)] if isinstance(local, list) else [],
        )

    def _merge(self, source: str, software: str, new_terms: list[str], new_shortcuts: list[str]) -> None:
        if software and not self.software:
            self.software = software
        elif software and SOURCE_PRIORITY.get(source, 0) >= SOURCE_PRIORITY["imported"]:
            # Prefer software detected from imported metadata or screen text over transcript guesses.
            self.software = software

        by_key: dict[str, TermEntry] = {entry.text.lower(): entry for entry in self.terms}
        for term in new_terms:
            key = term.lower()
            if key in by_key:
                entry = by_key[key]
                entry.count += 1
                if SOURCE_PRIORITY.get(source, 0) > SOURCE_PRIORITY.get(entry.source, 0):
                    entry.source = source
                    entry.text = term  # higher-trust source wins casing
            else:
                entry = TermEntry(text=term, source=source, count=1, first_seen=source)
                by_key[key] = entry
                self.terms.append(entry)

        existing_shortcuts = {s.lower() for s in self.shortcuts}
        for sc in new_shortcuts:
            if sc.lower() not in existing_shortcuts:
                existing_shortcuts.add(sc.lower())
                self.shortcuts.append(sc)

        # Keep terms ordered deterministically by source trust, frequency, then name.
        self.terms.sort(
            key=lambda e: (-SOURCE_PRIORITY.get(e.source, 0), -e.count, e.text.lower())
        )

    def apply_event(self, event_type: str, payload: Any, *, event_id: str | None = None) -> bool:
        """Incrementally merge a stage event. Idempotent and order-independent.

        Returns True if the event was newly applied, False if skipped as duplicate.
        """
        if event_type not in SOURCE_PRIORITY:
            raise ValueError(f"Unsupported context_terms event_type: {event_type}")
        fp = event_id or _event_fingerprint(event_type, payload)
        if fp in self.applied_events:
            return False

        snippets: list[str] = []
        if event_type == "imported" and isinstance(payload, dict):
            for key in ("title", "description"):
                if val := str(payload.get(key) or "").strip():
                    snippets.append(val)
            for tag in payload.get("tags") or []:
                if val := str(tag or "").strip():
                    snippets.append(val)
        elif event_type == "screentext":
            items = payload if isinstance(payload, list) else (payload.get("segments") if isinstance(payload, dict) else [])
            for item in items or []:
                if isinstance(item, dict):
                    conf = item.get("confidence", 1.0)
                    if isinstance(conf, (int, float)) and conf < 0.7:
                        continue
                    if txt := str(item.get("text") or "").strip():
                        snippets.append(txt)
                elif hasattr(item, "text"):
                    if txt := str(getattr(item, "text", "") or "").strip():
                        snippets.append(txt)
        elif event_type == "transcript_done":
            items = payload if isinstance(payload, list) else (payload.get("segments") if isinstance(payload, dict) else [])
            for item in items or []:
                txt = item.get("text") if isinstance(item, dict) else getattr(item, "text", "")
                if txt := str(txt or "").strip():
                    snippets.append(txt)
        elif event_type == "steps_done":
            items = payload if isinstance(payload, list) else (payload.get("steps") if isinstance(payload, dict) else [])
            for item in items or []:
                if isinstance(item, dict):
                    for key in ("action", "detail", "title"):
                        if txt := str(item.get(key) or "").strip():
                            snippets.append(txt)
                elif isinstance(item, str) and item.strip():
                    snippets.append(item.strip())

        software, new_terms, new_shortcuts = extract_deterministic(snippets)
        self._merge(event_type, software, new_terms, new_shortcuts)
        self.applied_events.append(fp)
        return True

    def asr_terms(self, *, max_terms: int = DEFAULT_ASR_MAX_TERMS, max_chars: int = DEFAULT_ASR_MAX_CHARS) -> list[str]:
        """Select a compact list of terms for ASR hotword / context injection."""
        chosen: list[str] = []
        total_chars = 0
        seen: set[str] = set()
        candidates = ([self.software] if self.software else []) + [e.text for e in self.terms] + list(self.shortcuts)
        for item in candidates:
            if not item or item.lower() in seen:
                continue
            cost = len(item) + (2 if chosen else 0)
            if len(chosen) >= max_terms or (chosen and total_chars + cost > max_chars):
                break
            if not chosen and len(item) > max_chars:
                continue
            seen.add(item.lower())
            chosen.append(item)
            total_chars += cost
        return chosen

    def prompt_block(self, *, max_chars: int | None = None, config: dict[str, str] | None = None) -> str:
        """Render a bounded glossary block for agent / step-card system prompts."""
        if self.empty():
            return ""
        cfg = settings() if config is None else config
        budget = max_chars if max_chars is not None else settings_int("CONTEXT_TERMS_MAX_CHARS", DEFAULT_MAX_CHARS, minimum=80, config=cfg)

        header = "【教程上下文术语】转写可能有误，以画面文字为准。"
        lines = [header]
        if self.software:
            lines.append(f"软件：{self.software}")
        if self.shortcuts:
            lines.append("快捷键：" + "、".join(self.shortcuts[:8]))
        if self.terms:
            term_texts = [e.text for e in self.terms if e.text != self.software]
            if term_texts:
                lines.append("术语/控件：" + "、".join(term_texts))

        block = "\n".join(lines)
        if len(block) <= budget:
            return block
        return block[: max(0, budget - 1)].rstrip("、，,;； ") + "…"


def correct_segments(segments: list[Any], context: ContextTerms | None) -> int:
    """Post-correct transcript segments using high-confidence context terms without re-running ASR.

    Preserves `original_text` and records each replacement in `corrections` on each
    modified segment. Only applies conservative, deterministic replacements (case /
    spacing normalization of verified English/ASCII terms from screen text, steps, or
    import metadata) to avoid over-correction. Returns the number of modified segments.
    """
    if not segments or context is None or context.empty():
        return 0

    trusted = [
        e for e in context.terms
        if SOURCE_PRIORITY.get(e.source, 0) >= SOURCE_PRIORITY["imported"]
        and re.search(r"[A-Za-z]", e.text)
        and len(e.text) >= 3
        and ">" not in e.text
    ]
    if not trusted:
        return 0

    # Match longer terms first so e.g. "Premiere Pro" beats "Premiere".
    trusted.sort(key=lambda e: (-len(e.text), -SOURCE_PRIORITY.get(e.source, 0)))

    patterns: list[tuple[re.Pattern[str], TermEntry]] = []
    for entry in trusted:
        # Allow optional whitespace between CamelCase boundaries (e.g. "boolean modifier" -> "BooleanModifier").
        parts = re.split(r"(?<=[a-z])(?=[A-Z])", entry.text)
        escaped = r"\s*".join(re.escape(part) for part in parts)
        if len(parts) > 1:
            escaped = escaped.replace(r"\ ", r"\s+")
        pat = re.compile(rf"(?<![A-Za-z0-9_])({escaped})(?![A-Za-z0-9_])", re.IGNORECASE)
        patterns.append((pat, entry))

    modified = 0
    for seg in segments:
        text = getattr(seg, "text", "")
        if not text:
            continue
        updated = text
        changes: list[dict[str, str]] = []
        # Keep confirmed spellings intact, including spaces and capitalization.
        # Shift their rendered offsets only when an earlier match changes length.
        existing = getattr(seg, "corrections", None) or []
        if any(not isinstance(c, dict) for c in existing):
            continue
        if any(c.get("source") == "entity" for c in existing):
            from modules.transcript.entity_review import _editable

            if not _editable(seg):
                continue
            existing = [dict(c) for c in existing]
        entities = [c for c in existing if c.get("source") == "entity"]
        for pat, entry in patterns:
            shifts = []
            def _repl(match: re.Match[str], target=entry) -> str:
                found = match.group(1)
                if found == target.text or any(
                    match.start(1) < c["offset"] + len(c["to"]) and c["offset"] < match.end(1)
                    for c in entities
                ):
                    return found
                if entities and len(found) != len(target.text):
                    shifts.append((match.end(1), len(target.text) - len(found)))
                changes.append({"from": found, "to": target.text, "source": target.source})
                return target.text

            updated = pat.sub(_repl, updated)
            for entity in entities:
                entity["offset"] += sum(delta for end, delta in shifts if end <= entity["offset"])

        if changes and updated != text:
            if getattr(seg, "original_text", None) is None:
                seg.original_text = text
            seg.corrections = [*existing, *changes]
            seg.text = updated
            modified += 1
    return modified
