"""Conservative, offline publication check for timed claims.

Only raw channel rows and independent inspections are inputs. In particular,
worker votes, chat history, chapter titles and evidence.save notes are not.
"""
from __future__ import annotations

import base64
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from hashlib import sha256
import json
import math
import re
import time
import unicodedata

from modules.llm.vision import VISION_CACHE_FILE
from .evidence import MARKER, SPAN, parse, seconds

PASS = {"supported", "revised_supported"}
CHANNELS = {
    "speech": {"auto_asr", "manual_subtitle", "speech"},
    "frame": {"raw_frame", "heatmap"},
    "screentext": {"screentext", "manual_subtitle"},
    "moment": {"auto_asr", "speech", "manual_subtitle", "raw_frame", "screentext", "heatmap"},
    "source": {"source"},
}


@dataclass(frozen=True)
class Material:
    """A timed primary reading. For an external source ref is the opened URL."""
    kind: str
    start: float
    end: float
    text: str
    ref: str


@dataclass(frozen=True)
class Recheck:
    """A replacement *including* its citations, or new independent readings."""
    replacement: str | None = None
    materials: tuple[Material, ...] = ()


def _tool_time(value) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, str):
        try:
            v = float(value)
            return v if math.isfinite(v) else None
        except ValueError:
            try:
                return seconds(value)
            except Exception:
                return None
    return None


def _tool_frame_materials(data: dict, *, allow_start_fallback: bool = True) -> list[Material]:
    frames = data.get("frames") or ()
    if not frames:
        return []
    secs = data.get("secs")
    if not isinstance(secs, list):
        secs = data.get("times")
    default_t = _tool_time(data.get("timestamp"))
    if default_t is None and allow_start_fallback:
        default_t = _tool_time(data.get("start"))
    out: list[Material] = []
    for i, url in enumerate(frames):
        if not isinstance(url, str) or not url:
            continue
        t = _tool_time(secs[i]) if isinstance(secs, list) and i < len(secs) else None
        if t is None:
            t = default_t
        if t is None:
            continue
        out.append(Material("raw_frame", t, t, "", url))
    return out


def tool_materials(name: str, event: dict) -> list[Material]:
    """Decode successful tool outputs only. A requested range proves nothing."""
    if event.get("exit_code") != 0:
        return []
    data = event.get("data") or {}
    ref = event.get("call_id", "")
    if name == "web.fetch" and data.get("url") and not data.get("blocked"):
        body = (event.get("stdout") or "").partition("\n")[2]
        return [Material("source", 0, 0, body, data["url"])]
    if name == "player.pause_at" and data.get("frames") and data.get("timestamp") is not None:
        # pause_at can land on a nearby cached frame. Only trust the returned time.
        t = float(data["timestamp"])
        ocr_rows: list[Material] = []
        for line in data.get("ocr_lines", ()):
            if m := re.match(r"「(.+)」（置信度", line):
                ocr_rows.append(Material("raw_frame", t, t, m[1], data["frames"][0]))
                ocr_rows.append(Material("screentext", t, t, m[1], data["frames"][0]))
        return ocr_rows + _tool_frame_materials(data)
    if name in ("player.step_forward", "player.fast_forward"):
        # Only trust per-frame returned timestamps (`secs`), never the requested playback interval (`start`).
        return _tool_frame_materials(data, allow_start_fallback=False)
    if name in ("player.crop_zoom", "frames.view", "frames.replay", "player.rewind_slowmo"):
        return _tool_frame_materials(data)
    if name not in ("frames.motion", "perception.calibrate"):
        return []
    if data.get("mode") == "screen_ocr":
        readings = []
        for line in data.get("ocr_lines", []):
            match = re.match(r"\[(\d+:\d{2}(?:\.\d+)?)\] 「(.+)」（置信度", line)
            if match:
                t = seconds(match[1])
                readings.append(Material("raw_frame", t, t, match[2], f"{ref}@{t}"))
                readings.append(Material("screentext", t, t, match[2], f"{ref}@{t}"))
        return readings
    if data.get("images") and "start" in data and "end" in data:
        return [Material("heatmap", data["start"], data["end"], data.get("camera", ""), ref)]
    return []


def _rows(job):
    for channel, default in ((job.transcript, "auto_asr"), (job.screentext, "screentext")):
        if not channel or getattr(channel, "status", "") == "disabled":
            continue
        for i, row in enumerate(channel.segments):
            if isinstance(row, (tuple, list)):
                start, end, text = row[:3]
            else:
                # Context-term corrections may be inferred from other windows.
                start, end = row.start, row.end
                text = getattr(row, "original_text", None) or row.text
            kind = getattr(row, "source_type", getattr(channel, "source_type", default))
            if kind != "manual_subtitle":
                kind = default
            if text and 0 <= start <= end and math.isfinite(end):
                yield Material(kind, start, end, text, f"{job.id}/{kind}/{i}")


def _resolve_job_frame_path(job, ref: str):
    """Map a tool-returned frame URL (/api/link-jobs/{id}/...) to a file under job.root."""
    if not ref or not getattr(job, "root", None):
        return None
    root = job.root.resolve()
    clean = ref.split("?", 1)[0].split("#", 1)[0]
    m = re.fullmatch(
        r"(?:/api/link-jobs/([^/]+)/)?(?:(frames|extra|crops)/([^/]+)|(replay)/([^/]+)/([^/]+))",
        clean,
    )
    if not m:
        return None
    if m.group(1) and getattr(job, "id", None) and m.group(1) != str(job.id):
        return None
    if m.group(2):
        top, parts = m.group(2), (m.group(3),)
    else:
        top, parts = m.group(4), (m.group(5), m.group(6))
    if any(p in ("", ".", "..") for p in parts):
        return None
    subdir = (root / top).resolve()
    candidate = subdir.joinpath(*parts).resolve()
    if not candidate.is_relative_to(subdir) or not candidate.is_relative_to(root) or not candidate.is_file():
        return None
    return candidate


def _frames(job, windows, extra_materials: Iterable[Material] = ()):
    """Bind a VisionRouter inspection to the exact bytes of an original or tool-inspected frame."""
    try:
        cache = json.loads((job.root / VISION_CACHE_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cache = {}
    descriptions = {}
    if isinstance(cache, dict):
        for key, value in cache.items():
            model, _, digest = key.rpartition(":")
            if not model or not isinstance(value, str) or not value.strip():
                continue
            # A last-write-wins choice between disagreeing models would manufacture agreement.
            if descriptions.setdefault(digest, value) != value:
                descriptions[digest] = ""

    def _describe(path) -> str:
        if not descriptions:
            return ""
        try:
            # Bypass the request encoder's stat cache. Restores can preserve size and mtime.
            uri = b"data:image/jpeg;base64," + base64.b64encode(path.read_bytes())
        except OSError:
            return ""
        return descriptions.get(sha256(uri).hexdigest(), "")

    seen_refs: set[str] = set()
    for slot in job.slots:
        if slot.status != "ok" or not any(_overlap(a, b, slot.time, slot.time) for a, b in windows):
            continue
        path = job.frame_path(slot.index)
        if not path.is_file():
            continue
        ref = f"{job.id}/frames/{slot.index}.jpg"
        seen_refs.add(ref)
        yield Material("raw_frame", slot.time, slot.time, _describe(path), ref)

    # Also resolve successfully inspected extra/crop frames returned by active viewing tools.
    for m in extra_materials:
        if m.kind != "raw_frame" or m.text.strip() or not m.ref or m.ref in seen_refs:
            continue
        if not any(_overlap(a, b, m.start, m.end) for a, b in windows):
            continue
        path = _resolve_job_frame_path(job, m.ref)
        if path is None:
            continue
        desc = _describe(path)
        if desc:
            seen_refs.add(m.ref)
            yield Material("raw_frame", m.start, m.end, desc, m.ref)


def _overlap(a, b, start, end):
    # clock() truncates to whole seconds. Never borrow the preceding/following second.
    if a == b:
        if start == end and abs(start - a) < 1e-6:
            return True  # decimal clock stamps can lose a fraction of a microsecond in conversion
        return (start < a + 1 if int(a) == a else start <= a) and (end > a or start == end == a)
    return start <= b and (end > a or start == end == a)


def _citations(text):
    items = parse(text)
    if not items:
        for m in SPAN.finditer(text):
            a, b = seconds(m[1]), seconds(m[2] or m[1])
            items.append(dict(kind="moment", start=min(a, b), end=max(a, b), marker=m[0], url=""))
    return items


def _snapshot(job, text, extra):
    rows = list(_rows(job)) + extra
    windows = [(c["start"], c["end"]) for c in _citations(text)
               if c["kind"] in ("frame", "moment") and c["start"] is not None]
    if windows:
        rows.extend(_frames(job, windows, extra))
    rows.sort(key=lambda m: m.start)
    return rows, sha256(repr(rows).encode()).hexdigest()[:16]


FENCE_OPEN = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n?", re.M)


def _split_code_fences(answer: str):
    """Yield (text, is_code) preserving fenced code blocks verbatim so labels never corrupt code."""
    pos = 0
    length = len(answer)
    while pos < length:
        m = FENCE_OPEN.search(answer, pos)
        if not m:
            yield answer[pos:], False
            return
        if m.start() > pos:
            yield answer[pos:m.start()], False
        fence_char = m.group(1)[0]
        fence_len = len(m.group(1))
        close_re = re.compile(rf"^[ \t]{{0,3}}{re.escape(fence_char)}{{{fence_len},}}[ \t]*(?:\n|$)", re.M)
        close = close_re.search(answer, m.end())
        end = close.end() if close else length
        yield answer[m.start():end], True
        pos = end


def _parts(answer):
    """Keep delimiters, Markdown, fenced code blocks, adjacent markers and punctuation in quotes intact."""
    boundary = re.compile(r"\[[^\]\n]*\]|「[^」\n]*」|“[^”\n]*”|[。！？!?；;\n]|\.(?=\s|$)|[，,]")
    for chunk, is_code in _split_code_fences(answer):
        if is_code:
            yield chunk, "", True
            continue
        start = 0
        for match in boundary.finditer(chunk):
            char = match[0][0]
            if char in "[「“":
                continue
            if char in "，," and not MARKER.search(chunk[start:match.start()]):
                continue
            yield chunk[start:match.start()], match[0], False
            start = match.end()
        if start < len(chunk):
            yield chunk[start:], "", False


ORDER = re.compile(r"按播放|按时间|视频先|先讲|先.+再|接着|随后|片头|片尾|最后一条可用记录")
CONNECTOR = re.compile(r"[、/]|以及|随后|然后|再讲|再说|并且|并|和|与")
NOUN_CONJUNCTION = re.compile(r"[、]|以及|和|与")
EXTERNAL = re.compile(r"史实|历史上|历史事实|现实中|实际上|据史料")
INFER = re.compile(r"推断|推测|猜测|可能|大概|或许|我认为|据此判断")
DIALOGUE = re.compile(r"台词|对白|原声|说[道了话：]|旁白|喊道|听到")
MOTION = re.compile(r"(?:镜头)?(?:向[左右上下])?(?:平移|移动|摇移|推进|拉远|静止|运动|转动)")
NOISE = re.compile(
    r"^(?:视频中?|画面中?|片中|剧中|作品中|旁白|台词|对白|字幕|屏幕上?|标题|原声|内容|这里|这一段|"
    r"解说|历史上|史实|随后|接着|先|再|最后|提到|讲述|讲到|讲|介绍|说道|说到|说|显示|写着|出现|的是|了|为|是|在)+"
)
NEGATIVE = re.compile(r"并未|并非|并不|没有|尚未|未曾|未|不曾|不是|不|否认|never|not", re.I)
CLAUSE_SPLIT = re.compile(r"[。！？!?；;，,\n]+")
DENIAL_CUE = re.compile(r"不实|不属实|不成立|虚假|虚构|谣言|假的|假消息|错误|错的|误传|辟谣|证伪|false|fake|debunked", re.I)
TRAILING_DENIAL = re.compile(
    r"^(?:(?:这[一种]?|那[一种]?|该)?的?(?:说法|传言|传闻|消息|结论|观点|报道|主张|一说|事情?|一事))?"
    r"(?:其实|实际上|根本|完全|纯属|显然|明显|也|都){0,3}"
    r"(?:(?:被|遭|遭到|受到)(?:否认|否定|辟谣|证伪)|"
    r"(?:并?[不未没非]|尚[未不]|从[未不]|无|毫无|绝非|纯属|属|为|是)?"
    r"(?:不实|不属实|不成立|不正确|不对|不准确|不存在|并非事实|不是事实|不是真的|非事实|"
    r"并未发生|没有发生|未发生|没发生|从未发生|没有依据|无依据|没有根据|无根据|毫无根据|"
    r"虚假|虚构|谣言|假的|假消息|错误|错的|误传|并不存在|并没有$|并未$|"
    r"isnottrue|isfalse|isfake|iswrong|isincorrect|neverhappened|didnthappen|didnothappen|wasdenied|wasdebunked))",
    re.I,
)


QUOTED = re.compile(r"「[^」\n]*」|“[^”\n]*”|\"[^\"\n]*\"|『[^』\n]*』")
SIGNED_NUMBER = re.compile(r"(?<![0-9a-zA-Z.])([+-]?\d+(?:\.\d+)?)(?![0-9.])")


def _numbers(text: str) -> list[str]:
    """Extract normalized signed decimal/integer tokens preserving '-' and '.'."""
    cleaned = unicodedata.normalize("NFKC", text).replace("\u2212", "-")
    out: list[str] = []
    for m in SIGNED_NUMBER.finditer(cleaned):
        tok = m.group(1)
        if tok.startswith("+"):
            tok = tok[1:]
        out.append(tok)
    return out


def _norm(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text).casefold() if c.isalnum())


def _aligned(text, raw):
    """Require the predicate and entities, not just one shared keyword.

    Allow discourse prefixes and common connectors between phrases. Retain
    names, signed/decimal numbers and polarity. Unknown paraphrases need independent review.
    """
    needle, hay = _norm(text), _norm(raw)
    if not needle or not hay:
        return False
    needle_nums = _numbers(text)
    if needle_nums:
        hay_nums = set(_numbers(raw))
        if any(num not in hay_nums for num in needle_nums):
            return False
    if _negated(text, raw):
        return False
    if needle == hay:
        return True
    needle = NOISE.sub("", needle) or needle
    terms = [t for t in re.split(r"以及|然后|并且|并|与|和|及", needle) if t]
    if not terms:
        return False
    cursor = 0
    for term in terms:
        pos = hay.find(term, cursor)
        if pos < 0 or NEGATIVE.search(hay[max(cursor, pos-4):pos]):
            return False
        if term[0].isdigit() and pos and hay[pos-1].isdigit():
            return False
        cursor = pos + len(term)
        if term[-1].isdigit() and cursor < len(hay) and hay[cursor].isdigit():
            return False
    return True


def _perspective(text, kinds):
    # Exclude attributed quotations from assistant inference classification:
    # `旁白「明天可能下雨」 [原声 00:05]` reports what the video said rather than an assistant guess.
    unquoted = QUOTED.sub("", text)
    if "inference" in kinds or INFER.search(unquoted):
        return "inference"
    if EXTERNAL.search(unquoted) or kinds & {"knowledge", "source"}:
        return "external_fact"
    return "video_order" if ORDER.search(unquoted) else "in_work_claim"


def _negated(phrase, raw):
    needle = NOISE.sub("", _norm(phrase))
    hay = _norm(raw)
    if not needle or NEGATIVE.search(needle) or DENIAL_CUE.search(needle):
        return False
    matched_clause = False
    for clause in CLAUSE_SPLIT.split(raw):
        chay = _norm(clause)
        pos = chay.find(needle)
        if pos < 0:
            continue
        matched_clause = True
        if pos > 0 and NEGATIVE.search(chay[max(0, pos - 4):pos]):
            return True
        if TRAILING_DENIAL.match(chay[pos + len(needle):]):
            return True
    if matched_clause:
        return False
    pos = hay.find(needle)
    if pos < 0:
        return needle in NEGATIVE.sub("", hay)
    return (pos > 0 and bool(NEGATIVE.search(hay[max(0, pos - 4):pos]))) or bool(
        TRAILING_DENIAL.match(hay[pos + len(needle):])
    )


def _matching_rows(phrase, eligible, extractive):
    # A long-overview quote can combine up to four consecutive ASR rows.
    # Require their literal words with no intervening gap, not a bag of topics.
    for i, row in enumerate(eligible):
        if not extractive and _aligned(phrase, row.text):
            return [row]
        if extractive and _norm(phrase) and _norm(row.text).startswith(_norm(phrase)):
            return [row]
        if row.kind not in CHANNELS["speech"]:
            continue
        group = [row]
        for following in eligible[i+1:i+4]:
            if following.kind != row.kind or following.start - group[-1].end > 1:
                break
            group.append(following)
            combined = "".join(m.text for m in group)
            if _norm(combined) == _norm(phrase):
                return group
    return []


def _edge_caption_rows(edge, body, item, eligible, duration):
    """A position label describes the citation, not words printed on screen."""
    if item["kind"] != "screentext" or not _norm(body):
        return []
    # Restrict both the citation and the original caption to the outer tenth,
    # capped at 30 seconds so a long recording cannot turn whole chapters into credits.
    limit = min(duration / 10, 30)
    lo, hi = (0, limit) if edge == "片头" else (duration - limit, duration)
    if not lo <= item["start"] <= item["end"] <= hi:
        return []
    return [m for m in eligible if lo <= m.start <= m.end <= hi and m.text.strip() == body][:1]


def _spoken_action_rows(action, eligible):
    """Match the whole clause. Substrings can drop a condition, a negation or part of a name."""
    for row in eligible:
        raw = row.text.strip().rstrip("。！")
        clause = re.sub(r"^(?:所以|于是)[，,]?\s*", "", raw)
        if raw == action[0] or clause in (action[0], action[0] + "了"):
            return [row]
        if len(eligible) == 1 and clause != raw and clause == action[1] + "就把" + action[2] + "了":
            return [row]
    return []


def _evaluate(job, fragment, rows, version, claim_id, extractive):
    parsed = parse(fragment)
    cites = parsed or _citations(fragment)
    text = MARKER.sub("", fragment).strip(" -*#\t")
    if not extractive and not parsed:
        text = SPAN.sub("", text)
    kinds = {i["kind"] for i in cites}
    perspective = "video_order" if extractive else _perspective(text, kinds)
    windows = [[i["start"], i["end"]] for i in cites if i["start"] is not None]
    result = dict(claim_id=claim_id, text=text, time_windows=windows,
                  source_types=sorted(kinds - {"moment"}), perspective=perspective,
                  material_refs=[], index_version=version, evidence_types=[])

    def finish(verdict, reason):
        result.update(verdict=verdict, reason=reason)
        return result

    if perspective == "inference" and "inference" not in kinds:
        return finish("insufficient", "unmarked_inference")
    if perspective == "external_fact" and "source" not in kinds:
        return finish("insufficient", "external_source_required")
    bindings = [i for i in cites if i["kind"] in CHANNELS]
    if not bindings:
        return finish("insufficient", "no_primary_material")
    if perspective == "video_order" and windows != sorted(windows):
        return finish("contradicted", "out_of_order")

    # Each span must independently ground its own part. Never flatten a long
    # gap into a single evidence window or accept a spare unrelated citation.
    # Avoid splitting conjoined subjects off a shared trailing predicate (e.g. "秦国和齐国统一六国").
    sections = CONNECTOR.split(text)
    connectors = CONNECTOR.findall(text)
    separate = len(windows) > 1 and len(sections) == len(bindings)
    if separate:
        cores = [NOISE.sub("", _norm(s)) or _norm(s) for s in sections]
        if any(not c for c in cores) or any(
            NOUN_CONJUNCTION.fullmatch(conn) and len(cores[i + 1]) >= len(cores[i]) + 2
            for i, conn in enumerate(connectors)
        ):
            separate = False
    for n, item in enumerate(bindings):
        kind, a, b = item["kind"], item["start"], item["end"]
        phrase = sections[n] if separate else text
        if kind == "source":
            local = [m for m in rows if m.kind == "source" and m.ref == item["url"] and m.ref]
        else:
            if a is None or b > float(job.video.duration or 0):
                return finish("insufficient", "invalid_window")
            local = [m for m in rows if m.kind in CHANNELS[kind] and _overlap(a, b, m.start, m.end)]
        types = {m.kind for m in local}
        if kind in ("frame", "screentext") and (not getattr(job.screentext, "segments", None)
                                                  or getattr(job.screentext, "status", "") == "disabled"):
            types.add("ocr_disabled")
        if not local and kind != "source":
            types.add({"speech": "silence", "frame": "missing_frame"}.get(kind, "no_material"))
        result["evidence_types"] = sorted(set(result["evidence_types"]) | types)
        result["source_types"] = sorted(set(result["source_types"]) |
                                        {"frame" if m.kind == "raw_frame" else m.kind for m in local})
        dialogue_kinds = CHANNELS["speech"] | {"source"}
        if kind == "screentext":
            dialogue_kinds = dialogue_kinds | {"screentext"}
        eligible = [m for m in local if m.text.strip()
                    and (m.kind != "heatmap" or MOTION.fullmatch(_norm(phrase)))
                    and (extractive or not DIALOGUE.search(phrase) or m.kind in dialogue_kinds)]
        if not eligible:
            result["material_refs"].extend(m.ref for m in local[:4])
            return finish("insufficient", "missing_or_weak_material")
        caption = None if extractive else re.fullmatch(r"(片头|片尾)字幕写着[：:]?\s*(.+)", phrase.strip())
        action = None
        if not extractive and kinds == {"speech"} and len(bindings) == 1 and perspective == "in_work_claim":
            action = re.fullmatch(r"([\u4e00-\u9fff]+)把([^把，。？！,!?]+)", phrase.strip())
        if caption:
            body = caption[2]
            if QUOTED.fullmatch(body):
                body = body[1:-1]
            terms = [body]
        elif not extractive and not action and len(bindings) == 1 and len(sections) > 1 and all(sections):
            terms = sections
        else:
            terms = [phrase]
        conflicts = [] if extractive else [m for m in eligible if any(_negated(t, m.text) for t in terms)]
        if conflicts:
            result["material_refs"].extend(m.ref for m in conflicts[:4])
            return finish("contradicted", "negated_in_material")
        if extractive and kind == "frame":
            # A picture quote is one complete, previously recorded reading. Do not borrow a
            # neighbouring sample in the same second or normalize away a sign or decimal point.
            matched = [m for m in eligible if m.kind == "raw_frame" and a == b
                       and m.start == m.end and abs(m.start - a) < 1e-6 and m.text.strip() == phrase][:1]
        elif caption:
            matched = _edge_caption_rows(caption[1], body, item, eligible, float(job.video.duration or 0))
        elif action:
            matched = _spoken_action_rows(action, eligible)
        else:
            matched = _matching_rows(phrase, eligible, extractive)
        if not matched and len(terms) > 1 and a != b:
            # A single explicit range may cover two events in separate rows.
            # Require every term in order without searching outside the range.
            it = iter(eligible)
            for term in terms:
                row = next((m for m in it if _aligned(term, m.text)), None)
                if row is None:
                    matched = []
                    break
                matched.append(row)
        if not matched:
            result["material_refs"].extend(m.ref for m in eligible[:4])
            return finish("contradicted", "content_mismatch")
        result["material_refs"].extend(m.ref for m in matched)
    return finish("supported", "aligned")


def verification_metrics(claims, extra_latency_ms, labels: Mapping[str, str] | None = None):
    """Labels describe the original claims. A verified rewrite is not a false
    pass of the original. Without independent labels, error rates are unknown.
    """
    labels = labels or {}
    positive = negative = fp = fn = supported = 0
    for claim in claims:
        passed = claim["verdict"] in PASS
        supported += passed
        label = labels.get(claim["claim_id"])
        original_passed = claim["verdict"] == "supported"
        if label == "supported":
            positive += 1
            fn += not original_passed
        elif label in ("contradicted", "insufficient"):
            negative += 1
            fp += original_passed
    return {"total": len(claims), "supported": supported,
            "support_rate": supported / len(claims) if claims else None,
            "false_pass_rate": fp / negative if negative else None,
            "false_reject_rate": fn / positive if positive else None,
            "negative_samples": negative, "positive_samples": positive,
            "extra_latency_ms": round(extra_latency_ms, 3)}


def verify_answer_claims(job, answer: str, *, path: str = "followup",
                         materials: Iterable[Material] = (),
                         recheck_fn: Callable[[dict], Recheck | None] | None = None,
                         max_rechecks: int = 1, withdraw: bool = False,
                         labels: Mapping[str, str] | None = None,
                         extractive: bool = False) -> dict:
    """Gate once before publication. The recheck budget is shared by the answer.

    A callback receives a flagged claim and may return fresh readings or a
    revised, cited sentence. It cannot set a verdict or reuse a previous match.
    """
    started = time.perf_counter()
    extra = list(materials)
    rows, version = _snapshot(job, answer, extra)
    output, claims = [], []
    attempts = 0
    parts = ((line, "", False) for line in answer.splitlines(keepends=True)) if extractive else _parts(answer)
    for fragment, sep, is_code in parts:
        if is_code:
            output.append(fragment + sep)
            continue
        original = fragment
        if extractive:
            # Only timed verbatim excerpts, not navigation headings or gap notices.
            quote = re.search(r"(\[(?:原声|画面文字|画面) [^\]]+\]) 「(.*)」", fragment)
            if not quote:
                output.append(fragment)
                continue
            fragment = quote[1] + quote[2]
        if not _norm(MARKER.sub("", fragment)) or (
            fragment.strip().startswith(("##", "注：时间片")) and not _citations(fragment)
        ):
            output.append(original + sep)
            continue
        claim_id = f"c{len(claims)+1}"
        history = []
        while True:
            result = _evaluate(job, fragment, rows, version, claim_id, extractive)
            if result["verdict"] == "supported":
                if history:
                    result["verdict"] = "revised_supported"
                break
            if not recheck_fn or attempts >= max_rechecks:
                break
            attempts += 1
            update = recheck_fn(dict(result))
            if not update:
                break
            history.append(result)
            if update.replacement is not None:
                fragment = update.replacement
            extra.extend(update.materials)
            rows, version = _snapshot(job, answer + "\n" + fragment, extra)

        result["history"] = history
        result["assessment"] = result["verdict"]
        rendered = original if extractive and not history else fragment
        if result["verdict"] not in PASS:
            if withdraw:
                result["verdict"] = "withdrawn"
                rendered = ""
                sep = "\n" if sep == "\n" else ""
            else:
                result["verdict"] = "marked_unverified"
                tag = "[推断]" if result["reason"] == "unmarked_inference" else ""
                if re.fullmatch(r"答案\s*[:：]\s*[A-F]", fragment.strip()):
                    rendered = "以下选项未证实。\n" + rendered
                elif re.fullmatch(r"\s*\|.*\|\s*", rendered) and not re.fullmatch(r"\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*", rendered):
                    stripped = rendered.rstrip()
                    rendered = stripped[:-1].rstrip() + "（未证实） |" + rendered[len(stripped):]
                else:
                    rendered = tag + rendered.rstrip() + "（未证实）" + rendered[len(rendered.rstrip()):]
        claims.append(result)
        output.append(rendered + sep)

    return {"answer": "".join(output), "path": path, "claims": claims, "rechecks": attempts,
            "blocked": any(c["verdict"] not in PASS for c in claims),
            "metrics": verification_metrics(claims, (time.perf_counter()-started)*1000, labels)}
