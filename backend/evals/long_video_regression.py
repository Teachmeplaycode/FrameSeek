"""Offline cross-scenario regression for long-video answers (#320). See docs/evals/long-video-regression.md.

    cd backend && python -m evals.long_video_regression --output /path/outside/the/repo

Everything is synthetic: no media, model, account or network. Three answers are compared on one frozen
input. They are not equally real, and the report says so:

  historical_answer   only what the public issues recorded; anything else is null with a reason
  post_306_baseline   the production code in this checkout (long_overview, evidence.check,
                      SwarmShardProgress) run against a virtual clock
  candidate           by default a prototype of #310/#312/#314/#315/#316 that never reads the reference
                      labels. It is not a product feature. `--candidate worktree` scores this checkout's
                      production code instead, against a report saved from the base commit.
                      `--candidate automatic` runs the import overview's actual updater and SQLite
                      history, with simulated material arrivals and no paid model (#308, #314).

Arrival times, request counts and costs come from a scheduling model. They describe the fixtures' declared
latencies, never the speed of a real provider or computer.
"""
from __future__ import annotations

import argparse
import asyncio
import codecs
from collections import Counter
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
import hashlib
import heapq
import json
import math
import os
from pathlib import Path
import platform
import re
import socket
from statistics import median
import subprocess
import sys
import tempfile
import tracemalloc
from unittest import mock
import wave

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:  # direct file execution puts evals/ on the path instead
    sys.path.insert(0, str(BACKEND))

from modules.agent import claim_verifier, evidence, long_overview  # noqa: E402
from modules.agent.run import IMPORT_OVERVIEW_PROMPT  # noqa: E402
from modules.agent.swarm_run import SwarmShardProgress, plan_shards  # noqa: E402
from modules.chapters import Chapter, save as save_chapters, split  # noqa: E402
from modules.config import settings as settings_module  # noqa: E402
from modules.frames import FrameJob  # noqa: E402
from modules.screentext import ScreenText  # noqa: E402
from modules.screentext.merge import Caption  # noqa: E402
from modules.transcript import Transcript, asr, cloud  # noqa: E402
from modules.video_source import ResolvedVideo  # noqa: E402

DATASET = Path(__file__).with_suffix(".json")
# Changing a question, reference window or rule must be deliberate: update this digest in the same commit.
FROZEN_SHA256 = "6cc7c15f6f1b3a9de33476cd42e4dd2d35435e8e7afe22b2b7bc208b68524a8f"
# The code the baseline column ran when the dataset was frozen. Reported, never enforced.
BASELINE_MODULES = ("modules/agent/long_overview.py", "modules/agent/evidence.py",
                    "modules/agent/swarm_run.py", "modules/transcript/cloud.py")
BASELINE_SHA256 = "f2c2299f97b7bf9863d129bd9fab21e084c8a28d844706742f620a9dca088580"

VARIANTS = ("historical_answer", "post_306_baseline", "candidate")
TIMINGS = ("first_preview_ms", "first_searchable_ms", "full_index_ms", "verified_final_ms")
RATIOS = ("audio_coverage", "visual_coverage", "chapter_grounded_ratio", "citation_time_accuracy",
          "claim_support_rate", "false_pass_rate", "false_reject_rate", "title_match_rate", "verbatim_hit_rate")
RESOURCES = ("peak_memory_mb", "request_count", "estimated_cost")
FRAME_SLOTS = 128
KINDS = {"speech": "原声", "screentext": "画面文字", "frame": "画面"}


def digest(value) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def file_digest(paths) -> str:
    h = hashlib.sha256()
    for name in paths:
        h.update((BACKEND / name).read_bytes().replace(b"\r\n", b"\n"))
    return h.hexdigest()


# ---------------------------------------------------------------- dataset

def load_dataset(path: Path = DATASET) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    seen = set()
    for case in data["cases"]:
        if case["id"] in seen:
            raise ValueError(f"用例编号重复：{case['id']}")
        seen.add(case["id"])
        if case["split"] not in ("dev", "holdout"):
            raise ValueError(f"{case['id']} 的 split 必须是 dev 或 holdout")
        for claim in case["claims"]:
            gold = claim["gold"]
            if gold is not None and gold["label"] not in ("supported", "wrong_time", "contradicted", "insufficient"):
                raise ValueError(f"{case['id']}/{claim['id']} 的参照标签无效")
    return data


def speech_rows(case: dict) -> list[tuple[float, float, str]]:
    material, duration = case["material"], case["duration_s"]
    rows = [tuple(r) for r in material["speech"]]
    if step := material["filler_every_s"]:
        taken = [(a - 15, b + 15) for a, b, _ in rows]
        rows += [(t, t + 4, f"过场旁白第{n}处") for n, t in enumerate(range(1, int(duration) - 5, step), 1)
                 if not any(a <= t <= b for a, b in taken)]
    return sorted(rows)


def chunk_spans(case: dict) -> list[tuple[float, float]]:
    n = len(case["timeline"]["chunk_latency_ms"])
    return [(case["duration_s"] * i / n, case["duration_s"] * (i + 1) / n) for i in range(n)]


# ---------------------------------------------------------------- scheduling model

@dataclass
class Index:
    """How the transcript arrived: chunk → commit time, plus what it took."""
    prepared: int
    commits: dict[int, float] = field(default_factory=dict)
    silent: set[int] = field(default_factory=set)
    requested: list[int] = field(default_factory=list)  # one entry per request, so repeats show
    settled_ms: float = 0.0  # nothing further will arrive

    @property
    def complete(self) -> bool:
        return len(self.commits) == self.prepared


class Outcomes:
    """The n-th request for a chunk always meets the n-th declared outcome, whatever the policy."""

    def __init__(self, case: dict, timeout_ms: float, used: dict[int, int] | None = None):
        self.case, self.timeout_ms, self.used = case, timeout_ms, Counter(used or {})

    def take(self, i: int) -> tuple[str, float]:
        timeline = self.case["timeline"]
        declared = timeline["chunk_attempts"].get(str(i), ["ok"])
        result = declared[min(self.used[i], len(declared) - 1)]
        self.used[i] += 1
        return result, self.timeout_ms if result == "timeout" else timeline["chunk_latency_ms"][i]


def index_all_or_nothing(case: dict, params: dict, outcomes: Outcomes, restart_at: float | None) -> Index:
    """The current cloud path: batches of two, and any failed chunk or restart discards the whole track.
    `probe_chunk_recovery` checks the discard against modules/transcript/cloud.py itself."""
    n = len(chunk_spans(case))
    index, now, passes = Index(n), 0.0, 0
    while passes < params["baseline_max_passes"]:
        failed, silent = False, set()
        for first in range(0, n, params["asr_concurrency"]):
            batch = range(first, min(n, first + params["asr_concurrency"]))
            taken = {i: outcomes.take(i) for i in batch}
            index.requested += batch
            finish = now + max(cost for _, cost in taken.values())
            if restart_at is not None and finish > restart_at:
                now, restart_at, failed = restart_at + params["restart_ms"], None, None
                break
            now = finish
            silent |= {i for i, (result, _) in taken.items() if result == "silent"}
            if any(result == "timeout" for result, _ in taken.values()):
                failed = True
                break
        if failed is None:  # the restart started this pass over; it was not the pass's own failure
            continue
        passes += 1
        if not failed:
            index.commits, index.silent = dict.fromkeys(range(n), now), silent
            break
    index.settled_ms = now
    return index


def index_ledger(case: dict, params: dict, outcomes: Outcomes, restart_at: float | None,
                 cached: set[int] = frozenset()) -> Index:
    """The #310/#312 prototype: each success is committed alone, only gaps are asked for again."""
    n = len(chunk_spans(case))
    index = Index(n, commits=dict.fromkeys(cached, params["cache_read_ms"]))
    queue = [(0.0, i) for i in range(n) if i not in cached]  # (not before, chunk)
    tries, running, now = Counter(), [], 0.0
    while queue or running:
        ready = [q for q in queue if q[0] <= now]
        if ready and len(running) < params["asr_concurrency"]:
            item = min(ready)
            queue.remove(item)
            result, cost = outcomes.take(item[1])
            index.requested.append(item[1])
            tries[item[1]] += 1
            heapq.heappush(running, (now + cost, item[1], result))
            continue
        upcoming = [running[0][0]] if running else []
        if len(running) < params["asr_concurrency"]:
            upcoming += [at for at, _ in queue]
        step = min(upcoming)
        if restart_at is not None and step > restart_at:
            now = restart_at + params["restart_ms"]  # in-flight work is lost, committed work is not
            queue = [(now, i) for _, i in queue] + [(now, i) for _, i, _ in running]
            tries.subtract(i for _, i, _ in running)
            running, restart_at = [], None
            continue
        now = max(now, step)
        if running and running[0][0] <= now:
            _, i, result = heapq.heappop(running)
            if result == "timeout":
                if tries[i] < params["candidate_max_attempts"]:
                    queue.append((now + params["retry_backoff_ms"] * 2 ** (tries[i] - 1), i))
            else:
                index.commits[i] = now
                if result == "silent":
                    index.silent.add(i)
    index.settled_ms = now
    return index


# ---------------------------------------------------------------- a job whose material arrives on a virtual clock

class World:
    def __init__(self, case: dict, index: Index, root: Path, *, warm: bool, params: dict):
        self.case, self.index, self.params = case, index, params
        timeline = case["timeline"]
        cached = params["cache_read_ms"]
        self.screen_at = cached if warm else timeline["screentext_ready_ms"]
        self.visual_at = cached if warm else timeline["visual_ready_ms"]
        self.settled = max(index.settled_ms, self.screen_at, self.visual_at)
        self.rows = [(next((i for i, (a, b) in enumerate(chunk_spans(case)) if a <= row[0] < b), 0), row)
                     for row in speech_rows(case)]
        job = FrameJob(case["id"], ResolvedVideo("local", case["id"], f"local://{case['id']}", case["scenario"],
                                                 case["duration_s"], []), None, root, count=FRAME_SLOTS)
        job.transcript, job.screentext = Transcript("running"), ScreenText("running")
        self.job = job
        self.apply(0)

    def apply(self, now: float) -> None:
        case, job, index = self.case, self.job, self.index
        here = {i for i, at in index.commits.items() if at <= now}
        raw = [{"start": a, "end": b, "text": text} for i, (a, b, text) in self.rows if i in here]
        job.transcript.segments = asr.clean(raw)
        if now >= index.settled_ms:
            job.transcript.status = "done" if index.commits else "failed"
        if now >= self.screen_at:
            rows = case["material"]["screentext"]
            job.screentext = ScreenText("done" if rows else "empty", segments=[Caption(a, b, t, "bottom") for a, b, t in rows])
        if now >= self.visual_at and job.slots[0].status == "pending":
            for slot in job.slots:
                missing = any(a <= slot.time <= b for a, b in case["material"]["visual_gaps"])
                slot.status, slot.reason = ("missing", "timeout") if missing else ("ok", "")
                if not missing:
                    job.frame_path(slot.index).write_bytes(b"synthetic placeholder, not an image")
        if now >= self.settled and case["chapters"] and not (job.root / "chapters.json").exists():
            save_chapters(job.root, "done", [Chapter(c["start"], c["end"], c["title"], c["summary"]) for c in case["chapters"]])

    def searchable_at(self) -> float | None:
        """The first timed text or described picture that a question could be matched against."""
        speaking = {i for i, _ in self.rows}
        times = [at for i, at in self.index.commits.items() if i in speaking]
        if self.case["material"]["screentext"]:
            times.append(self.screen_at)
        if self.case["material"]["visual"]:
            times.append(self.visual_at)
        return min(times, default=None)

    def audio_seconds(self, now: float) -> float:
        spans = chunk_spans(self.case)
        return sum(spans[i][1] - spans[i][0] for i, at in self.index.commits.items() if at <= now)

    def visual_seconds(self) -> float:
        coverage = self.job.coverage()
        if not coverage["ok"]:
            return 0.0
        return self.case["duration_s"] - sum(b - a for a, b in coverage["missing_ranges"])


class _Clock:
    """Stands in for `asyncio` inside long_overview: waiting moves the world, not the wall clock."""

    def __init__(self, world: World, now: float):
        self.world, self.now = world, now
        world.apply(now)

    def __getattr__(self, name):
        return getattr(asyncio, name)

    async def sleep(self, seconds: float) -> None:
        self.now += seconds * 1000
        self.world.apply(self.now)


def run_overview(world: World, start_ms: float, *, wait: bool = True) -> tuple[list[dict], float]:
    """Drive the production overview and its citation check; returns the events and when they were out."""
    clock = _Clock(world, start_ms)
    job = world.job
    if not long_overview.applies(job.video.duration, IMPORT_OVERVIEW_PROMPT, None):
        raise ValueError(f"{world.case['id']} 不会进入长视频概览路径")

    async def collect():
        stream = evidence.with_evidence(long_overview.overview(job, job.video.duration), job, IMPORT_OVERVIEW_PROMPT)
        return [event async for event in stream]

    with mock.patch.object(long_overview, "asyncio", clock), \
            mock.patch.object(long_overview, "WAIT_SECONDS", long_overview.WAIT_SECONDS if wait else 0):
        events = asyncio.run(collect())
    return events, clock.now


def usable(events: list[dict]) -> bool:
    """A preview counts once it carries a citation the viewer can open."""
    return any(item["ok"] for e in events if e["type"] == "evidence.checked" for item in e["items"])


# ---------------------------------------------------------------- claims

def cited(job, marker: str) -> dict:
    return evidence.check(job, evidence.parse(marker), [], set())[0]


def gate_nearby(world: World, claim: dict) -> dict:
    """Legacy pre-#315 check: a citation holds when any material exists near it."""
    item = cited(world.job, claim["marker"])
    return {"decision": "publish" if item["ok"] else "withhold", "start": item["start"], "end": item["end"],
            "kind": item["kind"], "reason": item["reason"], "checks": 0}


def gate_production(world: World, claim: dict) -> dict:
    """Score a fixture claim through the checkout's actual claim_verifier publication gate (#315)."""
    item = cited(world.job, claim["marker"])
    visual_materials = []
    if world.job.coverage()["ok"]:
        for i, v in enumerate(world.case["material"].get("visual", ())):
            kind = "raw_frame" if v.get("kind") == "frame" else "heatmap" if v.get("kind") == "heatmap" else None
            if kind:
                visual_materials.append(
                    claim_verifier.Material(kind, v["start"], v["end"], v.get("text", ""), f"fixture/{kind}/{i}")
                )
    marker = claim.get("marker", "")
    text = claim.get("text", "")
    line = text if (marker and marker in text) else f"{text} {marker}".strip()
    report = claim_verifier.verify_answer_claims(world.job, line, path="followup", materials=visual_materials)
    if report["claims"]:
        c_res = report["claims"][0]
        ok = bool(item["ok"]) and c_res["verdict"] in claim_verifier.PASS
        reason = "" if ok else (item["reason"] if not item["ok"] else c_res.get("reason", "unverified"))
    else:
        ok = bool(item["ok"])
        reason = item["reason"]
    return {"decision": "publish" if ok else "withhold", "start": item["start"], "end": item["end"],
            "kind": item["kind"], "reason": reason, "checks": 0}


NUMBER = re.compile(r"\d+(?:\.\d+)?")


def grams(text: str) -> set[str]:
    kept = "".join(c for c in text if c.isalnum()).lower()
    return {kept[i:i + 2] for i in range(len(kept) - 1)}


def backed(text: str, material: str) -> float:
    """Share of the claim's wording found in the material; any number it states must be there too."""
    if not set(NUMBER.findall(text)) <= set(NUMBER.findall(material)):
        return 0.0
    wanted = grams(text)
    return len(wanted & grams(material)) / len(wanted) if wanted else 0.0


def gate_material(world: World, claim: dict) -> dict:
    """Prototype of #315: compare the claim with the cited material itself, then with the rest of the track.

    Wording overlap is deliberately crude. It lets through reversed order and refuses paraphrases; the
    fixtures include both so the report shows the price instead of a perfect score."""
    job, material = world.job, world.case["material"]
    if claim.get("type") == "absence":
        seen = [v["text"] for v in material["visual"]] if job.coverage()["ok"] else []
        seen += [s.text for s in (*job.transcript.segments, *job.screentext.segments)]
        found = any(claim["target"] in text for text in seen)
        whole = world.visual_seconds() >= job.video.duration * .98
        reason = "材料中出现了目标" if found else "" if whole else "画面没有覆盖全片，不能断言不存在"
        return {"decision": "withhold" if reason else "publish", "start": None, "end": None, "kind": "inference",
                "reason": reason, "checks": 1}

    item = cited(job, claim["marker"])
    kind, start, end = item["kind"], item["start"], item["end"]
    sources = {
        "speech": [(s.start, s.end, s.text) for s in job.transcript.segments],
        "screentext": [(s.start, s.end, s.text) for s in job.screentext.segments],
        # Descriptions stand in for a vision model's reading. A heatmap carries no detail to cite.
        "frame": [(v["start"], v["end"], v["text"]) for v in material["visual"] if v["kind"] == "frame"]
                 if job.coverage()["ok"] else [],
    }[kind]
    near = " ".join(t for a, b, t in sources if a <= end + evidence.SLACK and b >= start - evidence.SLACK)
    verdict = {"start": start, "end": end, "kind": kind, "reason": "", "checks": 1}
    if item["ok"] and backed(claim["text"], near) >= .5:
        return {**verdict, "decision": "publish"}
    best = max(sources, key=lambda r: backed(claim["text"], r[2]), default=None)
    if best and backed(claim["text"], best[2]) >= .6:
        # A moved citation is a new claim: it has to pass the citation check again at its new time.
        marker = f"[{KINDS[kind]} {evidence_clock(best[0])}]"
        again = cited(job, marker)
        if again["ok"]:
            return {**verdict, "decision": "publish", "start": again["start"], "end": again["end"], "checks": 2,
                    "revised_marker": marker, "reason": "引用时间已修订并重新核验"}
    return {**verdict, "decision": "withhold", "reason": item["reason"] or "引用处的材料不支持这句话"}


def evidence_clock(seconds: float) -> str:
    return f"{int(seconds) // 60:02d}:{int(seconds) % 60:02d}"


def score_claims(case: dict, verdicts: dict[str, dict], tolerance: float) -> tuple[dict, list[dict], list[dict]]:
    """Counts per metric as [numerator, denominator]. Claims without a reference only raise `unscored`."""
    counts = {k: [0, 0] for k in ("citation_time_accuracy", "claim_support_rate", "false_pass_rate", "false_reject_rate")}
    details, failures = [], []
    for claim in case["claims"]:
        verdict = verdicts.get(claim["id"])
        if verdict is None:
            continue
        row = {"id": claim["id"], "text": claim["text"], "marker": claim["marker"], **verdict}
        details.append(row)
        gold = claim["gold"]
        if gold is None:
            row["outcome"] = "unscored"
            continue
        published, window = verdict["decision"] == "publish", gold["window"]
        on_time = None
        if window and verdict["start"] is not None:
            on_time = verdict["start"] <= window[1] + tolerance and verdict["end"] >= window[0] - tolerance
        correct = gold["label"] in ("supported", "wrong_time") and on_time is not False
        bad_draft = gold["label"] != "supported"
        if published:
            counts["claim_support_rate"][0] += correct
            counts["claim_support_rate"][1] += 1
            if on_time is not None:
                counts["citation_time_accuracy"][0] += on_time
                counts["citation_time_accuracy"][1] += 1
        if bad_draft:
            counts["false_pass_rate"][0] += published and not correct
            counts["false_pass_rate"][1] += 1
        else:
            counts["false_reject_rate"][0] += not published
            counts["false_reject_rate"][1] += 1
        row["outcome"] = ("correct_publish" if correct else "false_pass") if published else \
            "correct_reject" if bad_draft else "false_reject"
        if row["outcome"].startswith("false"):
            failures.append({"kind": row["outcome"], "item": claim["id"],
                             "detail": f"{claim['marker']} {claim['text']}；参照 {gold['label']}"
                                       + (f"；{verdict['reason']}" if verdict["reason"] else "")})
    return counts, details, failures


# ---------------------------------------------------------------- chapters

EXCERPT = re.compile(
    rf"目录「(.+?)」(待补证据，本章原文)? \[(原声|画面文字) ({evidence.STAMP})(?:-{evidence.STAMP})?\] 「(.*?)」"
)


def excerpts_shown(events: list[dict]) -> dict[str, dict]:
    """Chapter title → the line the production overview really printed for it."""
    answer = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    shown = {}
    for title, withheld, _, at, quote in EXCERPT.findall(answer):
        entry = {"start": evidence.seconds(at), "text": quote}
        if withheld:
            entry["withheld"] = True
        shown[title] = entry
    return shown


def excerpts_by_rare_words(world: World) -> dict[str, dict]:
    """Prototype of #316: weigh title wording by how rare it is in the whole track, so 故事 cannot outvote 马陵道.
    A chapter with no convincing line stays marked as waiting for evidence."""
    rows = [(s.start, s.end, s.text) for s in (*world.job.transcript.segments, *world.job.screentext.segments)]
    spread = Counter(g for _, _, text in rows for g in grams(text))
    shown = {}
    for chapter in world.case["chapters"]:
        wanted = grams(chapter["title"])
        score = lambda text: sum(1 / spread[g] for g in wanted & grams(text))  # noqa: E731
        local = sorted(r for r in rows if chapter["start"] <= r[0] < chapter["end"])
        if not local:
            continue
        best = max(local, key=lambda r: score(r[2]))
        enough = score(best[2]) >= 1.5
        shown[chapter["title"]] = {"start": best[0], "text": best[2]} if enough else {"withheld": True}
    return shown


def score_chapters(case: dict, job, shown: dict[str, dict], tolerance: float) -> tuple[dict, list[dict], int]:
    counts = {k: [0, 0] for k in ("chapter_grounded_ratio", "title_match_rate", "verbatim_hit_rate")}
    failures, unscored = [], 0
    source = {re.sub(r"\s", "", s.text) for s in (*job.transcript.segments, *job.screentext.segments)}
    joined = "".join(re.sub(r"\s", "", s.text) for s in job.transcript.segments)
    for chapter in case["chapters"]:
        line = shown.get(chapter["title"])
        cited_here = bool(line) and not line.get("withheld") and chapter["start"] <= line["start"] < chapter["end"]
        counts["chapter_grounded_ratio"][0] += cited_here
        counts["chapter_grounded_ratio"][1] += 1
        if not cited_here:
            failures.append({"kind": "chapter_ungrounded", "item": chapter["title"],
                             "detail": "没有可信的代表句，显示待补证据" if line else "当时没有可用于这一章的材料"})
            continue
        # Word for word and about the same thing are different questions: #316's mismatches are all verbatim.
        quote = re.sub(r"\s", "", line["text"])
        counts["verbatim_hit_rate"][0] += quote in source or quote in joined
        counts["verbatim_hit_rate"][1] += 1
        if chapter["gold_spans"] is None:
            unscored += 1
            continue
        matches = any(a - tolerance <= line["start"] <= b + tolerance for a, b in chapter["gold_spans"])
        counts["title_match_rate"][0] += matches
        counts["title_match_rate"][1] += 1
        if not matches:
            failures.append({"kind": "title_mismatch", "item": chapter["title"],
                             "detail": f"摘到 {evidence_clock(line['start'])}「{line['text']}」"})
    return counts, failures, unscored


# ---------------------------------------------------------------- variants

def empty_result(reason: str) -> dict:
    return {"timings": dict.fromkeys(TIMINGS), "quality": dict.fromkeys(RATIOS),
            "resources": {**dict.fromkeys(RESOURCES), "prepared_chunks": None, "succeeded_chunks": None},
            "denominators": {k: {"numerator": 0, "denominator": 0, "unscored": 0} for k in RATIOS},
            "skipped_reasons": {k: reason for k in (*TIMINGS, *RATIOS, *RESOURCES, "succeeded_chunks")},
            "failures": [], "claims": []}


def fill(result: dict, *, timings=None, resources=None, counts=None, unscored=None, reasons=None) -> None:
    """Put values in and drop the skip reason for exactly those that now have one."""
    for group, values in (("timings", timings), ("resources", resources)):
        for key, value in (values or {}).items():
            result[group][key] = round(value, 4) if isinstance(value, float) else value
    for key, (top, bottom) in (counts or {}).items():
        result["denominators"][key].update(numerator=round(top, 2), denominator=round(bottom, 2))
        result["quality"][key] = round(top / bottom, 4) if bottom else None
    for key, n in (unscored or {}).items():
        result["denominators"][key]["unscored"] = n
    for key, reason in (reasons or {}).items():
        result["skipped_reasons"][key] = reason
    present = {**result["timings"], **result["resources"], **result["quality"]}
    result["skipped_reasons"] = {k: v for k, v in result["skipped_reasons"].items() if present.get(k) is None}


def replay_counts(case: dict, *, legacy: bool = False) -> dict | None:
    """Feed the #307 completion order to the production counter, or to the prefix rule it replaced."""
    replay = case.get("replay")
    if not replay:
        return None
    order = replay["completed_call_ids"]
    if legacy:
        done, counts = 0, []
        for call_id in order:
            done += call_id.startswith("swarm_w")
            counts.append(done)
        return {"counts": counts, "expected": replay["expected_counts"], "ok": counts == replay["expected_counts"]}
    tracker, counts = SwarmShardProgress(replay["active_call_ids"]), []
    for call_id in order:
        tracker.observe({"type": "tool_call.completed", "call_id": call_id})
        counts.append(tracker.completed)
    repeats = [tracker.observe({"type": "tool_call.completed", "call_id": i}) for i in replay["duplicate_call_ids"]]
    return {"counts": counts, "expected": replay["expected_counts"], "after_duplicates": tracker.completed,
            "ok": counts == replay["expected_counts"] and not any(repeats) and tracker.completed == tracker.total}


def progress_failure(replay: dict | None) -> list[dict]:
    if not replay or replay["ok"]:
        return []
    return [{"kind": "progress_count", "item": "shards", "detail": f"分片计数 {replay['counts']}，应为 {replay['expected']}"}]


def run_historical(case: dict, data: dict, cache: str) -> dict:
    record = case.get("historical")
    result = empty_result("公开记录没有保存这一项" if record else "没有这个场景的历史回答")
    replay = replay_counts(case, legacy=True)
    result["status"] = "recorded" if record or replay else "not_recorded"
    result["source"] = record["source"] if record else "#307 旧的前缀计数规则重放" if replay else ""
    if cache == "warm":
        result["status"], result["skipped_reasons"] = "not_recorded", dict.fromkeys(result["skipped_reasons"], "历史记录没有热缓存运行")
        return result
    if replay:
        result["replay"], result["failures"] = replay, progress_failure(replay)
    if not record:
        return result
    # These sentences were in the old answer, so nothing had stopped them from being published.
    verdicts = {c["id"]: {"decision": "publish", "reason": "", "checks": 0,
                          **{k: evidence.parse(c["marker"])[0][k] for k in ("start", "end", "kind")}}
                for c in case["claims"] if c.get("in_historical_answer")}
    counts, result["claims"], failures = score_claims(case, verdicts, data["rules"]["citation_tolerance_s"])
    result["failures"] += failures
    fill(result, counts=counts, timings={"first_preview_ms": record.get("first_preview_ms")},
         resources={"prepared_chunks": record.get("prepared_chunks")})
    result["cache_note"] = "公开记录没有注明缓存状态，只在冷缓存一侧列出"
    result["recorded_stages_ms"] = record.get("recorded_stages_ms", {})
    return result


def finish_result(case, data, world, *, verdicts, shown, preview_ms, final_ms, verified_ms, checks, memory, unique_rows) -> dict:
    """Shared scoring. `final_ms` is when the version being scored had been put together."""
    params, rules, job, index = data["params"], data["rules"], world.job, world.index
    result = empty_result("没有适用的项目")
    result["status"] = "ran"
    counts, result["claims"], failures = score_claims(case, verdicts, rules["citation_tolerance_s"])
    chapter_counts, chapter_failures, chapter_unscored = score_chapters(case, job, shown, rules["citation_tolerance_s"])
    counts |= chapter_counts
    duration = case["duration_s"]
    counts["audio_coverage"] = [world.audio_seconds(final_ms), duration]
    counts["visual_coverage"] = [world.visual_seconds(), duration]
    minutes = duration / index.prepared / 60 * len(index.requested)
    no_reference = sum(c["gold"] is None for c in case["claims"])
    claim_metrics = ("citation_time_accuracy", "claim_support_rate", "false_pass_rate", "false_reject_rate")
    full = world.settled if index.complete else None
    fill(result,
         timings={"first_preview_ms": preview_ms, "first_searchable_ms": world.searchable_at(),
                  "full_index_ms": full, "verified_final_ms": verified_ms},
         resources={"peak_memory_mb": memory, "request_count": len(index.requested) + checks,
                    "asr_requests": len(index.requested), "verify_requests": checks,
                    "estimated_cost": minutes * params["asr_cost_per_audio_minute"] + checks * params["verify_cost_per_request"],
                    "prepared_chunks": index.prepared, "succeeded_chunks": len(index.commits),
                    "repeated_chunk_requests": len(index.requested) - len(set(index.requested))},
         counts=counts, unscored={**dict.fromkeys(claim_metrics, no_reference), "title_match_rate": chapter_unscored},
         reasons={"first_preview_ms": "没有任何可回看的引用", "full_index_ms": "有分块永久失败，全片索引没有完成",
                  "verified_final_ms": "现有流程没有独立核验阶段"})
    if preview_ms is None:
        failures.append({"kind": "no_usable_preview", "item": "preview", "detail": "预览里没有一条可回看的引用"})
    if not index.complete:
        gaps = [evidence_clock(a) + "–" + evidence_clock(b) for i, (a, b) in enumerate(chunk_spans(case)) if i not in index.commits]
        failures.append({"kind": "index_incomplete", "item": "chunks", "detail": "未完成区间 " + "、".join(gaps)})
    if full is not None and final_ms < full:
        failures.append({"kind": "answer_before_index", "item": "answer",
                         "detail": f"唯一的回答在 {final_ms / 1000:.1f} 秒给出，全片索引 {full / 1000:.1f} 秒才完成，之后没有更新"})
    texts = [(s.start, s.text) for s in job.transcript.segments]
    if texts != sorted(texts) or (full is not None and final_ms >= full and len(texts) != unique_rows):
        failures.append({"kind": "transcript_order", "item": "segments", "detail": "合并后的转写乱序、重复或缺句"})
    replay = replay_counts(case)
    if replay:
        result["replay"] = replay
    result["failures"] = failures + chapter_failures + progress_failure(replay)
    return result


@contextmanager
def heap_peak(out: list[float]):
    tracemalloc.start()
    try:
        yield
        out.append(round(tracemalloc.get_traced_memory()[1] / 2**20, 2))
    finally:
        tracemalloc.stop()


def unique_count(case: dict) -> int:
    return len(asr.clean([{"start": a, "end": b, "text": t} for a, b, t in speech_rows(case)]))


def run_production(case: dict, data: dict, cache: str) -> tuple[dict, list[dict]]:
    """The checkout's own behaviour: wait up to 30 s, answer once, accept citations near any material."""
    params, peak = data["params"], []
    outcomes = Outcomes(case, params["chunk_timeout_ms"])
    index = index_all_or_nothing(case, params, outcomes, case.get("restart_at_ms"))
    if cache == "warm":
        if index.complete:  # a finished transcript is reused; a failed one left nothing behind
            index = Index(index.prepared, dict.fromkeys(index.commits, params["cache_read_ms"]), index.silent,
                          settled_ms=params["cache_read_ms"])
        else:
            index = index_all_or_nothing(case, params, outcomes, None)
    with tempfile.TemporaryDirectory(prefix="long-video-eval-") as root, heap_peak(peak):
        world = World(case, index, Path(root), warm=cache == "warm", params=params)
        events, now = run_overview(world, 0)
        verdicts = {c["id"]: gate_production(world, c) for c in case["claims"]}
        shown = excerpts_shown(events)
        args = dict(verdicts=verdicts, shown=shown, preview_ms=now if usable(events) else None, final_ms=now,
                    verified_ms=None, checks=0, unique_rows=unique_count(case))
        result = finish_result(case, data, world, memory=None, **args)
    fill(result, resources={"peak_memory_mb": peak[0]})
    result["versions"] = [{"version": 1, "status": "answer", "at_ms": now}]
    return result, events


def run_prototype(case: dict, data: dict, cache: str) -> dict:
    """Preview from whatever is ready, then one more version once the index settles and claims are checked."""
    params, peak = data["params"], []
    outcomes = Outcomes(case, params["chunk_timeout_ms"])
    index = index_ledger(case, params, outcomes, case.get("restart_at_ms"))
    if cache == "warm":
        index = index_ledger(case, params, outcomes, None, cached=set(index.commits))
    with tempfile.TemporaryDirectory(prefix="long-video-eval-") as root, heap_peak(peak):
        world = World(case, index, Path(root), warm=cache == "warm", params=params)
        preview_ms, versions, seen = None, [], set()
        arrivals = sorted({*index.commits.values(), world.screen_at, world.visual_at, world.settled})
        for now in arrivals:  # the first arrival with something to point at becomes the preview
            events, _ = run_overview(world, now, wait=False)
            if usable(events):
                preview_ms = now
                versions.append({"version": 1, "status": "preview", "at_ms": now})
                seen.add(material_version(world))
                break
        world.apply(world.settled)
        # Repeated notifications about unchanged material must not start another round of checks.
        rounds = 0
        for _ in range(1 + case.get("duplicate_notifications", 0)):
            if (version := ("settled", material_version(world))) not in seen:
                seen.add(version)
                rounds += 1
        verdicts = {c["id"]: gate_material(world, c) for c in case["claims"]}
        checks = 0 if cache == "warm" and not index.requested else sum(v["checks"] for v in verdicts.values()) * rounds
        waves = math.ceil(checks / params["verify_concurrency"])
        verified_ms = world.settled + waves * params["verify_request_ms"]
        versions.append({"version": len(versions) + 1, "at_ms": verified_ms, "verification_rounds": rounds,
                         "status": "verified" if index.complete else "verified_with_gaps"})
        result = finish_result(case, data, world, verdicts=verdicts, shown=excerpts_by_rare_words(world),
                               preview_ms=preview_ms, final_ms=world.settled, verified_ms=verified_ms, checks=checks,
                               memory=None, unique_rows=unique_count(case))
    fill(result, resources={"peak_memory_mb": peak[0]})
    result["versions"] = versions
    return result


def material_version(world: World) -> str:
    job = world.job
    return digest([[(s.start, s.text) for s in job.transcript.segments], job.screentext.status, job.coverage()["ok"]])


async def _automatic_versions(world, store):
    """Replay material notifications on virtual time, including the updater's real cooldowns."""
    from types import SimpleNamespace
    from modules.agent import overview_updates as updates

    job = world.job
    service = updates.OverviewService(lambda: store, None, None, lambda current: current is job)
    spans = chunk_spans(world.case)
    arrivals = sorted({*world.index.commits.values(), world.screen_at, world.visual_at, world.settled})
    now = 0.0
    preview_ms = None
    versions = []

    def arrive():
        world.apply(now)
        indices = {i for i, at in world.index.commits.items() if at <= now}
        transcribed = [list(spans[i]) for i in sorted(indices - world.index.silent)]
        silent = [list(spans[i]) for i in sorted(indices & world.index.silent)]
        failed = [list(span) for i, span in enumerate(spans) if i not in indices and now >= world.index.settled_ms]
        job.transcript.coverage = {"revision": len(indices), "transcribed": transcribed, "indexed": transcribed,
                                   "silence": silent, "failed": failed}
        if failed:
            job.transcript.status = "failed"

    def remember(events):
        nonlocal preview_ms
        meta = events[-1]["overview"]
        if versions and meta["version"] == versions[-1]["version"]:
            return
        if preview_ms is None and usable(events):
            preview_ms = now
        versions.append({"version": meta["version"], "at_ms": now, "status": meta["phase"],
                         "index_version": meta["index_version"],
                         "claims": meta["claims"], "supported": meta["supported"], "frames": meta["frames"],
                         "missing": meta["speech_missing"], "failed": meta["speech_failed"]})

    with mock.patch.object(updates, "time", SimpleNamespace(time=lambda: now / 1000)):
        arrive()
        store.create(job, "constructed")
        store.add_message(job.id, "user", IMPORT_OVERVIEW_PROMPT)
        events = [e async for e in service.first(job)]
        text = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
        mid = store.add_message(job.id, "assistant", text, data={"events": events})
        remember(events)
        due = None
        while arrivals or due is not None:
            # The event loop coalesces every notification that arrives during the debounce window.
            now = min(arrivals[:1] + ([] if due is None else [due])) + updates.DEBOUNCE * 1000
            while arrivals and arrivals[0] <= now:
                arrivals.pop(0)
            arrive()
            delay = await service.refresh(job)
            due = now + delay * 1000 if delay else None
            message, = store.overviews(job.id)
            assert message["id"] == mid
            events = message["events"]
            remember(events)
        for _ in range(world.case.get("duplicate_notifications", 0)):
            await service.refresh(job)
        assert len(store.messages(job.id)) == 2
        assert store.overviews(job.id)[0]["events"] == events
        if len(versions) > 1:
            assert store.overview_version(mid, 1)["content"] == text
    return events, versions, preview_ms


def run_automatic(case: dict, data: dict, cache: str) -> tuple[dict, list[dict]]:
    """The real overview and verification code, with the fixture's simulated chunk ledger."""
    from modules.store.sessions import SessionStore

    params, peak = data["params"], []
    outcomes = Outcomes(case, params["chunk_timeout_ms"])
    index = index_ledger(case, params, outcomes, case.get("restart_at_ms"))
    if cache == "warm":
        first = index
        index = index_ledger(case, params, outcomes, None, cached=set(first.commits))
        index.silent.update(first.silent)
        index.settled_ms = max(index.settled_ms, params["cache_read_ms"])
    with tempfile.TemporaryDirectory(prefix="automatic-eval-") as root, heap_peak(peak):
        world = World(case, index, Path(root) / "fixture", warm=cache == "warm", params=params)
        with closing(SessionStore(Path(root) / "sessions.sqlite3")) as store:
            events, versions, preview_ms = asyncio.run(_automatic_versions(world, store))
        final = versions[-1]
        verdicts = {c["id"]: gate_production(world, c) for c in case["claims"]}
        verified = final["at_ms"] if final["status"] == "verified" else None
        result = finish_result(case, data, world, verdicts=verdicts, shown=excerpts_shown(events),
                               preview_ms=preview_ms, final_ms=final["at_ms"], verified_ms=verified, checks=0,
                               memory=None, unique_rows=unique_count(case))
        if verified is None:
            result["skipped_reasons"]["verified_final_ms"] = "材料仍有缺口，未标为核验完成"
        result["versions"] = versions
        result["last_check_ms"] = final["at_ms"]
        result["speech_settled_ms"] = index.settled_ms
    fill(result, resources={"peak_memory_mb": peak[0]})
    return result, events


# ---------------------------------------------------------------- same question, same budget

def control_group(case: dict, data: dict) -> dict:
    """Swarm against one agent reading in order, with equal requests spent on the same input.

    Only the schedule differs: windows come from the production shard planner on one side and an even
    spread on the other. This compares time and reach, not the answers a model would write."""
    params, duration = data["params"], case["duration_s"]
    looks = params["control_request_budget"] - 1  # the last request writes the answer
    with tempfile.TemporaryDirectory(prefix="long-video-eval-") as root:
        job = FrameJob(case["id"], ResolvedVideo("local", case["id"], "local://control", "", duration, []), None, Path(root), count=2)
        shards = plan_shards(job, duration)
    spans = [(s.core_start, s.core_end) for s in shards]
    share = [looks // len(spans) + (i < looks % len(spans)) for i in range(len(spans))]
    centres = {"swarm": [a + (k + .5) * (b - a) / n for (a, b), n in zip(spans, share) for k in range(n)],
               "sequential": [(k + .5) * duration / looks for k in range(looks)]}
    rounds = {"swarm": max(share), "sequential": looks}
    targets = [c["gold"]["window"] for c in case["claims"] if c["gold"] and c["gold"]["window"]]
    half = params["control_look_window_s"] / 2
    groups = {}
    for name, points in centres.items():
        hit = sum(any(a <= p + half and b >= p - half for p in points) for a, b in targets)
        groups[name] = {"request_count": len(points) + 1, "elapsed_ms": rounds[name] * params["control_look_ms"] + params["control_answer_ms"],
                        "target_windows_reached": hit, "target_windows": len(targets)}
    return {"case": case["id"], "scenario": case["scenario"], "split": case["split"], "question": case["question"],
            "input_sha256": digest([case["question"], case["material"], params["control_request_budget"]]),
            "request_budget": params["control_request_budget"], "shards": len(shards), "groups": groups}


# ---------------------------------------------------------------- desktop and web read the same answer

# Both clients post the same AgentRequest to the same backend (front/src/api/client.js). What differs is
# where the API lives, which defaults are spelled out, and how a gateway may frame and split the stream.
CLIENTS = {
    "desktop": {"api_base": "", "newline": "\n", "split": 4096, "keepalive": False, "explicit_defaults": False},
    "web": {"api_base": "/ZhenXun", "newline": "\r\n", "split": 37, "keepalive": True, "explicit_defaults": True},
}
REQUEST_DEFAULTS = {"scope": {"type": "all"}, "web": True, "papers": True, "history": True, "images": []}


def client_request(case: dict, client: str, *, automatic: bool = False) -> dict:
    body = {"video_id": case["id"], "question": case["question"], "swarm": True, "web": False, "papers": False}
    if automatic:
        body.update(question=IMPORT_OVERVIEW_PROMPT, auto_overview=True)
    return {**REQUEST_DEFAULTS, **body} if CLIENTS[client]["explicit_defaults"] else body


def client_stream(events: list[dict], client: str) -> list[bytes]:
    profile = CLIENTS[client]
    end, parts = profile["newline"], []
    for event in events:
        text = json.dumps(event, ensure_ascii=False).replace('"/api/', f'"{profile["api_base"]}/api/')
        parts.append(f"data: {text}{end}{end}" + (f": keepalive{end}{end}" if profile["keepalive"] else ""))
    raw = "".join(parts).encode()
    return [raw[i:i + profile["split"]] for i in range(0, len(raw), profile["split"])]


def client_reading(request: dict, stream: list[bytes], client: str) -> dict:
    """What a viewer ends up seeing, reduced to the parts that must not depend on the client."""
    decoder, buffer, events = codecs.getincrementaldecoder("utf-8")(), "", []
    for part in stream:
        buffer += decoder.decode(part)
        while found := re.search(r"\r?\n\r?\n", buffer):
            lines, buffer = buffer[:found.start()].splitlines(), buffer[found.end():]
            body = "\n".join(line[5:].lstrip() for line in lines if line.startswith("data:"))
            if body:
                events.append(json.loads(body))
    base = CLIENTS[client]["api_base"]
    of = lambda kind: [e for e in events if e["type"] == kind]  # noqa: E731
    return {
        "request": {**REQUEST_DEFAULTS, **request},
        "answer": "".join(e["delta"] for e in of("assistant.message.delta")),
        "previews": [[e["title"], e["delta"]] for e in of("assistant.observation.delta")],
        "frames": [[f["src"].removeprefix(base), f["time"]] for e in of("assistant.observation.completed") for f in e.get("frames", [])],
        "citations": [[i["marker"], i["ok"], i["reason"]] for e in of("evidence.checked") for i in e["items"]],
        "finished": [e["summary"] for e in of("run.completed")],
        "overview": [{k: v for k, v in e["overview"].items() if k not in {"id", "job_id", "published_at"}}
                     for e in of("run.completed") if e.get("overview")],
    }


def client_parity(case: dict, events: list[dict]) -> dict:
    automatic = any(e.get("overview") for e in events if e["type"] == "run.completed")
    seen = {c: digest(client_reading(client_request(case, c, automatic=automatic), client_stream(events, c), c))
            for c in CLIENTS}
    return {"case": case["id"], "interpretation_sha256": seen, "identical": len(set(seen.values())) == 1}


# ---------------------------------------------------------------- probes into production code

def probe_chunk_recovery() -> dict:
    """Two runs of the real cloud chunker, third chunk always failing, on a generated quarter-second of tone."""
    calls: list[int] = []

    async def recognize(chunk):
        number = round(chunk.offset / .05)
        calls.append(number)
        for _ in range(3 if number % 2 == 0 else 1):  # the second chunk of each pair answers first
            await asyncio.sleep(0)
        if number == 2:
            raise cloud.CloudASRError("注入的超时")
        return [{"start": chunk.offset, "end": chunk.offset + .05, "text": f"第{number}块"}]

    with tempfile.TemporaryDirectory(prefix="long-video-eval-") as root:
        path = Path(root) / "generated.wav"
        with wave.open(str(path), "wb") as out:
            out.setparams((1, 2, cloud.RATE, 0, "NONE", "not compressed"))
            out.writeframes(b"\x01\x00" * (cloud.RATE // 5))
        spans = [(i * .05, (i + 1) * .05) for i in range(4)]
        kept = []
        for _ in range(2):
            try:
                kept += asyncio.run(cloud.recognize_wav(path, recognize, segments=spans))
            except cloud.CloudASRError:
                pass
        healthy = asyncio.run(cloud.recognize_wav(path, recognize, segments=spans[:2]))
    failed_runs = calls[:-2]
    return {"requests_over_two_failed_runs": len(failed_runs), "succeeded_then_discarded": sum(i != 2 for i in failed_runs),
            "segments_kept": len(kept), "reuses_successful_chunks": len(kept) > 0 or len(failed_runs) < 8,
            "out_of_order_results_sorted": [s["start"] for s in healthy] == sorted(s["start"] for s in healthy)}


def probe_split(cases: list[dict]) -> dict:
    """The chapter splitter must tile every fixture's timeline."""
    bad = []
    for case in cases:
        spans = split.segment(case["duration_s"], (), speech_rows(case), case["material"]["screentext"])
        tiled = spans and spans[0][0] == 0 and abs(spans[-1][1] - case["duration_s"]) < .01 \
            and all(abs(a[1] - b[0]) < .01 for a, b in zip(spans, spans[1:]))
        if not tiled or len(spans) > split.MAX_CHAPTERS:
            bad.append(case["id"])
    return {"cases": len(cases), "broken": bad, "ok": not bad}


# ---------------------------------------------------------------- environment

ENVIRONMENTS = (("macOS", "arm64"), ("macOS", "x86_64"), ("Windows", "x86_64"), ("openEuler", "ARM64 CPU"))


def current_environment() -> dict:
    system, machine = platform.system(), platform.machine().lower()
    arch = {"aarch64": "arm64", "amd64": "x86_64"}.get(machine, machine)
    name = {"Darwin": "macOS"}.get(system, system)
    if system == "Linux":
        try:
            name = platform.freedesktop_os_release().get("NAME", "Linux")
        except OSError:
            pass
        if name.lower() == "openeuler":
            name, arch = "openEuler", "ARM64 CPU" if arch == "arm64" else arch
    return {"os": name, "arch": arch, "os_release": platform.release(), "python": platform.python_version(),
            "implementation": platform.python_implementation()}


def environment_matrix(current: dict, status: str = "ran") -> list[dict]:
    """Only this process's own platform can be reported as run."""
    here = (current["os"], current["arch"])
    targets = [*ENVIRONMENTS, *([here] if here not in ENVIRONMENTS else [])]
    return [{"os": os_name, "arch": arch, "client_profile": client,
             "offline_regression": status if (os_name, arch) == here else "not_run",
             "real_client": "not_run",
             "reason": "离线流程与载荷解释已在本机运行，没有启动真实客户端" if (os_name, arch) == here else "本次没有在该环境运行"}
            for os_name, arch in targets for client in CLIENTS]


def git_version() -> dict:
    def git(*args):
        try:
            run = subprocess.run(["git", *args], cwd=BACKEND, capture_output=True, encoding="utf-8", timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            return None
        return run.stdout.strip() if run.returncode == 0 else None
    changes = git("status", "--porcelain")
    return {"commit": git("rev-parse", "HEAD"), "dirty": None if changes is None else bool(changes)}


@contextmanager
def sealed():
    """No saved settings, keys or outside connections. Counts what tried to leave."""
    attempts: list[str] = []
    connect = socket.socket.connect

    def guarded(self, address):
        # Windows event loops pair their sockets over loopback.
        if isinstance(address, tuple) and address[0] not in ("127.0.0.1", "::1"):
            attempts.append("connect")
            raise OSError("离线回归不允许外部连接")
        return connect(self, address)

    def lookup(*_args, **_kwargs):
        attempts.append("lookup")
        raise OSError("离线回归不允许解析外部地址")

    keep = {k: v for k, v in os.environ.items() if k.upper() in
            {"PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "USERPROFILE", "LANG", "LC_ALL", "PYTHONPATH", "PYTHONUTF8"}}
    with tempfile.TemporaryDirectory(prefix="long-video-eval-") as empty, \
            mock.patch.dict(os.environ, {**keep, "SWARM_SHARDS": "4", "ACTIVE_STREAM_COT": "on"}, clear=True), \
            mock.patch.multiple(settings_module, ENV_FILE=Path(empty) / "a", LOCAL_FILE=Path(empty) / "b", ACCOUNTS_FILE=Path(empty) / "c"), \
            mock.patch.object(socket.socket, "connect", guarded), mock.patch.object(socket, "getaddrinfo", lookup):
        yield attempts


# ---------------------------------------------------------------- roll-up

def aggregate(results: list[dict]) -> dict:
    """Pool counts over cases that have the metric; a null never becomes a zero."""
    quality, denominators = {}, {}
    for key in RATIOS:
        have = [r["denominators"][key] for r in results if r["quality"][key] is not None]
        top, bottom = sum(d["numerator"] for d in have), sum(d["denominator"] for d in have)
        quality[key] = round(top / bottom, 4) if bottom else None
        denominators[key] = {"numerator": round(top, 2), "denominator": round(bottom, 2), "cases": len(have),
                             "unscored": sum(r["denominators"][key]["unscored"] for r in results)}
    timings = {}
    for key in TIMINGS:
        values = [r["timings"][key] for r in results if r["timings"][key] is not None]
        timings[key] = {"median": median(values) if values else None, "max": max(values, default=None), "cases": len(values), "of": len(results)}
    resources = {}
    for key in ("request_count", "estimated_cost", "prepared_chunks", "succeeded_chunks"):
        values = [r["resources"][key] for r in results if r["resources"][key] is not None]
        resources[key] = {"total": round(sum(values), 4) if values else None, "cases": len(values)}
    values = [r["resources"]["peak_memory_mb"] for r in results if r["resources"]["peak_memory_mb"] is not None]
    resources["peak_memory_mb"] = {"max": max(values, default=None), "cases": len(values)}
    return {"cases": len(results), "timings": timings, "resources": resources, "quality": quality, "denominators": denominators}


def summarize_audit(audit: dict) -> dict:
    """A spot check describes the items that were looked at. It never becomes a rate for the whole video."""
    sampled = audit["sampled"]
    return {**audit, "status": "sampled_only" if sampled else "unscored",
            "sample_mismatch_rate": round(audit["mismatched"] / sampled, 4) if sampled else None,
            "unchecked": audit["population"] - sampled if sampled else None,
            "full_video_rate": None, "extrapolated": False}


def failure_key(entry: dict) -> str:
    return "/".join((entry["variant"], entry["cache_mode"], entry["case"], entry["kind"], entry["item"]))


def compare(rows: list[dict]) -> list[dict]:
    """Same case, same cache: what the candidate gains and what it costs."""
    out = []
    for row in rows:
        base, new = row["variants"]["post_306_baseline"], row["variants"]["candidate"]
        delta = {}
        for group, keys in (("timings", TIMINGS), ("resources", ("request_count", "estimated_cost")), ("quality", RATIOS)):
            for key in keys:
                a, b = base[group][key], new[group][key]
                delta[key] = round(b - a, 4) if a is not None and b is not None else None
        out.append({"case": row["case"], "cache_mode": row["cache_mode"], "candidate_minus_baseline": delta})
    return out


def run_suite(data: dict, *, cache_modes=("cold", "warm"), split_name="all", candidate="prototype",
              baseline_report: dict | None = None) -> dict:
    if candidate == "automatic" and not baseline_report:
        raise ValueError("自动更新对照需要固定的基线报告")
    cases = [c for c in data["cases"] if split_name in ("all", c["split"])]
    inputs = digest([data["rules"], data["params"], data["cases"]])
    saved = {}
    if baseline_report is not None:
        if baseline_report.get("inputs_sha256") != inputs:
            raise ValueError("基线报告使用的题目、规则或参数与本次不同，不能并排比较")
        saved = {(r["case"], r["cache_mode"]): r["variants"]["post_306_baseline"] for r in baseline_report["cases"]}
        missing = [c["id"] for c in cases for mode in cache_modes if (c["id"], mode) not in saved]
        if missing:
            raise ValueError(f"基线报告缺少用例：{'、'.join(sorted(set(missing)))}")

    rows, parity = [], []
    with sealed() as attempts:
        run_production(cases[0], data, "cold")  # first-use imports would otherwise land in one case's heap peak
        for case in cases:
            for mode in cache_modes:
                if candidate == "automatic":
                    live, events = run_automatic(case, data, mode)
                else:
                    live, events = run_production(case, data, mode)
                variants = {"historical_answer": run_historical(case, data, mode),
                            "post_306_baseline": saved.get((case["id"], mode), live),
                            "candidate": run_prototype(case, data, mode) if candidate == "prototype" else live}
                rows.append({"case": case["id"], "scenario": case["scenario"], "split": case["split"], "cache_mode": mode,
                             "faults": case["faults"], "issues": case["issues"], "question": case["question"],
                             "negative_target": case.get("negative_target"), "variants": variants})
                parity.append({**client_parity(case, events), "cache_mode": mode})
        controls = [control_group(c, data) for c in cases]
        probes = {"chunk_recovery": probe_chunk_recovery(), "chapter_split": probe_split(cases)}

    failures = [{"variant": v, "cache_mode": r["cache_mode"], "case": r["case"], "scenario": r["scenario"], "split": r["split"], **f}
                for r in rows for v in VARIANTS for f in r["variants"][v]["failures"]]
    found = {failure_key(f) for f in failures if f["variant"] != "historical_answer"}
    known = {k for k in data["known_failures"] if any(k.startswith(f"{v}/{m}/{c['id']}/") for v in VARIANTS for m in cache_modes for c in cases)}
    if candidate in {"worktree", "automatic"}:  # judged against the saved baseline column
        known = {k for k in found | known if k.startswith("post_306_baseline/")}
        known |= {k.replace("post_306_baseline/", "candidate/", 1) for k in known}
    new = sorted(found - known)
    problems = [f"客户端解释不一致：{p['case']}" for p in parity if not p["identical"]]
    problems += [f"蜂群计数回放失败：{r['case']}" for r in rows if not r["variants"]["candidate"].get("replay", {"ok": True})["ok"]]
    problems += ["章节切分没有铺满时间轴"] if not probes["chapter_split"]["ok"] else []
    problems += ["分块乱序返回后没有按时间排列"] if not probes["chunk_recovery"]["out_of_order_results_sorted"] else []
    problems += [f"出现 {len(attempts)} 次外部连接尝试"] if attempts else []

    summary = {mode: {part: {v: aggregate([r["variants"][v] for r in rows if r["cache_mode"] == mode and part in ("all", r["split"])])
                             for v in VARIANTS} for part in ("dev", "holdout", "all") if part == "all" or any(c["split"] == part for c in cases)}
               for mode in cache_modes}
    shared = [r for r in rows if r["variants"]["historical_answer"]["claims"]]
    environment = current_environment()
    code = file_digest(BASELINE_MODULES)
    return {
        "schema_version": 1, "issue": 320,
        "git_version": git_version(), "environment": environment,
        "dataset": {"version": data["dataset_version"], "sha256": digest(data), "frozen": digest(data) == FROZEN_SHA256,
                    "reference_basis": "synthetic_construction", "human_annotations": 0,
                    "holdout_note": "留出样本与开发样本由同一批构造，只用于分开报数，不是盲测"},
        "inputs_sha256": inputs,
        "params": {**data["params"], "split": split_name, "candidate": candidate, "frame_slots": FRAME_SLOTS,
                   "overview_wait_seconds": long_overview.WAIT_SECONDS},
        "cache_mode": list(cache_modes),
        "provenance": {
            "timings": "虚拟时钟，由样例声明的延迟推算，不代表真实服务或机器的速度；历史列取自公开记录，环境不同，不与另外两列相减",
            "peak_memory_mb": "本次评测进程单个用例的 Python 堆峰值，不是产品服务内存",
            "requests_and_cost": "调度模型的请求数与模拟单价，没有真实调用",
            "post_306_baseline": "当前检出的生产代码" if not saved else "传入的基线报告",
            "candidate": {"prototype": "评测内的原型，未接入产品，不能当作已实现的能力",
                          "worktree": "当前检出的生产代码，单次手动概览",
                          "automatic": "生产代码的自动概览、版本存储和核验。分块到达为模拟，画面使用占位文件"}[candidate],
            "baseline_code_sha256": code, "baseline_code_unchanged_since_freeze": code == BASELINE_SHA256},
        "summary": summary,
        "three_way": {"note": "只含三列都有断言的用例，即公开记录过的历史错误，不代表历史回答的整体质量",
                      "cases": sorted({r["case"] for r in shared}),
                      "variants": {v: aggregate([three_way_view(r, v) for r in shared]) for v in VARIANTS}},
        "denominators": {m: {v: summary[m]["all"][v]["denominators"] for v in VARIANTS} for m in cache_modes},
        "cases": rows, "comparison": compare(rows), "control_groups": controls,
        "client_parity": parity, "environment_matrix": environment_matrix(environment, "failed" if problems or new else "ran"),
        "probes": probes, "manual_audits": [summarize_audit(a) for a in data["manual_audits"]],
        "real_media": data["real_media"],
        "failures": failures,
        "skipped_reasons": [{"item": "real_media", "reason": data["real_media"]["reason"]}]
        + [{"item": f"{r['id']}/{c['id']}", "reason": c.get("note") or "缺少参照", "status": "unscored"}
           for r in cases for c in r["claims"] if c["gold"] is None]
        + [{"item": f"historical_answer/{r['id']}", "reason": "没有这个场景的历史回答", "status": "not_recorded"}
           for r in cases if not r.get("historical") and not r.get("replay")],
        "gate": {"ok": not new and not problems, "new_failures": new, "resolved_known_failures": sorted(known - found),
                 "known_failures": len(known & found), "problems": problems, "outside_connection_attempts": len(attempts)},
    }


def three_way_view(row: dict, variant: str) -> dict:
    """Restrict every column to the sentences the historical answer contained."""
    shared = {c["id"] for c in row["variants"]["historical_answer"]["claims"]}
    result = empty_result("只比较历史回答里出现过的断言")
    claims = [c for c in row["variants"][variant]["claims"] if c["id"] in shared]
    bad = [c for c in claims if c["outcome"] in ("false_pass", "correct_reject") or c.get("revised_marker")]
    published = [c for c in claims if c["decision"] == "publish" and c["outcome"] != "unscored"]
    fill(result, counts={"false_pass_rate": [sum(c["outcome"] == "false_pass" for c in bad), len(bad)],
                         "claim_support_rate": [sum(c["outcome"] == "correct_publish" for c in published), len(published)]})
    return result


# ---------------------------------------------------------------- report

LABELS = {"historical_answer": "历史回答", "post_306_baseline": "#306 后基线", "candidate": "候选"}
TITLES = {"first_preview_ms": "首个可用预览", "first_searchable_ms": "第一段可检索材料", "full_index_ms": "全片索引完成",
          "verified_final_ms": "核验版完成", "audio_coverage": "音频覆盖", "visual_coverage": "画面覆盖",
          "chapter_grounded_ratio": "章节有据比例", "citation_time_accuracy": "引用时间准确率", "claim_support_rate": "断言支持率",
          "false_pass_rate": "错误放行率", "false_reject_rate": "误拒率", "title_match_rate": "标题语义匹配率",
          "verbatim_hit_rate": "逐字命中率", "request_count": "请求数", "estimated_cost": "模拟成本",
          "prepared_chunks": "准备分块", "succeeded_chunks": "成功分块", "peak_memory_mb": "评测进程堆峰值 MB"}
KIND_TITLES = {"false_pass": "错误放行", "false_reject": "误拒", "title_mismatch": "标题错配", "chapter_ungrounded": "章节缺证据",
               "index_incomplete": "索引不完整", "answer_before_index": "索引完成前已定稿", "no_usable_preview": "没有可用预览",
               "progress_count": "分片计数", "transcript_order": "转写顺序"}
MODES = {"cold": "冷缓存", "warm": "热缓存"}


def table(head: list[str], rows: list[list]) -> list[str]:
    cell = lambda v: "—" if v is None else str(v).replace("|", "\\|").replace("\n", " ")  # noqa: E731
    return ["| " + " | ".join(head) + " |", "|" + " --- |" * len(head), *("| " + " | ".join(map(cell, r)) + " |" for r in rows), ""]


def seconds_text(ms) -> str | None:
    return None if ms is None else f"{ms / 1000:.1f} 秒"


def ratio_text(value, d: dict) -> str:
    score = "未评" if value is None else f"{value:.1%}"
    if value is not None:
        score += f"（{d['numerator']:g}/{d['denominator']:g}）"
    return score + (f"，另有 {d['unscored']} 条未评" if d["unscored"] else "")


def markdown(report: dict) -> str:
    env, gate, prov = report["environment"], report["gate"], report["provenance"]
    git = report["git_version"]
    lines = ["# 长视频跨场景离线回归", "",
             f"结论：{'通过' if gate['ok'] else '未通过'}。新增失败 {len(gate['new_failures'])} 项，已知失败 {gate['known_failures']} 项，"
             f"已知失败中本次消失 {len(gate['resolved_known_failures'])} 项。通过只表示没有新的退化，不表示没有失败样例。", ""]
    lines += [f"- {p}" for p in gate["problems"]] + [f"- 新增失败 `{k}`" for k in gate["new_failures"]]
    lines += ["", "## 运行信息", ""]
    lines += table(["项目", "值"], [
        ["代码版本", f"{git['commit']}{'（有未提交改动）' if git['dirty'] else ''}"],
        ["环境", f"{env['os']} {env['arch']}，Python {env['python']}"],
        ["样例", f"{report['dataset']['version']}，{'与冻结版本一致' if report['dataset']['frozen'] else '与冻结版本不同'}，人工标注 {report['dataset']['human_annotations']} 条"],
        ["留出样本", report["dataset"]["holdout_note"]],
        ["缓存", "、".join(MODES[m] for m in report["cache_mode"])], ["样本划分", report["params"]["split"]],
        ["基线列", prov["post_306_baseline"]], ["候选列", prov["candidate"]], ["时间", prov["timings"]],
        ["请求与成本", prov["requests_and_cost"]], ["内存", prov["peak_memory_mb"]]])
    for mode, parts in report["summary"].items():
        lines += [f"## {MODES[mode]}汇总", "", "首答与全片处理是不同阶段，分行列出，不合并。时间为各用例中位数，括号内是有该阶段的用例数。", ""]
        whole = parts["all"]
        lines += table(["阶段", *LABELS.values()], [[TITLES[k], *(
            f"{seconds_text(whole[v]['timings'][k]['median']) or '无'}（{whole[v]['timings'][k]['cases']}/{whole[v]['timings'][k]['of']}）" for v in VARIANTS)] for k in TIMINGS])
        used = lambda r: "无" if not r["cases"] else f"{r.get('total', r.get('max')):g}（{r['cases']} 例）"  # noqa: E731
        lines += table(["资源合计", *LABELS.values()], [[TITLES[k] + ("（最大值）" if k == "peak_memory_mb" else ""), *(used(whole[v]["resources"][k]) for v in VARIANTS)]
                                                    for k in ("prepared_chunks", "succeeded_chunks", "request_count", "estimated_cost", "peak_memory_mb")])
        for part, name in (("dev", "开发样本"), ("holdout", "留出样本")):
            if part in parts:
                lines += [f"### {MODES[mode]}质量 · {name}", ""]
                lines += table(["指标", *LABELS.values()], [[TITLES[k], *(ratio_text(parts[part][v]["quality"][k], parts[part][v]["denominators"][k]) for v in VARIANTS)] for k in RATIOS])
    three = report["three_way"]
    if three["cases"]:
        lines += ["## 历史错误三列对照", "", three["note"] + "。", ""]
        lines += table(["指标", *LABELS.values()], [[TITLES[k], *(ratio_text(three["variants"][v]["quality"][k], three["variants"][v]["denominators"][k]) for v in VARIANTS)]
                                                  for k in ("false_pass_rate", "claim_support_rate")])
    lines += ["## 速度与质量取舍", "", "同一用例、同一缓存条件下逐项并排，箭头左侧为基线，右侧为候选。核验版一列只有候选具备。", ""]
    trade = []
    for r in report["cases"]:
        a, b = r["variants"]["post_306_baseline"], r["variants"]["candidate"]
        pair = lambda g, k, f=lambda x: x: f"{f(a[g][k]) if a[g][k] is not None else '—'} → {f(b[g][k]) if b[g][k] is not None else '—'}"  # noqa: E731, B023
        percent = lambda x: f"{x:.0%}"  # noqa: E731
        trade.append([r["case"], MODES[r["cache_mode"]], pair("timings", "first_preview_ms", seconds_text), pair("timings", "full_index_ms", seconds_text),
                      seconds_text(b["timings"]["verified_final_ms"]), pair("quality", "audio_coverage", percent), pair("quality", "false_pass_rate", percent),
                      pair("quality", "false_reject_rate", percent), pair("resources", "request_count"), pair("resources", "estimated_cost")])
    lines += table(["用例", "缓存", "首个预览", "全片索引", "核验版", "定稿时音频覆盖", "错误放行", "误拒", "请求数", "模拟成本"], trade)
    lines += ["## 各场景失败样例", ""]
    by_scenario: dict[str, list[dict]] = {}
    for f in report["failures"]:
        by_scenario.setdefault(f["scenario"], []).append(f)
    for scenario in dict.fromkeys(r["scenario"] for r in report["cases"]):
        lines += [f"### {scenario}", ""]
        rows = by_scenario.get(scenario)
        lines += table(["用例", "划分", "版本", "缓存", "类型", "说明"], [[f["case"], f["split"], LABELS[f["variant"]], MODES[f["cache_mode"]], KIND_TITLES[f["kind"]], f"{f['item']}：{f['detail']}"] for f in rows]) if rows else ["没有失败样例。", ""]
    lines += ["## 蜂群与单路顺序对照", "", "同题、同材料、同请求数。只比较调度时间和看到目标区间的数量，不代表模型回答质量。", ""]
    lines += table(["用例", "请求预算", "蜂群耗时", "单路耗时", "蜂群到达目标", "单路到达目标"], [[c["case"], c["request_budget"], *(
        seconds_text(c["groups"][g]["elapsed_ms"]) for g in ("swarm", "sequential")), *(
        f"{c['groups'][g]['target_windows_reached']}/{c['groups'][g]['target_windows']}" for g in ("swarm", "sequential"))] for c in report["control_groups"]])
    same = sum(p["identical"] for p in report["client_parity"])
    lines += ["## 桌面与 Web", "", f"{same}/{len(report['client_parity'])} 次解释一致。检查的是两种请求与事件流载荷，没有启动真实客户端界面。", ""]
    lines += ["## 环境矩阵", ""] + table(["系统", "架构", "客户端载荷", "离线回归", "真实客户端", "说明"], [
        [e["os"], e["arch"], e["client_profile"], e["offline_regression"], e["real_client"], e["reason"]] for e in report["environment_matrix"]])
    probe = report["probes"]["chunk_recovery"]
    lines += ["## 生产代码探针", "", f"- 云端分块连续两次遇到同一块失败，共发出 {probe['requests_over_two_failed_runs']} 次请求，其中 {probe['succeeded_then_discarded']} 次成功后被丢弃，保留 {probe['segments_kept']} 句。",
              f"- 章节切分铺满时间轴的用例 {report['probes']['chapter_split']['cases'] - len(report['probes']['chapter_split']['broken'])}/{report['probes']['chapter_split']['cases']}。", ""]
    lines += ["## 未评与跳过", ""]
    for a in report["manual_audits"]:
        rate = f"抽查 {a['sampled']}/{a['population']} 条" if a["sampled"] else f"共 {a['population']} 条，抽查条数没有记录"
        lines.append(f"- 人工抽查 {a['id']}：{rate}，发现 {a['mismatched']} 条不符。不推算全片比例。")
    lines += [f"- `{s['item']}`：{s['reason']}" for s in report["skipped_reasons"]]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m evals.long_video_regression", description="长视频跨场景离线回归（#320）")
    parser.add_argument("--output", type=Path, help="报告目录，须在仓库外。默认新建临时目录")
    parser.add_argument("--cache-mode", choices=("cold", "warm", "both"), default="both")
    parser.add_argument("--split", choices=("dev", "holdout", "all"), default="all")
    parser.add_argument("--candidate", choices=("prototype", "worktree", "automatic"), default="prototype",
                        help="worktree 对照单次概览，automatic 对照自动更新。两者均需 --baseline-report")
    parser.add_argument("--baseline-report", type=Path, help="在基线提交上保存的 report.json")
    args = parser.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    if args.candidate != "prototype" and not args.baseline_report:
        parser.error(f"--candidate {args.candidate} 需要 --baseline-report，否则两列是同一份代码")
    output = args.output.resolve() if args.output else Path(tempfile.mkdtemp(prefix="long-video-regression-"))
    if output.is_relative_to(BACKEND.parent):
        parser.error("报告目录须在仓库外，避免把运行产物提交进来")
    try:
        data = load_dataset()
        if digest(data) != FROZEN_SHA256:
            raise ValueError("样例与冻结版本不同。确认改动后更新 FROZEN_SHA256")
        base = json.loads(args.baseline_report.read_text(encoding="utf-8")) if args.baseline_report else None
        report = run_suite(data, cache_modes=("cold", "warm") if args.cache_mode == "both" else (args.cache_mode,),
                           split_name=args.split, candidate=args.candidate, baseline_report=base)
        output.mkdir(parents=True, exist_ok=True)
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        (output / "report.md").write_text(markdown(report), encoding="utf-8")
    except (OSError, ValueError, KeyError) as error:
        print(f"未能完成：{error}", file=sys.stderr)
        return 2
    gate = report["gate"]
    print(f"{'通过' if gate['ok'] else '未通过'}：{len({r['case'] for r in report['cases']})} 个用例，新增失败 {len(gate['new_failures'])}，"
          f"已知失败 {gate['known_failures']}，外部连接 {gate['outside_connection_attempts']}")
    for line in (*gate["problems"], *gate["new_failures"]):
        print(f"  {line}")
    print(output / "report.json")
    print(output / "report.md")
    return 0 if gate["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
