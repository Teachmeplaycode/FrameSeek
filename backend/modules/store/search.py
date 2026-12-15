"""Global full-text search across conversation messages (SQLite FTS5) and saved notes."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from modules.agent.evidence import parse as parse_citations
from modules.notes.export import reading_order
from modules.notes.revisions import effective_note
from modules.notes.task import BOARD, FILE, load as load_note_file

_WS_RE = re.compile(r"\s+")


def tokenize_query(query: str) -> list[str]:
    """Split a search query into up to 6 normalized non-empty whitespace tokens."""
    clean = str(query or "").strip()[:200]
    if not clean:
        return []
    return [tok for tok in _WS_RE.split(clean) if tok][:6]


def extract_snippet(text: str, tokens: list[str], *, radius: int = 44, max_len: int = 128) -> str:
    """Return a clean single-line excerpt centered around the first token match."""
    collapsed = _WS_RE.sub(" ", str(text or "")).strip()
    if not collapsed:
        return ""
    lowered = collapsed.lower()
    hit_pos = -1
    hit_len = 0
    for tok in tokens:
        idx = lowered.find(tok.lower())
        if idx >= 0 and (hit_pos < 0 or idx < hit_pos):
            hit_pos = idx
            hit_len = len(tok)
    if hit_pos < 0:
        return collapsed[:max_len] + ("…" if len(collapsed) > max_len else "")
    start = max(0, hit_pos - radius)
    end = min(len(collapsed), hit_pos + hit_len + radius)
    if end - start > max_len:
        end = start + max_len
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(collapsed) else ""
    return f"{prefix}{collapsed[start:end].strip()}{suffix}"


def extract_timestamp(text: str) -> float | None:
    """Extract the first cited video timestamp ([01:23], [画面 01:19], [原声 01:13-01:24], [画面文字 01:26])."""
    for citation in parse_citations(str(text or "")):
        start = citation.get("start")
        if isinstance(start, (int, float)) and not isinstance(start, bool):
            return float(start)
    return None


def _matches_all(text: str, tokens: list[str]) -> bool:
    lowered = text.lower()
    return all(tok.lower() in lowered for tok in tokens)


def search_messages(store: Any, query: str, *, owner: str | None = None, limit: int = 8) -> list[dict]:
    """Run FTS5/substring search across owner-visible conversation messages."""
    tokens = tokenize_query(query)
    if not tokens:
        return []
    rows = store.search_messages(tokens, owner=owner, limit=limit)
    out: list[dict] = []
    for row in rows:
        snippet = extract_snippet(row["content"], tokens)
        ts = extract_timestamp(snippet)
        if ts is None:
            ts = extract_timestamp(row["content"])
        out.append({
            "id": row["id"],
            "session_id": row["session_id"],
            "source_id": row.get("source_id") or row["session_id"],
            "session_title": row["session_title"],
            "role": row["role"],
            "snippet": snippet,
            "created": row["created"],
            "time": ts,
        })
    return out


def _full_board_text(board: dict | None) -> str:
    """Read complete free canvas text annotations and standalone figure captions without truncation."""
    if not board or not isinstance(board.get("blocks"), list):
        return ""
    parts: list[str] = []
    for block in reading_order(board["blocks"]):
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "text" and block.get("text"):
            parts.append(str(block["text"]))
        elif kind == "figure" and block.get("caption"):
            parts.append(str(block["caption"]))
    return "\n\n".join(parts)


def _mindmap_text(tree: Any) -> str:
    """Recursively collect editable labels from a note's mindmap tree."""
    labels: list[str] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for key in ("label", "title", "text"):
                val = node.get(key)
                if isinstance(val, str) and val.strip():
                    labels.append(val.strip())
                    break
            children = node.get("children")
            if isinstance(children, list):
                for child in children:
                    walk(child)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(tree)
    return " · ".join(labels)


def _section_text(section: dict) -> str:
    parts: list[str] = []
    if section.get("title"):
        parts.append(str(section["title"]))
    for key in ("points", "formulas", "examples", "keywords"):
        val = section.get(key)
        if isinstance(val, list):
            parts.extend(str(item) for item in val if item)
        elif isinstance(val, str) and val.strip():
            parts.append(val.strip())
    figures = section.get("figures")
    if isinstance(figures, list):
        for fig in figures:
            if isinstance(fig, dict) and fig.get("caption"):
                parts.append(str(fig["caption"]))
    return " · ".join(parts)


def search_notes(
    store: Any,
    data_dir: Path,
    query: str,
    *,
    owner: str | None = None,
    limit: int = 8,
) -> list[dict]:
    """Search saved video/conversation notes across owner-visible sessions."""
    tokens = tokenize_query(query)
    if not tokens:
        return []
    capped = max(1, min(int(limit), 20))
    sessions = store.list_searchable_sessions(owner=owner, limit=None)
    hits: list[tuple[int, float, dict]] = []
    seen_jobs: set[str] = set()

    for sess in sessions:
        job_id = sess["id"]
        if job_id in seen_jobs:
            continue
        seen_jobs.add(job_id)
        job_root = data_dir / job_id
        if not (job_root / FILE).is_file():
            continue
        record = load_note_file(job_root, FILE)
        if not isinstance(record, dict):
            continue
        raw_note = record.get("note") if isinstance(record.get("note"), dict) else None
        if raw_note is None and isinstance(record.get("sections"), list):
            raw_note = record
        if not raw_note:
            continue
        board = load_note_file(job_root, BOARD)
        note = effective_note(raw_note, board) or raw_note
        note_title = str(note.get("title") or sess["title"] or "视频笔记").strip()
        summary = str(note.get("summary") or "").strip()
        free_text = _full_board_text(board)
        sections = note.get("sections") if isinstance(note.get("sections"), list) else []

        # Prefer a specific section hit (with exact start timestamp) over whole-note fallback.
        best_section: tuple[int, dict, str] | None = None
        for sec in sections:
            if not isinstance(sec, dict):
                continue
            sec_title = str(sec.get("title") or "").strip()
            sec_body = _section_text(sec)
            combined_sec = f"{note_title} {sec_title} {sec_body}"
            if _matches_all(combined_sec, tokens):
                rank = 3 if _matches_all(sec_title, tokens) else 2 if _matches_all(sec_body, tokens) else 1
                if best_section is None or rank > best_section[0]:
                    best_section = (rank, sec, sec_body)

        if best_section is not None:
            rank, sec, sec_body = best_section
            start_val = sec.get("start")
            sec_time = float(start_val) if isinstance(start_val, (int, float)) and not isinstance(start_val, bool) else None
            snippet = extract_snippet(sec_body or summary or note_title, tokens)
            hits.append((
                rank,
                float(sess.get("updated") or 0),
                {
                    "session_id": job_id,
                    "root_session_id": sess["session_id"],
                    "session_title": sess["title"],
                    "note_title": note_title,
                    "section_title": str(sec.get("title") or "").strip(),
                    "snippet": snippet,
                    "time": sec_time,
                    "updated": sess.get("updated") or 0,
                },
            ))
            continue

        # Fallback: match across title + summary + free canvas annotations + mindmap + all sections combined
        mindmap_text = _mindmap_text(note.get("mindmap"))
        whole_parts = [note_title, summary, free_text, mindmap_text, *(_section_text(s) for s in sections if isinstance(s, dict))]
        whole_text = "\n".join(p for p in whole_parts if p)
        if _matches_all(whole_text, tokens):
            rank = 3 if _matches_all(note_title, tokens) else 1
            if free_text and _matches_all(free_text, tokens):
                excerpt_source = free_text
            elif mindmap_text and _matches_all(mindmap_text, tokens):
                excerpt_source = mindmap_text
            else:
                excerpt_source = summary or whole_text
            hits.append((
                rank,
                float(sess.get("updated") or 0),
                {
                    "session_id": job_id,
                    "root_session_id": sess["session_id"],
                    "session_title": sess["title"],
                    "note_title": note_title,
                    "section_title": "",
                    "snippet": extract_snippet(excerpt_source, tokens),
                    "time": None,
                    "updated": sess.get("updated") or 0,
                },
            ))

    hits.sort(key=lambda item: (-item[0], -item[1]))
    return [item[2] for item in hits[:capped]]


def global_search(
    store: Any,
    data_dir: Path,
    query: str,
    *,
    owner: str | None = None,
    limit: int = 8,
) -> dict[str, Any]:
    """Combined global search endpoint payload for CommandPalette (⌘K)."""
    clean = str(query or "").strip()
    if not clean:
        return {"query": "", "messages": [], "notes": []}
    capped = max(1, min(int(limit), 20))
    return {
        "query": clean,
        "messages": search_messages(store, clean, owner=owner, limit=capped),
        "notes": search_notes(store, data_dir, clean, owner=owner, limit=capped),
    }
