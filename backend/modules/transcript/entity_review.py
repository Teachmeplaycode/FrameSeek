"""Offline Chinese entity candidates. Pronunciation finds possibilities, never establishes identity."""
from __future__ import annotations

from bisect import bisect_left
from collections import Counter, defaultdict
from difflib import SequenceMatcher
from functools import lru_cache
from hashlib import sha256
import re

HAN = re.compile(r"[\u3400-\u9fff]+")
DATE = re.compile(r"(?:[零〇一二三四五六七八九十两\d上个本下]+\s*月\s*[初廿零一二三四五六七八九十两\d]+"
                  r"|月\s*[初廿零一二三四五六七八九十两\d]+\s*[日号]|星期[一二三四五六日天])")
NUMERALS = str.maketrans("壹贰叁肆伍陆柒捌玖拾", "一二三四五六七八九十")
TERM_CUE = re.compile(r"(?:名叫|名字是|这就是|这位是|称作|叫作|著者|作者|教授|发言人|将领|题名|术语|定理|讲解|介绍|改编自|字为|称为|又称|所谓).{0,3}$")
FORMAT = re.compile(r"[\s。！？、，,.!?；;：:“”「」]")
PARTICLES = frozenset("的得地了呀嘛呢吧吗啊着哦嗯哎这么那就一个你我他她它是也而都把在和有到又还才去来要说")
DECIDED = {"accepted", "rejected", "undone"}
APPLIED = {"auto", "accepted"}
MAX_ITEMS = 256
MAX_GRAMS = 180_000


def restore_review(review, job_id):
    """Damaged local metadata must never become a new instruction to rewrite the transcript."""
    if (not isinstance(review, dict) or review.get("job_id") != job_id
            or type(review.get("revision")) is not int or not 1 <= review["revision"] < 2**53):
        return {}
    terms, items = review.get("terms"), review.get("items")

    def valid(item):
        return (isinstance(item, dict)
                and all(isinstance(item.get(k), str) and item[k] for k in ("id", "row", "from", "to", "preview"))
                and HAN.fullmatch(item["from"]) and HAN.fullmatch(item["to"])
                and 2 <= len(item["from"]) == len(item["to"]) <= 12
                and item.get("status") in ("pending", "auto", "accepted", "rejected", "undone")
                and type(item.get("offset")) is int and 0 <= item["offset"] < len(item["preview"])
                and type(item.get("revision")) is int and 0 < item["revision"] <= review["revision"]
                and all(type(item.get(k)) in (float, int) for k in ("start", "end"))
                and 0 <= item["start"] < item["end"] <= 1e12
                and isinstance(item.get("evidence"), list)
                and all(isinstance(e, dict) and e.get("source") in ("glossary", "screen", "repeat")
                        and isinstance(e.get("text", ""), str) for e in item["evidence"]))

    if (isinstance(terms, list) and len(terms) <= 64
            and all(isinstance(term, str) and 2 <= len(term) <= 12 and HAN.fullmatch(term) for term in terms)
            and isinstance(items, list) and all(valid(item) for item in items)):
        return review
    return {"job_id": job_id, "revision": review["revision"], "terms": [], "items": [], "damaged": True}


@lru_cache(maxsize=8192)
def _sounds(char):
    from pypinyin import Style, pinyin

    return tuple(pinyin(char, style=Style.NORMAL, heteronym=True)[0])


def _alike(a, b):
    return len(a) == len(b) and all(x == y or any(t in _sounds(y) for t in _sounds(x)) for x, y in zip(a, b))


def _hash(*values):
    return sha256(repr(values).encode()).hexdigest()[:24]


def _key(row):
    # Older transcripts persist centiseconds. Text alone must never identify a different utterance.
    return _hash(round(float(row.start), 2), round(float(row.end), 2), row.original_text or row.text)


def _base(row):
    """Remove only our own layer. Keep #168 spelling and any manual edits untouched."""
    text = row.text
    for change in reversed(row.corrections):
        if change.get("source") == "entity":
            pos, source, target = change.get("offset"), change.get("from"), change.get("to")
            if (type(pos) is not int or pos < 0 or not isinstance(change.get("id"), str)
                    or not isinstance(source, str) or not isinstance(target, str)
                    or not 2 <= len(source) == len(target) <= 12 or text[pos:pos+len(target)] != target):
                return None
            text = text[:pos] + source + text[pos+len(target):]
    return text


def _editable(row):
    """A transcript with an independent edit is not owned by spelling assistance."""
    if any(not isinstance(c, dict) or c.get("source") in ("manual", "user") for c in row.corrections):
        return False
    if not row.original_text:
        return not row.corrections
    text = row.original_text
    for change in row.corrections:
        if change.get("source") == "entity":
            continue
        if not isinstance(change.get("from"), str) or not change["from"] or not isinstance(change.get("to"), str):
            return False
        text = text.replace(change["from"], change["to"], 1)
    return text == _base(row)


def rebind_choices(rows, decisions):
    """Keep human decisions across small ASR time shifts and #168 spacing fixes only.

    The old key includes the original utterance. Recompute it with the previous times
    to check exact text identity. A repeated line at another moment is never a match.
    """
    if not decisions:
        return []
    ordered = sorted(rows, key=lambda r: r.start)
    starts = [r.start for r in ordered]
    result = []
    for old in decisions:
        start, end = old["start"], old["end"]
        tolerance = min(.12, (end - start) / 2)
        candidates = [row for row in ordered[bisect_left(starts, start - tolerance):bisect_left(starts, start + tolerance + 1e-8)]
                      if abs(row.end - end) <= tolerance
                      and _hash(round(float(start), 2), round(float(end), 2), row.original_text or row.text) == old["row"]]
        exact = [r for r in candidates if _key(r) == old["row"]]
        matches = exact or candidates
        if len(matches) != 1 or not _editable(matches[0]):
            result.append({**old, "inactive": True})
            continue
        row = matches[0]
        pos, source = old["offset"], old["from"]
        base = _base(row)
        if base[pos:pos+len(source)] != source:
            if base.count(source) != 1:
                result.append({**old, "inactive": True})
                continue
            pos = base.index(source)
        item = {**old, "row": _key(row), "start": row.start, "end": row.end, "offset": pos,
                "preview": base[:pos] + old["to"] + base[pos+len(source):]}
        item.pop("inactive", None)
        result.append(item)
    return result


def _grams(text, lengths):
    for run in HAN.finditer(text[:512]):
        for size in lengths:
            for pos in range(run.start(), run.end() - size + 1):
                yield pos, text[pos:pos+size]


def _repeats(rows):
    """At most three distinct source windows per spelling, with bounded memory on long recordings."""
    times = {}
    for row in rows:
        raw = DATE.sub(" ", row.original_text or row.text)
        for _, term in _grams(raw, (2, 3, 4, 5, 6)):
            if len(times) >= MAX_GRAMS and term not in times:
                continue
            if term not in times:
                times[term] = [row.start]
            elif len(times[term]) < 3 and all(abs(t - row.start) >= 4 for t in times[term]):
                times[term].append(row.start)
    return {word: points for word, points in times.items() if len(points) >= 2}


def _specific_repeat(text, pos, old, term, points):
    """A repeated arbitrary bigram isn't an entity. Look for a label, distinct phrase or name context."""
    from pypinyin.phrases_dict import phrases_dict

    if TERM_CUE.search(text[max(0, pos-10):pos]):
        return True
    if any(c in PARTICLES for c in old + term) or any(c in "零一二三四五六七八九十" for c in term):
        return False
    if len(term) < 3:
        return False
    # Longer phrases can also be supported by distinct, repeated utterances. Require a
    # lexical boundary or a dictionary phrase, rather than a slice of a longer sentence.
    before, after = text[max(0, pos-1):pos], text[pos+len(old):pos+len(old)+1]
    boundary = not after or not HAN.fullmatch(after)
    anchored = (not before or not HAN.fullmatch(before)) and boundary
    return ((term in phrases_dict and old not in phrases_dict) or (anchored and len(points) >= 3)
            or (len(term) >= 4 and boundary and re.search(r"应用|计算|使用|采用|可以做|进行", text[:pos][-5:])))


def _aligned(text, caption):
    """Find comparable spans using surrounding text. Ignore unrelated visible title bars."""
    from pypinyin.phrases_dict import phrases_dict

    raw = text[:512]
    line = caption.strip()[:256]
    if raw == line:
        return
    for tag, i, j, a, b in SequenceMatcher(None, raw, line, autojunk=False).get_opcodes():
        if tag != "replace":
            continue
        # Punctuation, when present in just one channel, is not part of the replacement.
        first = HAN.match(raw, i, j)
        second = HAN.match(line, a, b)
        if not first or not second:
            continue
        old, new = first.group(), second.group()
        if len(old) > 12 or not _alike(old, new):
            continue
        # Restore the unchanged edge of an idiom or a person's surname.
        for left in range(min(3, i, a), -1, -1):
            if raw[i-left:i] != line[a-left:a]:
                continue
            prefix = line[a-left:a]
            if (prefix + new in phrases_dict or (len(new) == 1 and left == 1)) and HAN.fullmatch(prefix):
                i, old, new = i-left, prefix + old, prefix + new
                break
        if 2 <= len(old) <= 12 and old != new:
            yield i, old, new


def _labels(text, caption):
    """An isolated label (e.g. a slide heading) need not have the sentence's word order."""
    for label in HAN.finditer(caption[:256]):
        target = label.group()
        if not 2 <= len(target) <= 12 or target in text:
            continue
        for pos, old in _grams(text, [len(target)]):
            if _alike(old, target):
                yield pos, old, target
            elif len(target) >= 4:
                # Longer labels sometimes have one near-sounding syllable. Only propose
                # them for review, with independent support required below.
                diff = [(a, b) for a, b in zip(old, target) if a != b]
                if len(diff) == 1 and any(
                    len(x) == len(y) and sum(a != b for a, b in zip(x, y)) == 1
                    for x in _sounds(diff[0][0]) for y in _sounds(diff[0][1])
                ):
                    yield pos, old, target


def _overlap(a, b):
    return a["offset"] < b["offset"] + len(b["from"]) and b["offset"] < a["offset"] + len(a["from"])


def inspect_entities(rows, captions, glossary=(), *, limit=MAX_ITEMS):
    """Generate proposals from the current video. Neither labels nor model outputs are inputs."""
    if not rows:
        return []
    repeated = _repeats(rows) if len(rows) >= 3 else {}
    words = set(glossary)
    # Group terms by pronunciation, including alternate readings of a surname's first character.
    index = defaultdict(set)
    lengths = set()
    for word in words | repeated.keys():
        if not (2 <= len(word) <= 12 and HAN.fullmatch(word)):
            continue
        lengths.add(len(word))
        for syllable in _sounds(word[0]):
            index[len(word), syllable].add(word)
    ordered = sorted(captions, key=lambda s: s.start)
    starts = [s.start for s in ordered]
    max_span = max((s.end - s.start for s in ordered), default=0)
    results = []
    for row in rows:
        if not _editable(row):
            continue
        text = _base(row)
        if not HAN.search(text):
            continue
        left = bisect_left(starts, row.start - 1 - max_span)
        right = bisect_left(starts, row.end + 1)
        nearby = [s for s in ordered[left:right] if s.end > row.start - 1]
        dates = [m.span() for m in DATE.finditer(text.translate(NUMERALS))]
        proposals = {}
        for pos, old in _grams(text, lengths):
            if old in words:
                continue
            for syllable in _sounds(old[0]):
                for term in index.get((len(old), syllable), ()):
                    if old == term or (old in repeated and term not in words):
                        continue
                    if _alike(old, term) and (term in words or _specific_repeat(text, pos, old, term, repeated[term])):
                        proposals[pos, old, term] = None
        for caption in nearby:
            for candidate in _labels(text, caption.text):
                # A title or speaker label, by itself, never warrants an automatic edit.
                proposals.setdefault(candidate, None)
            for candidate in _aligned(text, caption.text):
                proposals[candidate] = caption
        candidates = []
        for (pos, old, term), match in sorted(proposals.items()):
            preview = text[:pos] + term + text[pos+len(old):]
            if match is None and term in words and _alike(old, term):
                # A one-character ASR error inside a long term is often only a one-character
                # diff. Compare the entire utterance, not just SequenceMatcher's diff span.
                match = next((s for s in nearby if s.pos == "bottom" and term in s.text
                              and FORMAT.sub("", preview) == FORMAT.sub("", s.text)), None)
            in_date = any(pos < end and pos + len(old) > start for start, end in dates)
            if in_date and not (term in words and old.translate(NUMERALS) == term and DATE.match(term)):
                continue
            evidence = []
            if term in words:
                evidence.append({"source": "glossary"})
            for cap in nearby:
                if term in cap.text:
                    evidence.append({"source": "screen", "start": cap.start, "end": cap.end,
                                     "text": cap.text[:120], "aligned": cap is match})
            for t in repeated.get(term, ()):
                if abs(t - row.start) >= 4:
                    evidence.append({"source": "repeat", "start": t})
            sources = Counter(e["source"] for e in evidence)
            if not _alike(old, term) and not (sources["glossary"] or sources["repeat"]):
                other = next((s for s in rows if abs(s.start - row.start) >= 4 and term in (s.original_text or s.text)), None)
                if not other:
                    continue
                evidence.append({"source": "repeat", "start": other.start})
            if not sources["screen"] and not sources["glossary"] and sources["repeat"] < 2:
                continue
            # A visible homophone with no shared context is a suggestion. Require aligned
            # text AND independent corroboration for an automatic change. Always review short names.
            corroborated = sources["glossary"] or sources["repeat"] >= 2
            allow = (not in_date and len(term) >= 3 and match is not None and corroborated
                     and len(FORMAT.sub("", text)) - len(old) >= 2
                     and match.start < row.end and row.start < match.end and match.pos == "bottom"
                     and FORMAT.sub("", preview) == FORMAT.sub("", match.text))
            conflict = any(old in cap.text for cap in nearby) or old in words or old in repeated
            if any(w in text and w not in preview for w in words):
                conflict = True
            if match and any(cap.pos == "bottom" and cap.start < min(row.end, match.end)
                             and max(row.start, match.start) < cap.end and term not in cap.text
                             for cap in nearby):
                conflict = True
            key = _key(row)
            candidates.append({"id": _hash(key, pos, old, term), "row": key, "start": row.start, "end": row.end,
                               "offset": pos, "from": old, "to": term, "evidence": evidence[:8],
                               "preview": preview,
                               "status": "auto" if allow else "pending", "conflict": conflict})
        for entry in candidates:
            overlaps = [other for other in candidates if other is not entry and _overlap(entry, other)]
            # Multiple windows that describe the very same edit are one suggestion.
            same = [o for o in overlaps if o["preview"] == entry["preview"]]
            if same and min([entry, *same], key=lambda c: (
                    c["status"] != "auto", not any(e["source"] == "glossary" for e in c["evidence"]),
                    not any(e.get("aligned") for e in c["evidence"]), -len(c["from"]), c["offset"])) is not entry:
                continue
            if entry["conflict"] or any(o["preview"] != entry["preview"] for o in overlaps):
                entry.update(status="pending", conflict=True)
            results.append(entry)
    results.sort(key=lambda c: (c["status"] != "auto",
                                not any(e["source"] == "glossary" for e in c["evidence"]),
                                not any(e["source"] == "screen" for e in c["evidence"]), c["start"], c["offset"]))
    return results[:limit]


def apply_saved_choices(rows, review):
    """Called for new PCM patches as well as complete snapshots. Raw caches remain immutable."""
    by_row = defaultdict(list)
    for item in review.get("items", ()):
        if item["status"] in APPLIED and not item.get("inactive"):
            by_row[item["row"]].append(item)
    changed = []
    for row in rows:
        edits = by_row.get(_key(row), [])
        previous = [change for change in row.corrections if isinstance(change, dict) and change.get("source") == "entity"]
        if (not edits and not previous) or not _editable(row):
            continue
        base = text = _base(row)
        other = [c for c in row.corrections if c.get("source") != "entity"]
        changes = []
        for item in sorted(edits, key=lambda e: e["offset"]):
            pos, old, new = item["offset"], item["from"], item["to"]
            if text[pos:pos+len(old)] != old:
                continue
            text = text[:pos] + new + text[pos+len(old):]
            changes.append({"source": "entity", "from": old, "to": new, "offset": pos,
                            "id": item["id"], "revision": item["revision"], "status": item["status"]})
        if text == row.text and changes == previous:
            continue
        row.corrections = [*other, *changes]
        if row.original_text is None:
            row.original_text = base
        row.text = text
        changed.append(row)
    return changed
