"""How much a tutorial video helps 帧寻's model do the next step: a subset of VG-GUI-Bench (ECCV 2026).

    uv run python -m scripts vg_gui_bench --refs none,uniform10 --limit 50 --out runs/vg-gui

VG-GUI-Bench (Fan et al., "Bridging VideoQA and Video-Guided Agentic Tasks via Generalized Keyframe
Extraction", ECCV 2026; https://github.com/VG-GUI-TASKER/VG-GUI-TASKER, data
https://huggingface.co/datasets/Aoraku/VG-GUI-Bench, both MIT) pairs YouTube phone tutorials with the
steps of doing the task: at each step the model sees the task goal, the steps done so far and the
current screen — and, when a video is given, frames from the tutorial — and must name the next
action: CLICK(x, y), SCROLL(x1, y1, x2, y2), TYPE("..."), PRESS("BACK"|"HOME"|"ENTER"), ZOOM() or
FINISH(). Scoring is the benchmark's own: the action's type is worth 0.3 and its argument 0.7 (a click
counts when it lands in a marked box or within 0.14 of the true point).

--refs picks the conditions, run on the same steps: `none` (no video, the benchmark's `single` mode)
and `uniform5` / `uniform10` (frames sampled evenly from the video). The report gives each one's
Accuracy, type accuracy, episode completion and images per step, and PIR = (with − without) / without,
the share the video adds.

Data comes from Hugging Face on first use (HF_ENDPOINT=https://hf-mirror.com when it's slow): the
annotations, then only the screens and frames of the episodes picked. Whole episodes are picked
(the history needs their order), with a fixed seed, until --limit steps. The model is the one
backend/.env configures for 帧寻; --dry-run answers every step with a fixed CLICK instead.

Bear in mind: these are English phone tutorials; 帧寻 is built for Chinese desktop-software ones.

Parts of this file (the action parsing and scoring, the prompts) follow the upstream benchmark's
VG-GUI-Bench/core/eval.py and core/prompt.py (MIT), see THIRD_PARTY_NOTICES.md.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import math
import os
import random
import re
import time
from pathlib import Path

import httpx


REPO = "datasets/Aoraku/VG-GUI-Bench"
REVISION = "main"
REFS = {"none": None, "uniform5": "uniform_5", "uniform10": "uniform_10"}
# Episodes the upstream evaluation leaves out (core/eval_qwen.py: skip_ep_id): no screens for them.
SKIP = {"-rU3IvxM60o", "0X4zAts5Ztg", "17NVq7KGIu0", "1xbO6Qxor3s", "2MkK7p346O4", "7hIkuu6oRmM", "82BdLwolMOo",
        "ALRHSq_ccBc", "EYGhzCYR9tk", "FTMdSF-LVo8", "H39s9U-uxpk", "NXw8_0hzl90", "QsSrJdQYsLA", "R4-NitC_XEo",
        "RgKJy2rY_RQ", "Rh1UxulONjI", "T8Aw2S-xgPk", "UBpHRbv0R_A", "Y06w2Y4vcIU", "ZODKMvN7w18", "_O7smMRqmtg",
        "bsOjQvIIFEc", "exNKc-7sshQ", "gjUwSo3A7ss", "i3aWAsn1L8s", "ijc-5IwBprE", "kndMclUY41k", "oI1I78orUxQ",
        "o_KA2Dw2Drc", "qXFJrqoubzc", "tJxyaixwRFc", "uKKBMICOoMY", "uYcKkj141MI", "yQUVmKkhnpQ", "z9X8z2WZ1Gg"}
HISTORY = 4  # previous actions shown, as upstream (--num_history 4)
RETRIES, BACKOFF = 3, 5.0  # a failed call is tried again; seconds to wait, growing

# ---- scoring: as upstream core/eval.py ------------------------------------------------------------
W_TYPE, W_PARAM = 0.3, 0.7
CLICK_DIST = 0.14
SCROLL_DIST = 0.14
TEXT_SIMILAR = 0.8


def _levenshtein(a: str, b: str) -> int:
    row = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        prev, row[0] = row[0], i
        for j, cb in enumerate(b, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (ca != cb))
    return row[-1]


def similarity(a, b) -> float:
    a, b = str(a).strip().lower(), str(b).strip().lower()
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    return 1.0 - _levenshtein(a, b) / max(len(a), len(b))


def scroll_direction(start, end) -> str:
    dx, dy = end[0] - start[0], end[1] - start[1]
    if abs(dy) > abs(dx):
        return "scroll down" if dy < 0 else "scroll up"
    return "scroll left" if dx > 0 else "scroll right"


NUM = r"(-?[\d.]+)"


def parse_action(reply: str) -> tuple[str, dict]:
    """The first action written in a reply, as upstream reads it."""
    text = (reply or "").strip()
    if not text:
        return "NULL", {}
    if m := re.search(rf"CLICK\s*\(\s*{NUM}\s*,\s*{NUM}\s*\)", text, re.I):
        return "CLICK", {"point": [float(m[1]), float(m[2])]}
    if m := re.search(rf"SCROLL\s*\(\s*{NUM}\s*,\s*{NUM}\s*,\s*{NUM}\s*,\s*{NUM}\s*\)", text, re.I):
        return "SCROLL", {"start": [float(m[1]), float(m[2])], "end": [float(m[3]), float(m[4])]}
    if m := re.search(r"TYPE\s*\(\s*([\"'])(.*?)\1\s*\)", text, re.I | re.S):
        return "TYPE", {"text": m[2]}
    if m := re.search(r"PRESS\s*\(\s*([\"'])(.*?)\1\s*\)", text, re.I):
        return "PRESS", {"key": m[2].upper()}
    if "ZOOM" in text.upper():
        return "ZOOM", {}
    if "FINISH" in text.upper():
        return "FINISH", {}
    return "UNKNOWN", {}


def truth(action: dict) -> tuple[str, dict]:
    kind, label = action.get("action_type_id"), action.get("action_type_text", "").lower()
    if kind == 4:
        touch, lift = action.get("touch", [0.0, 0.0]), action.get("lift", [0.0, 0.0])
        if "scroll" in label or touch != lift:
            return "SCROLL", {"start": touch, "end": lift, "direction": label}
        return "CLICK", {"point": touch, "boxes": action.get("annot_position", [])}
    return {3: ("TYPE", {"text": action.get("type_text", "")}), 5: ("PRESS", {"key": "BACK"}),
            6: ("PRESS", {"key": "HOME"}), 7: ("PRESS", {"key": "ENTER"}), 12: ("ZOOM", {})}.get(kind, ("UNKNOWN", {}))


def score(reply: str, actions: list[dict]) -> dict:
    """The best score of the reply against any of the step's accepted actions."""
    kind, args = parse_action(reply)
    best = {"score": 0.0, "type_ok": False, "pred": kind, "gold": truth(actions[0])[0] if actions else "UNKNOWN"}
    for action in actions:
        gold, want = truth(action)
        if kind != gold:
            continue
        part = 0.0
        if kind == "CLICK":
            x, y = args["point"]
            boxes = want["boxes"]
            inside = any(bx <= x <= bx + bw and by <= y <= by + bh  # annot_position is [y, x, h, w] groups
                         for by, bx, bh, bw in (boxes[k:k + 4] for k in range(0, len(boxes) - 3, 4)))
            part = 1.0 if inside or math.dist(args["point"], want["point"]) <= CLICK_DIST else 0.0
        elif kind == "SCROLL":
            if scroll_direction(args["start"], args["end"]) == want["direction"]:
                part = 0.5
                if math.dist(args["start"], want["start"]) <= SCROLL_DIST and math.dist(args["end"], want["end"]) <= SCROLL_DIST:
                    part = 1.0
        elif kind == "TYPE":
            s = similarity(args["text"], want["text"])
            part = s if s >= TEXT_SIMILAR else 0.0
        elif kind == "PRESS":
            part = 1.0 if args["key"] == want["key"] else 0.0
        elif kind in ("ZOOM", "FINISH"):
            part = 1.0
        total = W_TYPE + part * W_PARAM
        if total >= best["score"]:
            best = {"score": total, "type_ok": True, "pred": kind, "gold": gold}
    return best


def history_line(action: dict) -> str | None:
    kind, label = action.get("action_type_id"), action.get("action_type_text", "").lower()
    if kind == 4:
        touch, lift = action.get("touch", [0.0, 0.0]), action.get("lift", [0.0, 0.0])
        if "scroll" in label or touch != lift:
            return f"SCROLL({touch[0]:.3f}, {touch[1]:.3f}, {lift[0]:.3f}, {lift[1]:.3f})"
        return f"CLICK({touch[0]:.3f}, {touch[1]:.3f})"
    if kind == 3:
        return 'TYPE("{}")'.format(action.get("type_text", "").replace('"', '\\"'))
    return {5: 'PRESS("BACK")', 6: 'PRESS("HOME")', 7: 'PRESS("ENTER")', 12: "ZOOM()", 10: "FINISH()", 11: "FINISH()"}.get(kind)


# ---- prompts: as upstream core/prompt.py (prompt_single, prompt_keyframe) -------------------------
ACTIONS = """### Output Format
You must output EXACTLY ONE action using the following function call syntax:
1. CLICK(x, y) - tap at the normalized coordinate (0.0-1.0), e.g. CLICK(0.53, 0.81)
2. SCROLL(x1, y1, x2, y2) - swipe, e.g. SCROLL(0.5, 0.8, 0.5, 0.2)
3. TYPE("text") - type text, e.g. TYPE("Search query")
4. PRESS("key") - keys BACK, HOME, ENTER, e.g. PRESS("BACK")
5. ZOOM() - a zoom or multi-touch gesture
6. FINISH() - the task is completed or impossible to continue
Output ONLY the function call string."""

SYSTEM_NONE = ("You are an expert GUI automation agent operating a phone. You will receive exactly ONE image, the "
               "current screen (Target Screen), and text context (Task Goal & Previous Actions). Understand the goal, "
               "find where the previous actions have brought you, and infer the immediate next action on this screen.\n\n" + ACTIONS)
SYSTEM_VIDEO = ("You are an expert GUI automation agent operating a phone. You will receive a sequence of images and text "
                "context (Task Goal & Previous Actions). The images before the last one are Reference Frames taken from a "
                "video tutorial of this very task: use them to learn the steps and what each screen looks like. The VERY "
                "LAST image is the Target Screen, the current state and the ONLY screen you can act on; take coordinates "
                "from it alone.\n\n" + ACTIONS)


def user_prompt(goal: str, history: list[str], video: bool) -> str:
    done = "\n".join(f"Step {i}: {h}" for i, h in enumerate(history)) if history else "None"
    ask = ("Based on the provided Reference Frames and the Previous Actions, what is the exact Next Action to perform "
           "on the VERY LAST IMAGE (Target Screen)?") if video else \
        "Based on the Task Goal, Previous Actions, and the current Target Screen, what is the exact Next Action?"
    return f"Task Goal: {goal}\n\nPrevious Actions:\n{done}\n\n{ask} Output ONLY the action format:"


def image_part(path: Path) -> dict:
    kind = "png" if path.suffix.lower() == ".png" else "jpeg"
    return {"type": "image_url", "image_url": {"url": f"data:image/{kind};base64,{base64.b64encode(path.read_bytes()).decode()}"}}


def messages(goal: str, history: list[str], refs: list[Path], screen: Path) -> list[dict]:
    video = bool(refs)
    content = [{"type": "text", "text": user_prompt(goal, history, video)}]
    content += [image_part(p) for p in refs] + [image_part(screen)]
    return [{"role": "system", "content": SYSTEM_VIDEO if video else SYSTEM_NONE}, {"role": "user", "content": content}]


# ---- data --------------------------------------------------------------------------------------------
def hub() -> str:
    return os.environ.get("HF_ENDPOINT", "https://huggingface.co").rstrip("/")


def fetch(client: httpx.Client, rel: str, dest: Path) -> Path:
    if not dest.is_file():
        response = client.get(f"{hub()}/{REPO}/resolve/{REVISION}/{rel}", follow_redirects=True)
        response.raise_for_status()
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(response.content)
    return dest


def listing(client: httpx.Client, rel: str) -> list[str]:
    response = client.get(f"{hub()}/api/{REPO}/tree/{REVISION}/{rel}")
    response.raise_for_status()
    return sorted(x["path"] for x in response.json() if x.get("type") == "file")


def pick(episodes: list[list[dict]], limit: int, seed: int) -> list[list[dict]]:
    """Whole episodes in a fixed shuffled order until `limit` steps; skipped ones left out."""
    usable = [e for e in episodes if e and e[0]["ep_id"] not in SKIP]
    random.Random(seed).shuffle(usable)
    out, steps = [], 0
    for episode in usable:
        if steps >= limit:
            break
        out.append(episode)
        steps += len(episode)
    return out


def prepare(client: httpx.Client, data: Path, episodes: list[list[dict]], refs: list[str]) -> dict[str, dict[str, list[Path]]]:
    """Download the screens and reference frames the picked episodes need; {ep: {refs_mode: [paths]}}."""
    frames = {}
    for episode in episodes:
        ep = episode[0]["ep_id"]
        for step in episode:
            try:
                fetch(client, f"images/origin/{step['img_filename']}.png", data / "images" / "origin" / f"{step['img_filename']}.png")
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code != 404:
                    raise  # a missing screen leaves the step out (steps_of); anything else stops the run
        frames[ep] = {}
        for mode in refs:
            if (sub := REFS[mode]) is None:
                frames[ep][mode] = []
                continue
            frames[ep][mode] = [fetch(client, rel, data / rel) for rel in listing(client, f"images/{sub}/{ep}")]
    return frames


# ---- run ---------------------------------------------------------------------------------------------
def steps_of(episodes: list[list[dict]], data: Path) -> list[dict]:
    """Each step with the actions done before it (teacher-forced, as upstream: the first action that can be
    written, else Wait()). A step whose screen isn't there is left out but still counts in the history."""
    out = []
    for episode in episodes:
        done: list[str] = []
        for i, step in enumerate(episode):
            screen = data / "images" / "origin" / f"{step['img_filename']}.png"
            if screen.is_file():
                out.append({"ep": step["ep_id"], "i": i, "goal": step["goal"], "history": done[-HISTORY:],
                            "screen": screen, "actions": step["action_list"]})
            done = done + [next(filter(None, map(history_line, step["action_list"])), "Wait()")]
    return out


async def ask_all(steps: list[dict], refs: dict, mode: str, complete, at_once: int) -> list[dict]:
    gate = asyncio.Semaphore(at_once)

    async def one(step):
        async with gate:
            images = refs[step["ep"]][mode]
            started = time.monotonic()
            reply, error = "", ""
            for attempt in range(RETRIES + 1):  # a dropped connection isn't the model's answer
                try:
                    reply, error = await complete(messages(step["goal"], step["history"], images, step["screen"])), ""
                    break
                except Exception as exc:  # noqa: BLE001 — after the retries, scored as no answer and counted
                    error = f"{type(exc).__name__}: {exc}"[:200]
                    await asyncio.sleep(BACKOFF * (attempt + 1))
            return {"mode": mode, "ep": step["ep"], "step": step["i"], "images": len(images) + 1, "reply": reply,
                    "error": error, "seconds": round(time.monotonic() - started, 1), **score(reply, step["actions"])}

    return await asyncio.gather(*(one(s) for s in steps))


def summarize(rows: list[dict]) -> dict:
    by_mode: dict[str, dict] = {}
    for mode in dict.fromkeys(r["mode"] for r in rows):
        mine = [r for r in rows if r["mode"] == mode]
        episodes: dict[str, list[dict]] = {}
        for r in mine:
            episodes.setdefault(r["ep"], []).append(r)
        by_mode[mode] = {
            "steps": len(mine), "episodes": len(episodes),
            "accuracy": round(sum(r["score"] for r in mine) / len(mine), 4),
            "type_accuracy": round(sum(r["type_ok"] for r in mine) / len(mine), 4),
            "completion": round(sum(sum(r["score"] > 0 for r in e) / len(e) for e in episodes.values()) / len(episodes), 4),
            "images_per_step": round(sum(r["images"] for r in mine) / len(mine), 2),
            "errors": sum(bool(r["error"]) for r in mine),
        }
    base = by_mode.get("none", {}).get("accuracy")
    for mode, m in by_mode.items():
        if mode != "none" and base:
            m["pir"] = round((m["accuracy"] - base) / base, 4)
    return by_mode


def model_complete(dry_run: bool):
    if dry_run:
        async def fixed(_messages):
            return "CLICK(0.5, 0.5)"
        return fixed
    from modules.llm import LLMConfig, Usage, create_client  # backend/.env's model, as 帧寻 uses it
    client = create_client(LLMConfig.from_env())

    async def complete(msgs):
        return "".join([d async for d in client.stream(msgs, Usage(), max_tokens=200)])
    return complete


def main(argv: list[str] | None = None, transport: httpx.BaseTransport | None = None, complete=None) -> dict:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--refs", default="none,uniform10", help="comma-separated: " + ", ".join(REFS))
    parser.add_argument("--limit", type=int, default=50, help="steps (whole episodes until at least this many)")
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--data-dir", type=Path, default=Path.home() / ".cache" / "zhenxun" / "vg-gui-bench")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    modes = [m.strip() for m in args.refs.split(",") if m.strip()]
    if unknown := [m for m in modes if m not in REFS]:
        parser.error(f"unknown --refs: {', '.join(unknown)}")
    with httpx.Client(timeout=120, transport=transport) as client:
        annotations = json.loads(fetch(client, "ours_data.json", args.data_dir / "ours_data.json").read_text())
        episodes = pick(next(iter(annotations.values())), args.limit, args.seed)
        refs = prepare(client, args.data_dir, episodes, modes)
    steps = steps_of(episodes, args.data_dir)
    complete = complete or model_complete(args.dry_run)
    rows = []
    for mode in modes:
        rows += asyncio.run(ask_all(steps, refs, mode, complete, args.concurrency))
    args.out.mkdir(parents=True, exist_ok=True)
    with (args.out / "steps.jsonl").open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    report = {"benchmark": "VG-GUI-Bench (ECCV 2026), subset", "seed": args.seed, "limit": args.limit,
              "dry_run": args.dry_run, "episodes": [e[0]["ep_id"] for e in episodes], "modes": summarize(rows)}
    (args.out / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    for mode, m in report["modes"].items():
        print(f"{mode:>10}  acc {m['accuracy']:.3f}  type {m['type_accuracy']:.3f}  completion {m['completion']:.3f}  "
              f"images {m['images_per_step']}  " + (f"PIR {m['pir']:+.3f}" if "pir" in m else "") + f"  ({m['steps']} steps, {m['errors']} errors)")
    return report


if __name__ == "__main__":
    main()
