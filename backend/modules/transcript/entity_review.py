"""Offline Chinese entity candidates. Pronunciation finds possibilities, never establishes identity."""
from __future__ import annotations

from bisect import bisect_left
from collections import Counter, defaultdict
from difflib import SequenceMatcher
from functools import lru_cache
from hashlib import sha256
import re

HAN = re.compile(r"[\u3400-\u9fff]+")
ENGLISH_TERM = re.compile(r"[A-Za-z][A-Za-z0-9 ._+#'&/-]{0,30}[A-Za-z0-9+#]")
DATE = re.compile(r"(?:[零〇一二三四五六七八九十两\d上个本下正冬腊]+\s*月\s*[初廿零一二三四五六七八九十两\d]+"
                  r"|月\s*[初廿零一二三四五六七八九十两\d]+\s*[日号]|(?:星期|礼拜|周)[一二三四五六日天]"
                  r"|(?:元旦|除夕|春节|清明|端午|七夕|中秋|重阳|冬至)(?=节|当天|当日|前后))")
NUMERALS = str.maketrans("壹贰叁肆伍陆柒捌玖拾", "一二三四五六七八九十")
TERM_CUE = re.compile(r"(?:名叫|名字是|这就是|这位是|称作|叫作|著者|作者|教授|发言人|将领|题名|术语|定理|讲解|介绍|改编自|字为|称为|又称|所谓).{0,3}$")
FORMAT = re.compile(r"[\s。！？、，,.!?；;：:“”「」]")
PARTICLES = frozenset("的得地了呀嘛呢吧吗啊着哦嗯哎这么那就一个你我他她它是也而都把在和有到又还才去来要说")
DECIDED = {"accepted", "rejected", "undone"}
APPLIED = {"auto", "accepted"}
MAX_ITEMS = 256
MAX_GRAMS = 180_000


def _valid_edit(item, *, revision=2**53 - 1, rendered=False):
    """Validate persisted decisions and the smaller corrections on rendered rows."""
    if not isinstance(item, dict):
        return False
    source, target, status = item.get("from"), item.get("to"), item.get("status")
    if (not isinstance(source, str) or not 2 <= len(source) <= 12 or not HAN.fullmatch(source)
            or not valid_term(target) or source == target
            or not isinstance(item.get("id"), str) or not item["id"]
            or type(item.get("offset")) is not int or item["offset"] < 0
            or type(item.get("revision")) is not int or not 0 < item["revision"] <= revision
            or status not in ("pending", "auto", "accepted", "rejected", "undone")):
        return False
    # Only an equal-length Chinese spelling is eligible for automatic correction.
    if HAN.fullmatch(target):
        if abs(len(source) - len(target)) > 1 or (status == "auto" and len(source) != len(target)):
            return False
    elif status == "auto":
        return False
    if rendered:
        return status in APPLIED
    return (isinstance(item.get("row"), str) and bool(item["row"])
            and isinstance(item.get("preview"), str) and item["preview"].startswith(target, item["offset"])
            and type(item.get("inactive", False)) is bool
            and all(type(item.get(k)) in (float, int) for k in ("start", "end"))
            and 0 <= item["start"] < item["end"] <= 1e12
            and isinstance(item.get("evidence"), list)
            and all(isinstance(e, dict) and e.get("source") in ("glossary", "screen", "repeat")
                    and isinstance(e.get("text", ""), str) for e in item["evidence"]))


def restore_review(review, job_id):
    """Damaged local metadata must never become a new instruction to rewrite the transcript."""
    if (not isinstance(review, dict) or review.get("job_id") != job_id
            or type(review.get("revision")) is not int or not 1 <= review["revision"] < 2**53):
        return {}
    terms, items = review.get("terms"), review.get("items")

    if (isinstance(terms, list) and len(terms) <= 64 and all(map(valid_term, terms))
            and isinstance(items, list) and all(_valid_edit(item, revision=review["revision"]) for item in items)):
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
    if not isinstance(text, str) or not isinstance(row.corrections, list):
        return None
    # Correction offsets are in the rendered string. Undo from the right so
    # replacing a long English term never shifts an offset left of it.
    right = len(text)
    for change in reversed(row.corrections):
        if not isinstance(change, dict):
            return None
        if change.get("source") == "entity":
            if not _valid_edit(change, rendered=True):
                return None
            pos, source, target = change["offset"], change["from"], change["to"]
            if pos + len(target) > right or not text.startswith(target, pos):
                return None
            text = text[:pos] + source + text[pos+len(target):]
            right = pos
    return text


def _editable(row):
    """A transcript with an independent edit is not owned by spelling assistance."""
    if not isinstance(row.text, str) or not isinstance(row.corrections, list):
        return False
    if any(not isinstance(c, dict) or c.get("source") in ("manual", "user") for c in row.corrections):
        return False
    if row.original_text is None:
        return not row.corrections
    text = row.original_text
    if not isinstance(text, str) or not text:
        return False
    for change in row.corrections:
        if change.get("source") == "entity":
            continue
        if not isinstance(change.get("from"), str) or not change["from"] or not isinstance(change.get("to"), str):
            return False
        # Replay the same word boundaries as the tutorial pass. Plain replace
        # may hit an earlier substring inside a longer identifier.
        pattern = rf"(?<![A-Za-z0-9_]){re.escape(change['from'])}(?![A-Za-z0-9_])"
        text, count = re.subn(pattern, lambda _: change["to"], text, count=1)
        if not count:
            return False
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
        if not isinstance(old, dict):
            continue
        if not _valid_edit(old):
            result.append({**old, "inactive": True})
            continue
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
        # Reconstruct the exact old input, including the occurrence on which
        # the user voted. A spacing fix may move it past another identical name.
        prefix = old["preview"][:pos]
        prior = prefix + source + old["preview"][pos+len(old["to"]):]
        if base != prior:
            if "".join(base.split()).casefold() != "".join(prior.split()).casefold():
                result.append({**old, "inactive": True})
                continue
            index = len("".join(prefix.split()))
            pos = next((m.start() for i, m in enumerate(re.finditer(r"\S", base)) if i == index), -1)
            if pos < 0 or not base.startswith(source, pos):
                result.append({**old, "inactive": True})
                continue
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
    """Track up to three independent windows and distinguish whole words from repeated substrings."""
    windows, lines = {}, []
    for n, row in enumerate(rows):
        raw = (row.original_text or row.text)[:512]
        for date in DATE.finditer(raw.translate(NUMERALS)):
            raw = raw[:date.start()] + " " * len(date.group()) + raw[date.end():]
        lines.append(raw)
        for pos, term in _grams(raw, (2, 3, 4, 5, 6)):
            if len(windows) >= MAX_GRAMS and term not in windows:
                continue
            occurrences = windows.setdefault(term, [])
            if len(occurrences) < 3 and all(abs(t - row.start) >= 4 for t, _, _ in occurrences):
                occurrences.append((row.start, n, pos))
    times, standalone = {}, set()
    for term, occurrences in windows.items():
        if len(occurrences) < 2:
            continue
        times[term] = [t for t, _, _ in occurrences]
        left, right = set(), set()
        for _, n, pos in occurrences:
            line, end = lines[n], pos + len(term)
            a, b = line[max(pos - 1, 0):pos], line[end:end+1]
            left.add(a if a not in PARTICLES and HAN.fullmatch(a) else "")
            right.add(b if b not in PARTICLES and HAN.fullmatch(b) else "")
        # If all examples belong to the same longer phrase, that phrase is
        # the candidate. A substring such as 海编 in 上海编辑部 is not.
        if (len(left) > 1 or "" in left) and (len(right) > 1 or "" in right):
            standalone.add(term)
    return times, standalone


def _specific_repeat(text, pos, old, term, points, standalone):
    """A repeated arbitrary bigram isn't an entity. Look for a label, distinct phrase or name context."""
    from pypinyin.phrases_dict import phrases_dict

    if not standalone:
        return False
    if TERM_CUE.search(text[max(0, pos-10):pos]):
        return True
    if any(c in PARTICLES for c in old + term) or any(c in "零一二三四五六七八九十" for c in term):
        return False
    before, after = text[max(0, pos-1):pos], text[pos+len(old):pos+len(old)+1]
    boundary = not after or not HAN.fullmatch(after)
    anchored = (not before or not HAN.fullmatch(before)) and boundary
    if any(a == b for a, b in zip(old, term)):
        if (len(term) >= 3 or boundary or after in PARTICLES or not before or not HAN.fullmatch(before)
                or text[:pos].endswith(("使用", "利用", "采用", "调用", "运行", "经过", "通过", "改用", "用"))):
            return True
    if len(term) < 3:
        return False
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


def _heading_matches(text, caption):
    """Maximal phonetic spans inside an OCR heading, including labels embedded in a longer line."""
    if not caption or caption in text or text in caption:
        return
    # Index by first syllable instead of comparing every pair of n-grams in two long paragraphs.
    starts = defaultdict(dict)
    for label in HAN.finditer(caption[:256]):
        word = label.group()
        for i, char in enumerate(word[:-1]):
            if char in PARTICLES:
                continue
            for sound in _sounds(char):
                # Each starting syllable only needs the preceding character and a
                # 12-character lookahead. Ignore high-frequency OCR repetition.
                bucket = starts[sound]
                if len(bucket) < 24:
                    bucket.setdefault((word[max(i-1, 0):i], word[i:i+12]), (word, i))
    for run in HAN.finditer(text[:512]):
        spoken = run.group()
        for i, char in enumerate(spoken[:-1]):
            if char in PARTICLES:
                continue
            for sound in _sounds(char):
                for word, j in starts.get(sound, {}).values():
                    if (i and j and spoken[i-1] not in PARTICLES and word[j-1] not in PARTICLES
                            and _alike(spoken[i-1], word[j-1])):
                        continue
                    size = 1
                    while size < min(12, len(spoken)-i, len(word)-j):
                        a, b = spoken[i+size], word[j+size]
                        if a in PARTICLES or b in PARTICLES:
                            break
                        if not _alike(a, b):
                            # A differing final nasal is common in a proper name. Require
                            # at least two identical characters immediately to its left.
                            if (size >= 2 and spoken[i+size-2:i+size] == word[j+size-2:j+size]
                                    and any(x + "g" == y or y + "g" == x
                                            for x in _sounds(a) for y in _sounds(b) if x.endswith(("n", "ng")))):
                                size += 1
                            break
                        size += 1
                    old, term = spoken[i:i+size], word[j:j+size]
                    if (size >= 2 and old != term and term not in text and old not in caption
                            and (size >= 3 or any(a == b for a, b in zip(old, term)))):
                        yield run.start() + i, old, term


def _omissions(text, targets):
    """Only match an internal missing character between two exact, two-character anchors."""
    for term in targets:
        if not 5 <= len(term) <= 12 or not HAN.fullmatch(term) or term in text:
            continue
        for middle in range(2, len(term) - 2):
            short = term[:middle] + term[middle+1:]
            for found in re.finditer(short, text[:512]):
                yield found.start(), short, term


# Spoken names in software tutorials. These pronunciations are only lookup keys.
# The proposed spelling must be present in the user's glossary or the adjacent frame.
SPOKEN_NAMES = {
    "Python": ("pai sen", "pai shen"), "Docker": ("duo ke", "dao ke"), "JSON": ("jie sen", "jie song"),
    "Java": ("jia wa", "zha wa"), "JavaScript": ("jia wa si ke li pu te",),
    "Git": ("ji te", "gei te"), "GitHub": ("ji te ha bu", "gei te ha bu"),
    "Linux": ("lin na ke si", "li na ke si"), "Rust": ("la si te",), "Kotlin": ("ke te lin",),
    "Blender": ("bu lan de", "bu lun de"), "Excel": ("ai ke sai er", "ai ke se er"),
    "Chrome": ("ke luo mu",), "Google": ("gu ge",), "Figma": ("fei ge ma",),
}
SOFTWARE = re.compile(r"(?<![A-Za-z0-9_])(?:" + "|".join(SPOKEN_NAMES) + r")(?![A-Za-z0-9_])", re.I)


def _loanwords(text, terms):
    for term in terms:
        for sounds in SPOKEN_NAMES[term]:
            syllables = sounds.split()
            for pos, old in _grams(text, [len(syllables)]):
                if all(s in _sounds(c) for c, s in zip(old, syllables)):
                    yield pos, old, term


def valid_term(term):
    return isinstance(term, str) and bool(
        (2 <= len(term) <= 12 and HAN.fullmatch(term)) or ENGLISH_TERM.fullmatch(term)
    )


def _screen_excerpt(text, term, software):
    """Show the spelling that justified this proposal even on a dense frame."""
    if software:
        pos = next((m.start() for m in SOFTWARE.finditer(text[:256])
                    if m.group().casefold() == term.casefold()), -1)
    else:
        pos = text.find(term)
    if pos < 0:
        return None
    left = max(0, min(pos - 48, len(text) - 120))
    return text[left:left+120]


def inspect_entities(rows, captions, glossary=(), *, limit=MAX_ITEMS):
    """Generate proposals from the current video. Neither labels nor model outputs are inputs."""
    if not rows:
        return []
    repeated, standalone = _repeats(rows) if len(rows) >= 3 else ({}, set())
    words = set(glossary)
    software = {name.casefold(): name for name in SPOKEN_NAMES}
    names = {software[w.casefold()] for w in words if w.casefold() in software}
    words.update(names)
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
                    if _alike(old, term) and (term in words or _specific_repeat(
                            text, pos, old, term, repeated[term], term in standalone)):
                        proposals[pos, old, term] = None
        labels = set(words)
        local_names = set(names)
        for caption in nearby:
            labels.update(m.group() for m in HAN.finditer(caption.text[:256]))
            local_names.update(software[m.group().casefold()] for m in SOFTWARE.finditer(caption.text[:256]))
            for candidate in _labels(text, caption.text):
                # A title or speaker label, by itself, never warrants an automatic edit.
                proposals.setdefault(candidate, None)
            for candidate in _aligned(text, caption.text):
                proposals[candidate] = caption
        suggestions = set(_omissions(text, labels)) | set(_loanwords(text, local_names))
        for caption in nearby:
            suggestions.update(_heading_matches(text, caption.text[:256]))
        additional = suggestions.difference(proposals)
        for candidate in additional:
            proposals[candidate] = None
        candidates = []
        for (pos, old, term), match in sorted(proposals.items()):
            preview = text[:pos] + term + text[pos+len(old):]
            # Explicit spelling, e.g. “姓张，恒是恒心的恒”, outweighs pronunciation alone.
            if any(re.search(rf"{c}(?:字)?是.{{1,6}}的{c}", text[pos:pos+30])
                   for c in old if c not in term):
                continue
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
                excerpt = _screen_excerpt(cap.text, term, term in local_names)
                if excerpt:
                    evidence.append({"source": "screen", "start": cap.start, "end": cap.end,
                                     "text": excerpt, "aligned": cap is match})
            for t in repeated.get(term, ()) if term in standalone else ():
                if abs(t - row.start) >= 4:
                    evidence.append({"source": "repeat", "start": t})
            sources = Counter(e["source"] for e in evidence)
            suggest_only = (pos, old, term) in additional
            if not suggest_only and not _alike(old, term) and not (sources["glossary"] or sources["repeat"]):
                other = next((s for s in rows if abs(s.start - row.start) >= 4 and term in (s.original_text or s.text)), None)
                if not other:
                    continue
                evidence.append({"source": "repeat", "start": other.start})
            if not sources["screen"] and not sources["glossary"] and sources["repeat"] < 2:
                continue
            # A visible homophone with no shared context is a suggestion. Require aligned
            # text AND independent corroboration for an automatic change. Always review short names.
            corroborated = sources["glossary"] or (term in standalone and sources["repeat"] >= 2)
            allow = (not suggest_only and not in_date and len(term) >= 3 and match is not None and corroborated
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
            # Many identical frames should not hide the specific subtitle and
            # independent occurrences that justified an automatic edit.
            if len(evidence) > 8:
                evidence.sort(key=lambda e: e["source"] == "screen" and not e.get("aligned"))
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
    if not rows or not isinstance(review, dict) or review.get("damaged") or not isinstance(review.get("items"), list):
        return []
    revision = review.get("revision", 2**53 - 1)
    if type(revision) is not int or not 0 < revision < 2**53:
        return []
    # Partial PCM windows can only replay exact row identities. Small timing
    # shifts are resolved by a later scan with the full set of utterances.
    keyed = [(_key(row), row) for row in rows]
    keys = {key for key, _ in keyed}
    active, decisions = [], {}
    for item in review["items"]:
        if not _valid_edit(item, revision=revision):
            return []
        if item.get("inactive") or item["row"] not in keys:
            continue
        if item["status"] in DECIDED:
            decisions[item["row"], item["id"]] = item["revision"]
        if item["status"] in APPLIED:
            active.append(item)
    by_row = defaultdict(list)
    for item in rebind_choices(rows, active):
        by_row[item["row"]].append(item)
    changed = []
    for key, row in keyed:
        edits = by_row.get(key, [])
        if not isinstance(row.corrections, list) or any(item.get("inactive") for item in edits):
            continue
        previous = [change for change in row.corrections if isinstance(change, dict) and change.get("source") == "entity"]
        if (not edits and not previous) or not _editable(row):
            continue
        # A missing, pending or older suggestion cannot revoke a human choice.
        if any(c["status"] == "accepted" and decisions.get((key, c["id"]), 0) < c["revision"] for c in previous):
            continue
        base = _base(row)
        other = [c for c in row.corrections if c.get("source") != "entity"]
        ordered = sorted(edits, key=lambda e: e["offset"])
        if any(_overlap(a, b) for a, b in zip(ordered, ordered[1:])):
            continue
        # Choices point into the tutorial-normalized base, never into a
        # previous replacement. Store the actual output offsets for undo.
        pieces, changes = [], []
        cursor = shift = 0
        for item in ordered:
            pos, old, new = item["offset"], item["from"], item["to"]
            pieces.extend((base[cursor:pos], new))
            changes.append({"source": "entity", "from": old, "to": new, "offset": pos + shift,
                            "id": item["id"], "revision": item["revision"], "status": item["status"]})
            cursor = pos + len(old)
            shift += len(new) - len(old)
        pieces.append(base[cursor:])
        text = "".join(pieces)
        if text == row.text and changes == previous:
            continue
        row.corrections = [*other, *changes]
        if row.original_text is None:
            row.original_text = base
        row.text = text
        changed.append(row)
    return changed
