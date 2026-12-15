"""Tutorial glossary (#168) on a batch of real videos, through a running backend.

    uv run python -m scripts context_terms_eval --urls urls.txt --out runs/ctx-2026-12-07 [--api http://127.0.0.1:8011]

Each line of the urls file is a link, optionally followed by ` #ID` and a comment
(`https://www.bilibili.com/video/BV1oZ42187Pe/ #BL01`); blank lines and lines starting with # are skipped.
Each video is imported (POST /api/link-jobs), waited for, and its transcript read; the lines the glossary
corrected (modules/tutorials/context_terms.py: original text + from→to fixes) and the corrected-to terms are counted.
With --golden, a hand-annotated glossary per video, it also reports term recall and precision.

Written to --out:
  <ID>/transcript.json, context.json   what the backend answered, and what the glossary changed
  <ID>/screentext.json                with --save-screentext, the same job's timed captions for #165
  summary.csv                          one row per video (opens in Excel)
  context-terms-<date>.md              a table to paste into docs/evals/context-terms.md

Start a backend that doesn't touch the one in use, e.g.
    API_PORT=8011 WEB_PORT=5191 GONGJING_DATA_DIR=/tmp/zx-eval ./dev.sh
Every import counts against that backend's model key. This measures the glossary, not a model: the
same videos and reference annotations are what make two runs comparable (docs/evals/context-terms.md).
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
import time
from pathlib import Path

import httpx

FIELDS = ["id", "url", "job", "title", "duration", "segments", "corrected", "corrections", "terms",
          "recall", "precision", "seconds", "error"]


def read_urls(path: Path) -> list[tuple[str, str]]:
    out = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        url, _, rest = line.partition(" #")  # a space before #: a URL may carry # itself
        tag = rest.split()[0] if rest.split() else ""
        out.append((tag.lstrip("#") or f"V{len(out) + 1:02d}", url.strip()))
    return out


def busy(snapshot: dict) -> bool:
    """Still sampling, transcribing or reading screen text."""
    parts = [snapshot.get("transcript") or {}, snapshot.get("screentext") or {}]
    return bool(snapshot.get("running")) or any(p.get("status") in ("running", "pending") for p in parts)


def corrected_lines(transcript: dict | None) -> list[dict]:
    """The transcript lines the glossary changed: corrected text, original text, and from→to fixes."""
    lines = []
    for segment in (transcript or {}).get("segments") or []:
        corrections = [c for c in segment.get("corrections") or [] if c.get("from") and c.get("to")]
        if corrections:
            lines.append({"start": segment.get("start", 0), "text": segment.get("text", ""),
                          "original": segment.get("original_text", ""), "corrections": corrections})
    return lines


def predicted_terms(transcript: dict | None) -> list[str]:
    """The corrected-to terms across the transcript, sorted: what the glossary actually fixed."""
    terms = {(c.get("to") or "").strip() for segment in (transcript or {}).get("segments") or []
             for c in segment.get("corrections") or []}
    return sorted(term for term in terms if term)


def term_stats(predicted: list[str], golden: list[str] | None) -> dict:
    """Term recall / precision against a hand-annotated glossary; None when there is no annotation."""
    gold = {term.strip() for term in (golden or []) if term.strip()}
    pred = {term.strip() for term in predicted if term.strip()}
    if not gold:
        return {"recall": None, "precision": None, "matched": 0, "missed": [], "extra": sorted(pred)}
    matched = pred & gold
    return {
        "recall": round(len(matched) / len(gold), 3),
        "precision": round(len(matched) / len(pred), 3) if pred else None,
        "matched": len(matched),
        "missed": sorted(gold - pred),
        "extra": sorted(pred - gold),
    }


def load_golden(path: Path | None) -> dict[str, list[str]]:
    """{ID: [term, ...]} or {ID: {"terms": [...]}} from a JSON file; empty when not given."""
    if path is None:
        return {}
    data = json.loads(path.read_text(encoding="utf-8")) or {}
    return {key: list(value.get("terms") if isinstance(value, dict) else value or [])
            for key, value in data.items()}


def save_response(client: httpx.Client, job: str, folder: Path, channel: str) -> dict:
    response = client.get(f"/api/link-jobs/{job}/{channel}").raise_for_status()
    data = response.json()
    if not isinstance(data, dict) or not isinstance(data.get("segments"), list):
        raise ValueError(f"{channel} 缺少 segments")
    (folder / f"{channel}.json").write_bytes(response.content)
    return data


def run_one(client: httpx.Client, sid: str, url: str, out: Path, golden: list[str] | None = None,
            poll: float = 5.0, wait: float = 1800.0, *, save_screentext: bool = False) -> dict:
    row = {"id": sid, "url": url}
    started = time.monotonic()
    folder = out / sid
    folder.mkdir(parents=True, exist_ok=True)
    try:
        # Never pair a new transcript with an earlier job's captions if a re-run fails.
        if (folder / "screentext.json").exists() or (save_screentext and (folder / "transcript.json").exists()):
            raise ValueError("该 ID 已有识别结果，请使用新的输出目录")
        created = client.post("/api/link-jobs", json={"url": url})
        created.raise_for_status()
        job = created.json()["job_id"]
        row["job"] = job
        video = created.json().get("video") or {}
        row["title"], duration = video.get("title", ""), float(video.get("duration") or 0)
        row["duration"] = duration
        while True:
            snapshot = client.get(f"/api/link-jobs/{job}").raise_for_status().json()
            if not busy(snapshot):
                break
            if time.monotonic() - started > wait:
                raise TimeoutError(f"导入超过 {int(wait)} 秒还没完成")
            time.sleep(poll)
        transcript = save_response(client, job, folder, "transcript")
        lines = corrected_lines(transcript)
        terms = predicted_terms(transcript)
        stats = term_stats(terms, golden)
        (folder / "context.json").write_text(json.dumps({"corrected_lines": lines, "terms": terms, **stats},
                                                        ensure_ascii=False, indent=1), encoding="utf-8")
        row.update({"segments": len(transcript.get("segments") or []), "corrected": len(lines),
                    "corrections": sum(len(line["corrections"]) for line in lines), "terms": "|".join(terms)})
        row.update({key: stats[key] for key in ("recall", "precision")})
        if save_screentext:
            save_response(client, job, folder, "screentext")
    except Exception as exc:  # noqa: BLE001 — written down, the next video goes on
        row["error"] = f"{type(exc).__name__}: {exc}"[:300]
    row["seconds"] = round(time.monotonic() - started)
    return row


def write_summary(rows: list[dict], out: Path) -> Path:
    path = out / "summary.csv"
    with path.open("w", newline="", encoding="utf-8-sig") as f:  # -sig: Excel reads it as UTF-8
        writer = csv.DictWriter(f, fieldnames=FIELDS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    return path


def _pct(value: float | None) -> str:
    return "—" if value is None else f"{value * 100:.0f}%"


def write_markdown(rows: list[dict], out: Path, date: str) -> Path:
    lines = ["| 视频 | 句数 | 校正句 | 替换数 | 术语 | 召回 | 精确 | 说明 |",
             "| --- | ---: | ---: | ---: | --- | ---: | ---: | --- |"]
    for row in rows:
        note = row.get("error") or row.get("title", "")
        lines.append(f"| {row['id']} | {row.get('segments', '')} | {row.get('corrected', '')} | "
                     f"{row.get('corrections', '')} | {row.get('terms', '')} | {_pct(row.get('recall'))} | "
                     f"{_pct(row.get('precision'))} | {note} |")
    path = out / f"context-terms-{date}.md"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--urls", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--api", default="http://127.0.0.1:8011")
    parser.add_argument("--golden", type=Path, help="JSON: {ID: [term, ...]} 人工术语表")
    parser.add_argument("--poll", type=float, default=5.0)
    parser.add_argument("--wait", type=float, default=1800.0)
    parser.add_argument("--date", default=time.strftime("%Y-%m-%d"))
    parser.add_argument("--save-screentext", action="store_true", help="保存同一任务的画面文字，供 #165 离线评分")
    args = parser.parse_args(argv)
    golden = load_golden(args.golden)
    args.out.mkdir(parents=True, exist_ok=True)
    rows = []
    with httpx.Client(base_url=args.api, timeout=120) as client:
        for sid, url in read_urls(args.urls):
            row = run_one(client, sid, url, args.out, golden.get(sid), args.poll, args.wait,
                          save_screentext=args.save_screentext)
            rows.append(row)
            tail = f", {row['error']}" if row.get("error") else ""
            print(f"{sid}: {row.get('corrected', 0)} corrected lines, "
                  f"{row.get('corrections', 0)} fixes{tail}", file=sys.stderr)
    summary = write_summary(rows, args.out)
    doc = write_markdown(rows, args.out, args.date)
    print(f"wrote {summary} and {doc}")
    return 1 if any(row.get("error") for row in rows) else 0


if __name__ == "__main__":
    raise SystemExit(main())
