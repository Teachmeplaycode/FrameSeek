"""Step cards on a batch of real tutorials, through a running backend, with a page to check them by eye.

    uv run python -m scripts step_eval --urls urls.txt --out runs/2026-11-30 [--api http://127.0.0.1:8011]

Each line of the urls file is a link, optionally followed by ` #ID` and a comment (`https://www.bilibili.com/video/BV1oZ42187Pe/ #EX01`);
blank lines and lines starting with # are skipped. Each video is imported (POST /api/link-jobs), waited
for, given its step cards (POST /steps) and, when the backend has it, the cards' self-check
(POST /steps/review, modules/steps_review.py). One failing video is written down and the next goes on.

Written to --out:
  <ID>/steps.json, review.json, job.json   what the backend answered
  <ID>/pictures/NN.jpg                     each card's picture: the one its mark was found on, else its own
  summary.csv                              one row per video (opens in Excel)
  review.html                              every card with its box drawn, and 对 / 不精确 / 错 / 应标未标
                                           to tick by hand; 导出 CSV saves the ticks (kept only in the page)

Start a backend that doesn't touch the one in use, e.g.
    API_PORT=8011 WEB_PORT=5191 GONGJING_DATA_DIR=/tmp/zx-eval ./dev.sh
Every import and every card build counts against that backend's model key.
"""
from __future__ import annotations

import argparse
import csv
import html
import json
import re
import sys
import time
from pathlib import Path

import httpx

QUOTED = re.compile(r"「[^」]+」|『[^』]+』|“[^”]+”")
FIELDS = ["id", "url", "job", "title", "duration", "steps", "kind", "reach", "in_order", "quoted", "marked",
          "missing", "order", "param", "review", "seconds", "error"]


def read_urls(path: Path) -> list[tuple[str, str]]:
    out = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        url, _, rest = line.partition(" #")  # a space before #: a URL may carry # itself
        tag = rest.split()[0] if rest.split() else ""  # 「#EX01  # 数据透视表」: the rest is a comment
        out.append((tag.lstrip("#") or f"V{len(out) + 1:02d}", url.strip()))
    return out


def busy(snapshot: dict) -> bool:
    """Still sampling, transcribing or reading screen text."""
    parts = [snapshot.get("transcript") or {}, snapshot.get("screentext") or {}]
    return bool(snapshot.get("running")) or any(p.get("status") in ("running", "pending") for p in parts)


def counts(record: dict, review: dict | None, duration: float) -> dict:
    cards = record.get("steps") or []
    times = [c["time"] for c in cards]
    issues = (review or {}).get("issues") or []
    return {
        "steps": len(cards), "kind": record.get("kind", ""),
        "reach": round(max(times) / duration, 2) if times and duration else "",
        "in_order": int(times == sorted(times)),
        "quoted": sum(bool(QUOTED.search(c.get("action", ""))) for c in cards),
        "marked": sum(bool(c.get("mark")) for c in cards),
        "missing": sum(x["kind"] == "missing" for x in issues),
        "order": sum(x["kind"] == "order" for x in issues),
        "param": sum(x["kind"] == "param" for x in issues),
        "review": (review or {}).get("status", "absent"),
    }


def picture_url(job: str, card: dict) -> str | None:
    """The picture the card's mark is normalized to: its keyframe when on 'frame', else its own shot."""
    if card.get("shot") and (card.get("mark") or {}).get("on") != "frame":
        return f"/api/link-jobs/{job}/steps/{card['n']}.jpg"
    if card.get("frame") is not None:
        return f"/api/link-jobs/{job}/frames/{card['frame']}.jpg"
    return None


def run_one(client: httpx.Client, sid: str, url: str, out: Path, sampling: str | None = None,
            poll: float = 5.0, wait: float = 1800.0) -> dict:
    row = {"id": sid, "url": url}
    started = time.monotonic()
    folder = out / sid
    folder.mkdir(parents=True, exist_ok=True)
    try:
        body = {"url": url, **({"sampling": {"preset": sampling}} if sampling else {})}
        created = client.post("/api/link-jobs", json=body)
        created.raise_for_status()
        job = created.json()["job_id"]
        row["job"] = job
        video = created.json().get("video") or {}
        row["title"], duration = video.get("title", ""), float(video.get("duration") or 0)
        row["duration"] = duration
        while True:
            snapshot = client.get(f"/api/link-jobs/{job}").json()
            if not busy(snapshot):
                break
            if time.monotonic() - started > wait:
                raise TimeoutError(f"导入超过 {int(wait)} 秒还没完成")
            time.sleep(poll)
        (folder / "job.json").write_text(json.dumps(snapshot, ensure_ascii=False, indent=1), encoding="utf-8")
        built = client.post(f"/api/link-jobs/{job}/steps")
        built.raise_for_status()
        record = built.json()
        (folder / "steps.json").write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")
        review = None
        checked = client.post(f"/api/link-jobs/{job}/steps/review")
        if checked.status_code == 200:
            review = checked.json()
        elif checked.status_code == 409:
            review = {"status": "skipped", "issues": [], "message": checked.json().get("detail", "")}
        if review is not None:
            (folder / "review.json").write_text(json.dumps(review, ensure_ascii=False, indent=1), encoding="utf-8")
        (folder / "pictures").mkdir(exist_ok=True)
        for card in record.get("steps") or []:
            if (path := picture_url(job, card)) and (got := client.get(path)).status_code == 200:
                (folder / "pictures" / f"{card['n']:02d}.jpg").write_bytes(got.content)
        row.update(counts(record, review, duration))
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


PAGE = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>步骤卡核对</title><style>
:root {{ color-scheme: light; --ink: #1a1a1a; --muted: #6b6b6b; --line: #e4e4e0; --mark: #c8f04a; }}
body {{ margin: 0 auto; max-width: 1100px; padding: 16px; font: 14px/1.5 -apple-system, "PingFang SC", sans-serif; color: var(--ink); background: #fafaf8; }}
h1 {{ font-size: 20px; }} h2 {{ margin-top: 32px; font-size: 16px; }} .muted {{ color: var(--muted); }}
.card {{ display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 12px; padding: 12px 0; border-top: 1px solid var(--line); }}
.pic {{ position: relative; align-self: start; }} .pic img {{ display: block; width: 100%; height: auto; border-radius: 6px; }}
.box {{ position: absolute; border: 3px solid var(--mark); box-shadow: 0 0 0 2px rgba(0,0,0,.6); border-radius: 3px; margin: -3px 0 0 -3px; box-sizing: content-box; }}
.verdict label {{ margin-right: 10px; white-space: nowrap; }} .issue {{ margin: 2px 0; }}
button {{ font: inherit; padding: 4px 12px; }}
@media (max-width: 700px) {{ .card {{ grid-template-columns: 1fr; }} }}
</style></head><body>
<h1>步骤卡核对</h1>
<p class="muted">每张卡：图上框的是步骤里「」中的控件。逐张选 对 / 不精确 / 错 / 应标未标，选择只留在这个页面里，点「导出 CSV」保存。</p>
<p><button type="button" id="export">导出 CSV</button> <span id="tally" class="muted"></span></p>
{body}
<script>
const radios = () => [...document.querySelectorAll('input[type=radio]:checked')]
const tally = () => {{ const c = {{}}; radios().forEach((r) => {{ c[r.value] = (c[r.value] || 0) + 1 }}); document.getElementById('tally').textContent = Object.entries(c).map(([k, v]) => `${{k}} ${{v}}`).join(' · ') }}
document.addEventListener('change', tally)
document.getElementById('export').addEventListener('click', () => {{
  const rows = [['id', 'step', 'label', 'verdict'], ...[...document.querySelectorAll('.card')].map((c) => [c.dataset.id, c.dataset.step, c.dataset.label, (c.querySelector('input:checked') || {{}}).value || ''])]
  const text = '\\ufeff' + rows.map((r) => r.map((v) => `"${{String(v).replace(/"/g, '""')}}"`).join(',')).join('\\n')
  const a = Object.assign(document.createElement('a'), {{ href: URL.createObjectURL(new Blob([text], {{ type: 'text/csv' }})), download: 'step-marks-verdicts.csv' }})
  a.click()
}})
</script></body></html>"""

VERDICTS = ["对", "不精确", "错", "应标未标"]


def _card(sid: str, card: dict, has_picture: bool) -> str:
    mark = card.get("mark")
    pct = lambda v: f"{v * 100:.2f}%"  # noqa: E731
    box = (f'<span class="box" style="left:{pct(mark["x"])};top:{pct(mark["y"])};width:{pct(mark["w"])};height:{pct(mark["h"])}"></span>'
           if mark and has_picture else "")
    picture = f'<div class="pic"><img src="{sid}/pictures/{card["n"]:02d}.jpg" alt="" loading="lazy">{box}</div>' if has_picture else '<div class="pic muted">（没有画面）</div>'
    name = f"{sid}-{card['n']}"
    choices = "".join(f'<label><input type="radio" name="{name}" value="{v}"> {v}</label>' for v in VERDICTS)
    label = html.escape(mark["label"]) if mark else ""
    clock = f"{int(card['time']) // 60:02d}:{int(card['time']) % 60:02d}"
    return (f'<div class="card" data-id="{html.escape(sid)}" data-step="{card["n"]}" data-label="{label}">{picture}<div>'
            f'<strong>{card["n"]:02d} · {clock}</strong> {html.escape(card.get("action", ""))}'
            f'<div class="muted">{html.escape(card.get("detail", ""))}</div>'
            f'<div class="muted">{"框出：" + label if mark else "没有框"}</div><div class="verdict">{choices}</div></div></div>')


def write_page(rows: list[dict], out: Path) -> Path:
    parts = []
    for row in rows:
        sid = row["id"]
        parts.append(f'<h2>{html.escape(sid)} · {html.escape(row.get("title") or row["url"])}</h2>')
        if row.get("error"):
            parts.append(f'<p class="muted">没有跑完：{html.escape(row["error"])}</p>')
            continue
        folder = out / sid
        record = json.loads((folder / "steps.json").read_text(encoding="utf-8"))
        review = folder / "review.json"
        if review.is_file():
            data = json.loads(review.read_text(encoding="utf-8"))
            parts.append(f'<p class="muted">自检：{html.escape(data.get("message", ""))}</p>')
            parts += [f'<p class="issue">{html.escape(x["kind"])} · 第 {x["step"]} 步 · {html.escape(x["note"])}</p>' for x in data.get("issues", [])]
        for card in record.get("steps") or []:
            parts.append(_card(sid, card, (folder / "pictures" / f"{card['n']:02d}.jpg").is_file()))
    path = out / "review.html"
    path.write_text(PAGE.format(body="\n".join(parts)), encoding="utf-8")
    return path


def main(argv: list[str] | None = None, transport: httpx.BaseTransport | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--urls", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--api", default="http://127.0.0.1:8011")
    parser.add_argument("--sampling", choices=["auto", "quick", "standard", "fine"])
    parser.add_argument("--poll", type=float, default=5.0)
    args = parser.parse_args(argv)
    args.out.mkdir(parents=True, exist_ok=True)
    rows = []
    with httpx.Client(base_url=args.api, timeout=600, transport=transport) as client:
        for sid, url in read_urls(args.urls):
            row = run_one(client, sid, url, args.out, args.sampling, poll=args.poll)
            rows.append(row)
            print(sid, row.get("error") or f"{row.get('steps')} 步 · 带「」{row.get('quoted')} · 框 {row.get('marked')} · {row['seconds']} 秒", flush=True)
    write_summary(rows, args.out)
    print("→", write_page(rows, args.out))
    return int(any(r.get("error") for r in rows))


if __name__ == "__main__":
    sys.exit(main())
