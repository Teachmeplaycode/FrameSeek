"""Project the active transcript choices onto fields we can still safely edit (#318)."""
from __future__ import annotations

from collections import defaultdict
import re

from modules.transcript.entity_review import DATE, NUMERALS, _editable


def _date_parts(text):
    """Identify dates as in the ASR review, but preserve the original spelling of every field."""
    start = 0
    for match in DATE.finditer(text.translate(NUMERALS)):
        yield text[start:match.start()], text[match.start():match.end()]
        start = match.end()
    yield text[start:], ""


def _replacements(rows):
    """A chapter cannot disambiguate different people with the same ASR spelling."""
    targets = defaultdict(set)
    for row in rows:
        if not _editable(row):
            continue  # An unrelated manual or damaged edit cannot authorize a chapter rewrite.
        for edit in row.corrections:
            if edit.get("source") == "entity":
                targets[edit["from"]].add(edit["to"])
    remaining = "\n".join(part for row in rows for part, _ in _date_parts(row.text))
    return {source: next(iter(words)) for source, words in targets.items()
            if source and len(words) == 1 and source not in remaining}


def _rewrite(text, words):
    if not words:
        return text
    # Match against the original field once. A replacement cannot trigger a second edit.
    terms = re.compile("|".join(re.escape(word) for word in sorted(words, key=len, reverse=True)))
    return "".join(terms.sub(lambda match: words[match.group()], part) + date for part, date in _date_parts(text))


def project(record, edits, rows):
    """Re-render only the affected fields. Never globally substitute a target back on undo.

    The bounded cache holds an original and our last rendering per edited title/summary.
    Its lifetime is the corresponding chapter generation. Key by span because legacy
    records do not have chapter IDs before their first semantic indexing pass.
    """
    fields = dict(record.get("_entity_fields", {}))
    chapters = []
    for chapter in record["chapters"]:
        start, end = chapter["start"], chapter["end"]
        # Match semantic.timed_rows and the precision of old persisted segments.
        if not any(start <= round(t, 2) < end for t, _, _ in edits):
            chapters.append(chapter)
            continue
        words = _replacements([s for s in rows if start <= round(s.start, 2) < end])
        chapter = dict(chapter)
        for field in ("title", "summary"):
            key = f"{float(start)}:{float(end)}:{field}"
            current = chapter.get(field) or ""
            base, rendered = fields.get(key, (current, current))
            if current != rendered:
                continue  # A later hand edit owns this field. Keep the other field independent.
            result = _rewrite(base, words)
            if result != current:
                chapter[field] = result
            if result == base:
                fields.pop(key, None)
            else:
                fields[key] = [base, result]
        chapters.append(chapter)
    result = {**record, "chapters": chapters}
    if fields:
        result["_entity_fields"] = fields
    else:
        result.pop("_entity_fields", None)
    return result
