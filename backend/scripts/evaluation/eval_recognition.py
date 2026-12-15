"""Score saved transcript and screentext responses offline (#165). See docs/evals/recognition-baseline.md."""
from __future__ import annotations

import argparse
from difflib import SequenceMatcher
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import unicodedata


def normalize(text: str) -> str:
    folded = " ".join(unicodedata.normalize("NFKC", text).casefold().split())
    return re.sub(r"(?<=[一-鿿]) (?=[一-鿿])", "", folded)


def chars(text: str) -> str:
    return "".join(c for c in normalize(text) if c != " " and not unicodedata.category(c).startswith("P"))


def edits(a: str, b: str) -> int:
    """Levenshtein distance in linear space."""
    if len(b) > len(a):
        a, b = b, a
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        row = [i]
        for j, y in enumerate(b, 1):
            row.append(min(prev[j] + 1, row[-1] + 1, prev[j - 1] + (x != y)))
        prev = row
    return prev[-1]


def time_valid(t) -> bool:
    return type(t) in (int, float) and math.isfinite(t) and t >= 0


def check_rows(rows, *, frames=False):
    if not isinstance(rows, list):
        raise ValueError("需要数组")
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("text"), str) or not row["text"].strip():
            raise ValueError("缺少有效 text")
        if frames:
            if not time_valid(row.get("time")):
                raise ValueError("需要非负帧时间 time")
        elif not time_valid(row.get("start")) or not time_valid(row.get("end")) or row["end"] <= row["start"]:
            raise ValueError("需要有效的 start、end 时间区间")
    return rows


def terms(values) -> set[str]:
    if not isinstance(values, list) or any(not isinstance(v, str) or not v.strip() for v in values):
        raise ValueError("术语必须是非空字符串组成的数组")
    return {normalize(v) for v in values}


def contains(text: str, term: str) -> bool:
    # CAD inside AutoCAD is not an extra hit. Chinese words need no spaces.
    left = r"(?<![a-z0-9])" if re.match("[a-z0-9]", term[0]) else ""
    right = r"(?![a-z0-9])" if re.match("[a-z0-9]", term[-1]) else ""
    return re.search(left + re.escape(term) + right, text) is not None


def predictions(path: Path, row: dict, *, original=False) -> list[dict] | None:
    # Hash the same bytes used to score, including malformed responses.
    row["sha256"][path.name] = None
    try:
        raw = path.read_bytes()
        row["sha256"][path.name] = sha256(raw).hexdigest()
        data = json.loads(raw)
        if not isinstance(data, dict) or data.get("status", "done") not in ("done", "empty"):
            raise ValueError("未完成识别")
        rows = check_rows(data.get("segments"))
        if data.get("count", len(rows)) != len(rows) or (data.get("status") == "empty" and rows):
            raise ValueError("识别条数不一致")
        if original:
            for s in rows:
                if s.get("corrections"):
                    original_text = s.get("original_text")
                    if not isinstance(original_text, str) or not original_text.strip():
                        raise ValueError("已校正句缺少 original_text")
                    s["text"] = original_text
        return rows
    except (OSError, ValueError) as exc:
        row["errors"].append(f"{path.name} {exc.strerror if isinstance(exc, OSError) else exc}")
        return None


def offsets(ref: list[dict], hyp: list[dict]) -> list[float]:
    """Compare endpoints of ordered exact sentence matches. Always report coverage alongside MAE."""
    matcher = SequenceMatcher(None, [chars(s["text"]) for s in ref], [chars(s["text"]) for s in hyp],
                              autojunk=False)
    return [(abs(ref[i+k]["start"] - hyp[j+k]["start"]) + abs(ref[i+k]["end"] - hyp[j+k]["end"])) / 2
            for i, j, n in matcher.get_matching_blocks() for k in range(n)]


def score(clip: dict, folder: Path, vocabulary: set[str], asr_text: str) -> dict:
    ref, frames = clip["segments"], clip["frames"]
    expected = terms(clip["terms"])
    text = chars(" ".join(s["text"] for s in ref))
    row = dict(id=clip["id"], errors=[], sha256={}, chars=len(text), sentences=len(ref), terms=len(expected),
               edits=None, hits=None, false_positives=None, hallucinated_chars=None, offsets_s=[],
               frames=len(frames), ocr_chars=sum(len(chars(f["text"])) for f in frames), ocr_edits=None)
    hyp = predictions(folder / "transcript.json", row, original=asr_text == "original")
    if hyp is not None:
        transcript = normalize(" ".join(s["text"] for s in hyp))
        found = {t for t in vocabulary if contains(transcript, t)}
        row.update(hits=len(found & expected), false_positives=sorted(found - expected),
                   missed=sorted(expected - found), offsets_s=offsets(ref, hyp))
        if ref:
            row["edits"] = edits(text, chars(transcript))
        else:
            row["hallucinated_chars"] = len(chars(transcript))

    if frames:
        captions = predictions(folder / "screentext.json", row)
        if captions is not None:
            row["ocr_edits"] = sum(
                edits(chars(f["text"]), chars(" ".join(c["text"] for c in captions
                                                       if c["start"] <= f["time"] < c["end"])))
                for f in frames)
    return row


def ratio(n, d):
    return round(n / d, 6) if n is not None and d else None


def summary(rows: list[dict]) -> dict:
    def total(key, required):
        values = [r[key] for r in rows if required(r)]
        return sum(values) if values and None not in values else None

    speech_edits = total("edits", lambda r: r["sentences"])
    ocr_edits = total("ocr_edits", lambda r: r["frames"])
    hits = total("hits", lambda r: r["terms"])
    fp = [r["false_positives"] for r in rows]
    timing = [offset for r in rows for offset in r["offsets_s"]]
    counts = {k: sum(r[k] for r in rows) for k in ("chars", "terms", "sentences", "frames", "ocr_chars")}
    correct = counts["ocr_chars"] - ocr_edits if ocr_edits is not None else None
    return dict(**counts, clips=len(rows), incomplete=sum(bool(r["errors"]) for r in rows),
                edits=speech_edits, cer=ratio(speech_edits, counts["chars"]),
                hits=hits, term_recall=ratio(hits, counts["terms"]),
                false_positives=None if None in fp else sum(map(len, fp)),
                silent_clips=sum(not r["sentences"] for r in rows),
                hallucinated_chars=total("hallucinated_chars", lambda r: not r["sentences"]),
                matched_sentences=len(timing), timestamp_mae_s=ratio(sum(timing), len(timing)),
                ocr_edits=ocr_edits, ocr_accuracy=ratio(correct, counts["ocr_chars"]))


def validate_gold(gold: dict) -> set[str]:
    """Validate all clip IDs and references before reading or writing any clip files."""
    if not isinstance(gold, dict) or not isinstance(gold.get("clips"), list) or not gold["clips"]:
        raise ValueError("需要非空 clips 数组")
    vocabulary, seen = terms(gold.get("vocabulary", [])), set()
    for clip in gold["clips"]:
        key = clip.get("id") if isinstance(clip, dict) else None
        if not isinstance(key, str) or not re.fullmatch(r"[\w-]+", key) or key in seen:
            raise ValueError("片段 id 无效或重复")
        seen.add(key)
        ref = check_rows(clip.get("segments"))
        frames = check_rows(clip.get("frames"), frames=True)
        if any(not chars(s["text"]) for s in ref + frames):
            raise ValueError(f"{key} 标注需要包含可评分字符")
        expected = terms(clip.get("terms"))
        transcript = normalize(" ".join(s["text"] for s in ref))
        if any(not contains(transcript, t) for t in expected):
            raise ValueError(f"{key} 术语应出现在口播标注中")
        vocabulary.update(expected)
    return vocabulary


def evaluate(gold: dict, root: Path, asr_text: str = "final") -> dict:
    if asr_text not in ("final", "original"):
        raise ValueError("未知转写口径")
    vocabulary = validate_gold(gold)
    rows = [score(c, root / c["id"], vocabulary, asr_text) for c in gold["clips"]]
    scoring = {"version": 1, "asr_text": asr_text, "characters": "NFKC, casefold, omit whitespace and punctuation",
               "cer": "sum of speech edit distances / speech reference characters",
               "terms": "distinct terms per clip from full transcript, closed vocabulary",
               "silence": "output characters on clips with no reference speech",
               "timestamps": "mean absolute start/end error on ordered exact sentence matches",
               "ocr": "1 - summed frame edit distances / reference characters, [start, end)"}
    return {"scoring": scoring, "summary": summary(rows), "clips": rows}


def markdown(report: dict) -> str:
    lines = [f"# 识别结果（{report['scoring']['asr_text']}）", "", "— 表示缺少数据或不适用。时间偏差仅统计匹配句。", "",
             "| 片段 | CER | 编辑数/口播字数 | 术语召回 | 命中/应有 | 误报 | 幻觉字数/无口播段 | 时间偏差(s) | 匹配句/总句 | OCR 字准确率 | 编辑数/画面字数 | 标注帧 |",
             "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
    rows = [(c["id"], summary([c])) for c in report["clips"]]
    for label, metrics in [("合计", report["summary"]), *rows]:
        m = {k: "—" if v is None else v for k, v in metrics.items()}
        lines.append(f"| {label} | {m['cer']} | {m['edits']}/{m['chars']} | {m['term_recall']} | "
                     f"{m['hits']}/{m['terms']} | {m['false_positives']} | {m['hallucinated_chars']}/{m['silent_clips']} | "
                     f"{m['timestamp_mae_s']} | {m['matched_sentences']}/{m['sentences']} | "
                     f"{m['ocr_accuracy']} | {m['ocr_edits']}/{m['ocr_chars']} | {m['frames']} |")
    lines.append("")
    lines.extend(f"- {c['id']} {error}" for c in report["clips"] for error in c["errors"])
    if "benchmark" in report:
        bench = report["benchmark"]
        lines.extend(["## 本机识别性能", "",
                      f"- faster-whisper CPU int8，{bench['asr_threads']} 线程，"
                      f"共 {bench['audio_s']:.3f} 秒音频，每分钟耗时 {bench['asr_s_per_minute']:.3f} 秒。"])
        if bench["frames"]:
            lines.append(f"- RapidOCR，{bench['ocr_threads']} 线程，共 {bench['frames']} 帧，"
                         f"每帧耗时 {bench['ocr_ms_per_frame']:.3f} 毫秒。")
        peak = bench["process_peak_rss_mib"]
        lines.append(f"- 进程峰值 RSS {peak if peak is not None else '—'} MiB。"
                     "耗时不含模型初始化，逐段耗时、机器和模型信息见 recognition.json。")
    return "\n".join(lines) + "\n"


def write_report(report: dict, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    (out / "recognition.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (out / "recognition.md").write_text(markdown(report), encoding="utf-8")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gold", type=Path, required=True)
    parser.add_argument("--predictions", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--asr-text", choices=["final", "original"], default="final",
                        help="final 评最终转写，original 评术语纠错前的转写")
    args = parser.parse_args(argv)
    try:
        raw = args.gold.read_bytes()
        report = evaluate(json.loads(raw), args.predictions, args.asr_text)
        report["gold_sha256"] = sha256(raw).hexdigest()
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    write_report(report, args.out)
    return int(report["summary"]["incomplete"] > 0)


if __name__ == "__main__":
    raise SystemExit(main())
