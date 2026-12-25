"""Offline #317 comparison on the frozen #320 text timelines.

Run from backend with: python -m evals.swarm_schedule --rounds 3
The transport echoes the first timed reading per worker. It never calls a
provider, reads reference answers, or treats a visual label as a frame.
"""
from __future__ import annotations

import argparse
import asyncio
from collections import Counter
import json
from pathlib import Path
import re
from statistics import median
import tempfile
import time

import httpx

from evals import long_video_regression as frozen
from modules.agent.evidence import with_evidence
from modules.agent.swarm_run import run_swarm_agent
from modules.chapters import semantic, split
from modules.chapters.task import write_record
from modules.frames import FrameJob
from modules.llm import ChatClient, LLMConfig
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo

QUESTION = "按时间顺序列出每段的第一条可读原话，并附来源。"
LINE = re.compile(r"^\[(原声|画面文字|人工字幕) (\d+:\d+)\] (.+)", re.MULTILINE)
FRAME = re.compile(r"初始帧 F(\d+) · (\d+:\d+)")


class Echo:
    """No model. Use only the supplied text and actual frame numbers."""

    def __init__(self, job):
        self.job = job
        self.requests = 0
        self.notes = {}

    def __call__(self, request):
        self.requests += 1
        messages = json.loads(request.content)["messages"]
        content = "\n".join(p["text"] for p in messages[1]["content"] if p["type"] == "text")
        if "Swarm Verifier" in messages[0]["content"]:
            delta = {"content": "\n".join(self.notes[i] for i in sorted(self.notes))}
        else:
            shard = int(re.search(r"你负责的分片：(\d+)/", content)[1])
            image = FRAME.search(content)
            if image and not any(m["role"] == "tool" for m in messages):
                # Deliberately ask twice for the same cached frame to measure reuse.
                t = self.job.slots[int(image[1]) - 1].time
                delta = {"tool_calls": [
                    {"index": i, "id": f"read{i}", "type": "function",
                     "function": {"name": "pause_at", "arguments": json.dumps({"timestamp": t})}}
                    for i in range(2)
                ]}
            else:
                if m := LINE.search(content):
                    label = "原声" if m[1] == "人工字幕" else m[1]
                    note = f"「{m[3]}」 [{label} {m[2]}]。"
                elif image:
                    note = f"仅有单帧采样 [画面 {image[2]}]。"
                else:
                    raise AssertionError("Worker received no primary material")
                self.notes[shard] = note
                delta = {"content": note}
        reason = "tool_calls" if "tool_calls" in delta else "stop"
        packet = {"choices": [{"delta": delta, "finish_reason": reason}]}
        return httpx.Response(200, text="data: " + json.dumps(packet, ensure_ascii=False) + "\n\ndata: [DONE]\n\n")


async def _measure(job: FrameJob) -> dict:
    transport = Echo(job)
    client = ChatClient(LLMConfig("mock://local", "echo", ""), transport=httpx.MockTransport(transport))
    first_receipt = first_answer = None
    calls = Counter()
    start = time.perf_counter()
    try:
        run = run_swarm_agent(job, client, QUESTION, command="时间线", web=False, papers=False)
        async for event in with_evidence(run, job, QUESTION):
            elapsed = round((time.perf_counter() - start) * 1000, 3)
            if event["type"] == "tool_call.output":
                data = event.get("data") or {}
                if first_receipt is None and data.get("chapter_status") == "succeeded":
                    first_receipt = elapsed
                if "requested_timestamp" in data and not data.get("reused"):
                    calls[data["requested_timestamp"]] += 1
            if event["type"] == "assistant.message.delta" and first_answer is None and first_receipt is not None:
                first_answer = elapsed
            if event["type"] == "run.completed":
                swarm = event["swarm"]
                p = swarm["task_progress"]
                verified = event["claim_verification"]["metrics"]
                return {
                    "first_receipt_ms": first_receipt, "first_answer_ms": first_answer, "final_ms": elapsed,
                    "tasks": p["total_shards"], "succeeded": p["succeeded_chapters"],
                    "pending": p["pending_chapters"], "failed": p["failed_chapters"],
                    "model_requests": transport.requests, "tool_calls": event["tool_calls"],
                    "reused_tool_calls": swarm["reused_tool_calls"],
                    "repeated_tool_calls": sum(v - 1 for v in calls.values()),
                    "covered_s": round(sum(b - a for a, b in swarm["coverage_ranges"]), 3),
                    "ranges": len(swarm["coverage_ranges"]),
                    "points": len({m["start_sec"] for m in swarm["materials"] if m["kind"] == "raw_frame"}),
                    "verification_passed": verified["supported"], "claims": verified["total"],
                    "human_accuracy": None,
                }
    finally:
        await client.aclose()
    raise RuntimeError("Swarm replay did not complete")


def compare(job: FrameJob, rounds: int) -> dict:
    """A disposable job only. Both paths get the same boundaries and available materials."""
    speech, screen = job.transcript.segments, job.screentext.segments
    parts = split.segment(job.video.duration, transcript=speech, screen=screen)
    record = {"status": "done", "chapters": [
        {"start": a, "end": b, "title": "", "summary": ""} for a, b in parts
    ]}
    plans = {"fixed": record, "dynamic": semantic.attach(record, speech, screen)}
    samples = {name: [] for name in plans}
    for r in range(rounds):
        for name in list(plans)[::1 if r % 2 == 0 else -1]:
            write_record(job.root, plans[name])
            samples[name].append(asyncio.run(_measure(job)))

    def rollup(rows):
        return {k: median(r[k] for r in rows) if v is not None else None for k, v in rows[0].items()}

    return {"duration_s": job.video.duration, "rounds": rounds, "measurements": samples,
            **{name: rollup(rows) for name, rows in samples.items()}}


def replay_fixture(case, root, rounds):
    job = FrameJob("replay", ResolvedVideo("local", "fixture", "local://fixture", "", case["duration_s"], []),
                   None, root, count=1)
    job.slots[0].status = "missing"
    job.transcript = Transcript("done", segments=[Segment(*r) for r in frozen.speech_rows(case)])
    job.screentext = ScreenText("done", segments=[Caption(*r, "bottom") for r in case["material"]["screentext"]])
    return {"case": case["id"], **compare(job, rounds)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=3)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("--rounds must be positive")
    dataset = frozen.load_dataset()
    with frozen.sealed() as attempts, tempfile.TemporaryDirectory(prefix="swarm-replay-") as folder:
        cases = [replay_fixture(c, Path(folder) / str(i), args.rounds) for i, c in enumerate(dataset["cases"])]
    print(json.dumps({
        "source": "Frozen #320 final text only. No media, network, provider or human labels.",
        "method": "Same code and text for both plans. Four fixed groups vs indexed chapters. "
                  "Loopback transport echoes the first excerpt. Timings are local medians, excluding indexing.",
        "inputs_sha256": frozen.digest(dataset), "external_connections_attempted": len(attempts), "cases": cases,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
