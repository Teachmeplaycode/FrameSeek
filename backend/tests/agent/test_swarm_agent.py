"""Unit and integration tests for Antigravity-style Swarm parallel video preview (`AGENT_MODE=swarm`)."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path

import cv2
import httpx
import numpy as np

from modules.tutorials import steps
from modules.agent.evidence import with_evidence
from modules.agent.run import run_agent
from modules.agent.state import VideoAgentState, normalize_observation_fingerprint
from modules.agent.swarm_run import ShardSpec, SwarmBoard, plan_shards, resolve_swarm_concurrency
from modules.frames import FrameJob, GrabResult, cuts
from modules.frames import replay as slowmo
from modules.frames.job import use_sequential_sampling
from modules.llm import ChatClient, LLMConfig, OllamaClient
from modules.screentext import ScreenText
from modules.screentext.merge import Caption as ScreenSeg
from modules.transcript import Transcript
from modules.transcript.asr import Segment as SpeechSeg
from modules.video_source import ResolvedVideo, Stream


def _write_jpg(path: Path, color=(45, 110, 210), size=(360, 640)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = np.full((size[0], size[1], 3), color, dtype=np.uint8)
    cv2.rectangle(img, (80, 60), (260, 180), (245, 245, 245), -1)
    cv2.imwrite(str(path), img)


def make_long_job(tmp_path: Path, duration: float = 240.0, n_slots: int = 24) -> FrameJob:
    video = ResolvedVideo(
        "local", "vid_swarm", "local://vid_swarm", "蜂群并行视频预览测试教程", duration,
        [Stream(str(tmp_path / "source.mp4"), {}, "local-file")],
        description="用于验证蜂群时间切片、共享看板、重叠区去重与独立验证代理的长教程",
    )
    job = FrameJob("job_swarm", video, None, tmp_path / "job", count=n_slots)
    for slot in job.slots:
        slot.status = "ok"
        _write_jpg(job.frame_path(slot.index), color=(20 + (slot.index * 8) % 200, 90, 175))
    job.transcript = Transcript(status="done", segments=[
        SpeechSeg(10.0, 18.0, "片头说明本教程使用 Blender 5.0 几何节点"),
        SpeechSeg(119.0, 122.0, "在交界处点击一次细分曲面应用按钮"),
        SpeechSeg(195.0, 205.0, "最后导出 FBX 模型文件完成流程"),
    ])
    job.screentext = ScreenText(status="done", segments=[
        ScreenSeg(12.0, 16.0, "Blender 5.0", "top"),
        ScreenSeg(120.0, 121.5, "应用修改器", "top"),
        ScreenSeg(198.0, 202.0, "导出 FBX", "bottom"),
    ])
    return job


def sse_body(*chunks) -> str:
    return "".join(f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks) + "data: [DONE]\n\n"


def tool_call_sse(call_id: str, name: str, args: dict, content: str = "", prompt_tokens: int = 180) -> str:
    return sse_body(
        {"choices": [{"delta": {"content": content}}]} if content else {"choices": [{"delta": {}}]},
        {"choices": [{"delta": {
            "tool_calls": [{"index": 0, "id": call_id, "type": "function",
                            "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}],
        }, "finish_reason": "tool_calls"}]},
        {"choices": [], "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 24}},
    )


def text_sse(text: str, prompt_tokens: int = 200) -> str:
    return sse_body(
        {"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]},
        {"choices": [], "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 32}},
    )


def collect(gen):
    async def _go():
        return [ev async for ev in gen]
    return asyncio.run(_go())


def test_long_clock_signals_and_observations_keep_their_actual_window():
    board = SwarmBoard("long", 31633.8)
    shard = ShardSpec(4, 4, 23722.5, 31633.8, 23725, 31633.8)
    state = VideoAgentState("long", 31633.8)
    digest = ("[全局线索 395:25] 出现字幕\n[边界复核 395:25-395:26.5] 核对转场\n"
              "[画面文字 527:08] 片尾文字")
    assert board.merge_shard(shard, state, digest) == "[画面文字 527:08] 片尾文字"
    assert board.anchors == [(4, 23725, "出现字幕")]
    assert board.conflicts == [(4, 23725, 23726.5, "核对转场")]
    node, = board.state.memory_chain
    assert node.start_sec == node.end_sec == 31628
    assert normalize_observation_fingerprint("[画面 395:25–527:08] 片尾文字") == "片尾文字"


def test_shard_preview_keeps_list_breaks_without_leaking_option_verdicts():
    board = SwarmBoard("swarm", 240)
    shard = ShardSpec(1, 2, 0, 122.5, 0, 120)
    digest = "- [原声 00:02] 介绍。\n- [画面 01:01] 展示。\n- 答案：B"
    clean = board.merge_shard(shard, VideoAgentState("swarm", 240), digest)
    assert clean == board.shard_notes[1] == "- [原声 00:02] 介绍。\n- [画面 01:01] 展示。"
    assert len(board.state.memory_chain) == 2


def test_swarm_sampling_order_and_ollama_memory_guard(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.delenv("FRAME_SAMPLING_ORDER", raising=False)
    monkeypatch.delenv("SWARM_CONCURRENCY", raising=False)
    # Swarm mode uses coarse_first interleaved sampling so later shards are not starved
    assert use_sequential_sampling() is False

    cloud_client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "sk-test"))
    assert resolve_swarm_concurrency(cloud_client, 4) == (4, False)

    ollama_client = OllamaClient(LLMConfig("http://127.0.0.1:11434", "qwen3.5:9b", "", provider="ollama"))
    assert resolve_swarm_concurrency(ollama_client, 4) == (1, True)

    monkeypatch.setenv("ROUTE_VISION", "local")
    assert resolve_swarm_concurrency(cloud_client, 4) == (1, True)


def test_plan_shards_snaps_to_cuts_with_overlap_and_skips_short_clips(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("SWARM_MIN_DURATION", "90")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    job = make_long_job(tmp_path, duration=240.0, n_slots=24)
    cuts.save(job.root, "done", [122.4])

    assert plan_shards(job, 45.0) == []
    shards = plan_shards(job, 240.0)
    assert len(shards) == 2
    # Split point snapped from 120.0 to shot cut 122.4 with ±2.5s overlap padding
    assert shards[0].core_start == 0.0 and shards[0].core_end == 122.4
    assert shards[1].core_start == 122.4 and shards[1].core_end == 240.0
    assert shards[0].end_sec > shards[1].core_start
    assert shards[1].start_sec < shards[0].core_end


def test_short_video_falls_back_to_sequential_without_swarm_overhead(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.setenv("SWARM_MIN_DURATION", "90")
    short_job = make_long_job(tmp_path, duration=18.0, n_slots=6)
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(200, text=tool_call_sse("ff", "fast_forward", {"to_sec": 18.0}))
        return httpx.Response(200, text=text_sse("短视频直接顺序看完 [画面 00:02]。"))

    client = ChatClient(LLMConfig("mock://llm", "test-vlm", "sk-test"), transport=httpx.MockTransport(handler))
    events = collect(run_agent(short_job, client, "总结这段视频", web=False, papers=False))
    assert events[-1]["type"] == "run.completed"
    assert not any(e.get("tool_name") == "swarm.plan" for e in events)
    assert any(e.get("tool_name") == "player.step_forward" for e in events)


def test_swarm_parallel_workers_board_anchors_dedup_and_pixel_isolation(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    # This rendezvous requires two workers on the injected transport, even on a serial host.
    monkeypatch.setenv("SWARM_CONCURRENCY", "2")
    monkeypatch.setenv("SWARM_MIN_DURATION", "90")
    monkeypatch.delenv("SWARM_WORKER_MODEL", raising=False)
    monkeypatch.setenv("ACTIVE_STREAM_COT", "on")
    job = make_long_job(tmp_path, duration=240.0, n_slots=24)

    in_flight = 0
    max_in_flight = 0
    verifier_payloads: list[dict] = []
    second_started = asyncio.Event()
    anchor_posted = asyncio.Event()

    class AsyncMockTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            nonlocal in_flight, max_in_flight
            body = json.loads(request.content)
            sys_prompt = body["messages"][0]["content"]
            user_blob = json.dumps(body["messages"][1:], ensure_ascii=False)

            if "Swarm Verifier" in sys_prompt:
                verifier_payloads.append(body)
                body_bytes = text_sse(
                    "教程在 Blender 5.0 中演示：片头说明几何节点环境 [原声 00:12]，"
                    "中段在交界处点击应用修改器 [画面 02:00] [画面文字 02:00]，"
                    "结尾导出 FBX 文件 [原声 03:18] [画面文字 03:18]。"
                ).encode("utf-8")
                return httpx.Response(200, content=body_bytes)

            # Either worker can finish preparing its frames first. Overlap the
            # initial calls, then read the board only after shard 1's tool ran.
            has_tool_reply = any(m.get("role") == "tool" for m in body["messages"])
            first = "你负责的分片：1/2" in user_blob
            if not has_tool_reply:
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
                try:
                    if first:
                        await asyncio.wait_for(second_started.wait(), timeout=5)
                    else:
                        second_started.set()
                        await asyncio.wait_for(anchor_posted.wait(), timeout=5)
                finally:
                    in_flight -= 1
            elif first:
                anchor_posted.set()

            if first:
                if not has_tool_reply:
                    text = tool_call_sse("a1", "post_board_anchor", {
                        "timestamp": 12.0,
                        "anchor": "全局软件环境为 Blender 5.0 几何节点工作区",
                    })
                else:
                    text = text_sse(
                        "- [原声 00:12] 说明使用 Blender 5.0 几何节点。\n"
                        "- [画面 02:00] 交界处点击一次细分曲面应用修改器按钮。"
                    )
            else:
                if not has_tool_reply:
                    # Shard 2 stays inside its [117.5, 240.0] bounds and saves overlap evidence
                    text = tool_call_sse("e2", "save_evidence", {
                        "start_sec": 119.5,
                        "end_sec": 121.5,
                        "note": "[画面 02:00] 交界处点击一次细分曲面应用修改器按钮",
                        "confidence": 0.92,
                    })
                else:
                    # Shard 2 receives Shard 1's anchor from SwarmBoard!
                    assert "Blender 5.0 几何节点工作区" in user_blob
                    text = text_sse("- [原声 03:18] 最后导出 FBX 模型文件。")
            return httpx.Response(200, content=text.encode("utf-8"))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "sk-test"),
                        transport=AsyncMockTransport())
    events = collect(with_evidence(run_agent(job, client, "总结整个教程的关键操作步骤", web=False, papers=False), job))

    assert events[-1]["type"] == "run.completed"
    # Proves both shard workers executed concurrently rather than serially
    assert max_in_flight == 2

    board_out = next(e for e in events if e["type"] == "tool_call.output" and e.get("call_id") == "swarm_board")
    assert board_out["data"]["anchors"] == 1
    assert board_out["data"]["deduped"] >= 1  # Overlap-zone duplicate at 02:00 was coalesced!

    # Verifier context isolation: raw worker `分片1初始帧` / `分片2初始帧` must NEVER leak into @verifier
    assert len(verifier_payloads) == 1
    verifier_text = json.dumps(verifier_payloads[0], ensure_ascii=False)
    assert "分片1初始帧" not in verifier_text
    assert "分片2初始帧" not in verifier_text
    assert "Blender 5.0 几何节点工作区" in verifier_text

    obs_events = [e for e in events if e["type"] == "assistant.observation.delta"]
    assert len(obs_events) == 2
    assert "分片 1/2" in obs_events[0]["title"] and "分片 2/2" in obs_events[1]["title"]

    checked = next(e for e in events if e["type"] == "evidence.checked")
    assert checked["summary"]["failed"] == 0


def test_swarm_verifier_runs_tiebreaker_on_flagged_conflict_and_throttles_429(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    monkeypatch.setenv("ACTIVE_STREAM_COT", "off")
    job = make_long_job(tmp_path, duration=200.0, n_slots=20)
    rate_limited_once = False
    replay_spans: list[tuple[float, float]] = []

    async def fake_grab_clip(stream, p, folder, timeout=45):
        replay_spans.append((p.start, p.end))
        folder.mkdir(parents=True, exist_ok=True)
        for i in range(1, p.count + 1):
            _write_jpg(folder / f"{i:02d}.jpg")
        return GrabResult(True)

    monkeypatch.setattr(slowmo, "grab_clip", fake_grab_clip)

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal rate_limited_once
        body = json.loads(request.content)
        sys_prompt = body["messages"][0]["content"]
        user_blob = json.dumps(body["messages"][1:], ensure_ascii=False)

        if "Swarm Verifier" in sys_prompt:
            assert "独立验证代理定点复核结果" in user_blob
            return httpx.Response(200, text=text_sse("经交界处慢放复核，01:40 处点击了应用修改器 [画面 01:40]。\n答案：B"))

        if not rate_limited_once and "你负责的分片：2/2" in user_blob:
            rate_limited_once = True
            return httpx.Response(429, json={"error": {"message": "Too Many Requests"}})

        has_tool_reply = any(m.get("role") == "tool" for m in body["messages"])
        if "你负责的分片：1/2" in user_blob and not has_tool_reply:
            return httpx.Response(200, text=tool_call_sse("c_flag", "post_board_anchor", {
                "timestamp": 100.0,
                "conflict_start": 98.5,
                "conflict_end": 101.5,
                "conflict_reason": "分片交界处按钮点击动作被切开，需慢放确认",
            }))
        return httpx.Response(200, text=text_sse("- [画面 01:40] 分片交界处存在界面点击。"))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "sk-test"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "交界处做了什么操作？\n答案：X", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    assert rate_limited_once is True
    assert any("速率限制" in e.get("step", "") for e in events if e["type"] == "progress.update")
    assert len(replay_spans) == 1 and replay_spans[0] == (98.5, 101.5)
    assert events[-1]["agent_state"]["stages_agreed"] is False
    answer = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert answer.strip().endswith("答案：B")


def test_swarm_parallel_steps_extraction_deduplicates_overlap(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    job = make_long_job(tmp_path, duration=240.0, n_slots=12)
    in_flight = 0
    max_in_flight = 0

    async def complete(msgs):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.03)
        in_flight -= 1
        text = msgs[1]["content"]
        if "Blender 5.0 几何节点" in text:
            return "类型|操作\n00:12|打开「几何节点」工作区|\n02:00|点「应用修改器」|"
        return "类型|操作\n02:01|点「应用修改器」|保留修改结果\n03:18|点「导出 FBX」|完成导出"

    record = asyncio.run(steps.build(job, complete))
    assert record["status"] == "done"
    assert max_in_flight == 2
    # Overlap duplicate at 02:00 / 02:01 coalesced to 3 distinct steps with richer detail kept
    assert [(s["n"], s["time"], s["action"]) for s in record["steps"]] == [
        (1, 12.0, "打开「几何节点」工作区"),
        (2, 120.0, "点「应用修改器」"),
        (3, 198.0, "点「导出 FBX」"),
    ]
    assert record["steps"][1]["detail"] == "保留修改结果"


def test_frontend_swarm_switch_overrides_default_mode_and_sampling(tmp_path: Path, monkeypatch):
    from modules.frames import sampling

    monkeypatch.setenv("AGENT_MODE", "two_stage")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    plan_default = sampling.plan(None, 240.0).as_dict()
    assert "swarm" not in plan_default
    plan_swarm = sampling.plan({"preset": "auto", "swarm": True}, 240.0).as_dict()
    assert plan_swarm["swarm"] is True

    base_job = make_long_job(tmp_path / "base", duration=240.0, n_slots=16)
    base_job.video.extra["sampling"] = plan_swarm

    async def fake_grab(_stream, _ts, out: Path):
        _write_jpg(out)
        return GrabResult(ok=True)

    sampled_job = FrameJob("swarmui_sample", base_job.video, None, tmp_path / "swarmui_sample", count=16, grab=fake_grab)
    asyncio.run(sampled_job.run())
    started_ev = next(e for e in sampled_job.events if e["type"] == "started")
    assert started_ev["order"] == "coarse_first"

    job = make_long_job(tmp_path / "chat", duration=200.0, n_slots=10)

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sys_prompt = body["messages"][0]["content"]
        if "独立验证与汇总代理" in sys_prompt:
            return httpx.Response(200, text=text_sse("全片先创建节点 [画面 00:12]，再导出模型 [画面 03:18]。"))
        return httpx.Response(200, text=text_sse("- [画面 00:12] 本分片展示几何节点操作。"))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "test"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "总结全片主要操作步骤", web=False, papers=False, swarm=True))
    tools_run = [e["tool_name"] for e in events if e["type"] == "tool_call.started"]
    assert "swarm.plan" in tools_run and "swarm.verify" in tools_run
    assert events[-1]["type"] == "run.completed"


def test_swarm_zero_pixel_verifier_prefix_cache_and_1280p_pause(tmp_path: Path, monkeypatch):
    from modules.agent.active_tools import ActiveVideoTools
    from modules.agent.state import VideoAgentState
    from modules.agent.swarm_run import build_worker_tool_defs, swarm_worker_rounds
    from modules.agent.tools import AgentTools
    from modules.frames.grabber import DETAIL_WIDTH, PAUSE_WIDTH

    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    monkeypatch.delenv("SWARM_WORKER_ROUNDS", raising=False)
    assert swarm_worker_rounds() == 1

    lean_defs = build_worker_tool_defs(include_calibration=False)
    assert [d["function"]["name"] for d in lean_defs] == ["pause_at", "rewind_and_slowmo", "crop_and_zoom"]
    schema_blob = json.dumps(lean_defs, ensure_ascii=False)
    assert "observation" not in schema_blob and "target_uncertainty" not in schema_blob

    job = make_long_job(tmp_path, duration=240.0, n_slots=16)
    grabbed_widths: list[tuple[str, int]] = []

    async def fake_sharp(self_tools, timestamp: float, out: Path, width: int = DETAIL_WIDTH) -> bool:
        grabbed_widths.append((out.name, width))
        _write_jpg(out, size=(720, 1280) if width <= PAUSE_WIDTH else (1080, 1920))
        return True

    monkeypatch.setattr(AgentTools, "sharp", fake_sharp)

    # Verify crop_and_zoom still grabs 3840px (-hd.jpg) even after a 1280px (-md.jpg) pause_at
    t_state = VideoAgentState(video_id=job.id, video_duration=240.0, cursor_sec=240.0, watched_until_sec=240.0)
    tiered_tools = ActiveVideoTools(AgentTools(job), t_state, allow_unwatched=True, pause_width=PAUSE_WIDTH)
    p_res = asyncio.run(tiered_tools.pause_at(timestamp=15.0))
    c_res = asyncio.run(tiered_tools.crop_and_zoom(timestamp=15.0, bbox=[0.1, 0.1, 0.5, 0.5]))
    assert not p_res.error and not c_res.error
    assert ("00001500-md.jpg", PAUSE_WIDTH) in grabbed_widths
    assert ("00001500-hd.jpg", DETAIL_WIDTH) in grabbed_widths
    grabbed_widths.clear()

    worker_requests: list[dict] = []
    verifier_requests: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sys_prompt = body["messages"][0]["content"]
        user_blob = json.dumps(body["messages"][1:], ensure_ascii=False)
        if "独立验证与汇总代理" in sys_prompt:
            verifier_requests.append(body)
            return httpx.Response(200, text=text_sse(
                "全片先在 Blender 5.0 打开几何节点 [画面 00:12]，最后导出 FBX 文件 [原声 03:18]。"
            ))
        worker_requests.append(body)
        has_tool_reply = any(m.get("role") == "tool" for m in body["messages"])
        if "你负责的分片：1/2" in user_blob and not has_tool_reply:
            return httpx.Response(200, text=tool_call_sse(
                "p1", "pause_at", {"timestamp": 12.0},
                content="- [全局线索 00:12] 软件版本确认为 Blender 5.0",
            ))
        if "你负责的分片：1/2" in user_blob:
            # Simulate cloud Prefix Cache hit on Round 1 when `tools` stays identical + `tool_choice="none"`
            return httpx.Response(200, text=sse_body(
                {"choices": [{"delta": {"content": "- [画面 00:12] 定格确认打开几何节点编辑器。"}, "finish_reason": "stop"}]},
                {"choices": [], "usage": {"prompt_tokens": 900, "completion_tokens": 24, "prompt_cache_hit_tokens": 760}},
            ))
        return httpx.Response(200, text=text_sse("- [原声 03:18] 完成导出 FBX 模型文件。"))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "test"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "总结整个教程的操作流程", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    assert events[-1]["usage"]["cached"] == 760
    assert ("00001200-md.jpg", PAUSE_WIDTH) in grabbed_widths
    # Inspected pause_at visual auto-promoted to evidence_pool without a `save_evidence` round
    assert events[-1]["agent_state"]["evidence_count"] == 1

    # Shard 1 Round 0 and Round 1 keep byte-for-byte identical `tools` list with `tool_choice="none"` on Round 1
    s1_reqs = [r for r in worker_requests if "你负责的分片：1/2" in json.dumps(r["messages"][1:], ensure_ascii=False)]
    assert len(s1_reqs) == 2
    assert s1_reqs[0].get("tool_choice") is None
    assert s1_reqs[1].get("tool_choice") == "none"
    assert s1_reqs[0]["tools"] == s1_reqs[1]["tools"]

    # Conflict-free @verifier fast-path sends ZERO images and ZERO raw full-video transcript dumps
    assert len(verifier_requests) == 1
    v_blob = json.dumps(verifier_requests[0], ensure_ascii=False)
    assert "image_url" not in v_blob
    assert "全片语音转写时间轴" not in v_blob
    assert "Blender 5.0" in v_blob


def test_swarm_prefilter_skips_irrelevant_shards_and_preserves_silent_shards(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.setenv("SWARM_SHARDS", "4")
    job = make_long_job(tmp_path, duration=360.0, n_slots=24)
    # Shards (~90s each):
    #   Shard 1 (0–90s): rich unrelated speech
    #   Shard 2 (90–180s): rich unrelated speech
    #   Shard 3 (180–270s): silent visual-only demo (< 24 chars text -> MUST NOT be skipped!)
    #   Shard 4 (270–360s): matches localized query "导出 FBX"
    job.transcript = Transcript(status="done", segments=[
        SpeechSeg(15.0, 35.0, "第一部分先讲解软件下载安装、界面主题配色以及基础视图旋转平移快捷键配置"),
        SpeechSeg(110.0, 140.0, "第二部分讲解循环切割工具、倒角修改器参数调节以及环境光遮蔽材质节点连接"),
        SpeechSeg(305.0, 325.0, "最后打开文件菜单选择导出 FBX 模型格式，在右侧面板勾选仅选定物体与应用变换"),
    ])
    job.screentext = ScreenText(status="done", segments=[
        ScreenSeg(20.0, 25.0, "Preferences > Themes", "top"),
        ScreenSeg(120.0, 125.0, "Bevel Segments: 4", "top"),
        ScreenSeg(310.0, 315.0, "Export FBX: Selected Objects", "bottom"),
    ])

    called_shards: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sys_prompt = body["messages"][0]["content"]
        user_blob = json.dumps(body["messages"][1:], ensure_ascii=False)
        if "独立验证与汇总代理" in sys_prompt:
            return httpx.Response(200, text=text_sse("导出 FBX 时勾选了仅选定物体与应用变换 [原声 05:05] [画面文字 05:10]。"))
        for k in range(1, 5):
            if f"你负责的分片：{k}/4" in user_blob:
                called_shards.append(f"{k}/4")
        return httpx.Response(200, text=text_sse("- [原声 05:05] 导出 FBX 勾选仅选定物体与应用变换。"))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "test"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "导出 FBX 格式时右侧勾选了哪两个选项？", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    plan_out = next(e for e in events if e["type"] == "tool_call.output" and e.get("call_id") == "swarm_plan")
    assert plan_out["data"]["active_shards"] == 2
    assert plan_out["data"]["skipped_shards"] == 2
    # Shards 1 & 2 skipped; silent Shard 3 and matching Shard 4 executed!
    assert sorted(called_shards) == ["3/4", "4/4"]


def test_swarm_progress_ignores_vision_subcalls_duplicates_and_skipped_shards():
    """Issue #307: only active shard call_ids count toward completed shard progress."""
    from modules.agent.swarm_run import SwarmShardProgress

    tracker = SwarmShardProgress(
        ["swarm_w1", "swarm_w2", "swarm_w3", "swarm_w4"],
        total_shards=6,
        skipped_shards=2,
    )
    replay_ids = [
        "swarm_w2",
        "swarm_w4",
        "swarm_w1_m0-vision",
        "swarm_w1",
        "swarm_w3_m1-vision",
        "swarm_w3",
    ]
    counts: list[int] = []
    emitted_steps: list[dict] = []
    for cid in replay_ids:
        ev = tracker.observe({"type": "tool_call.completed", "call_id": cid})
        counts.append(tracker.completed)
        if ev is not None:
            emitted_steps.append(ev)

    assert counts == [1, 2, 2, 3, 3, 4]
    assert len(emitted_steps) == 4
    assert all(ev["task_progress"]["completed_shards"] <= 4 for ev in emitted_steps)
    assert emitted_steps[-1]["task_progress"] == {
        "completed_shards": 4,
        "active_shards": 4,
        "skipped_shards": 2,
        "total_shards": 6,
    }
    assert emitted_steps[-1]["coverage_status"] == "pending_consolidation"

    # Duplicate completions and skipped/non-active shard IDs must not increment progress.
    assert tracker.observe({"type": "tool_call.completed", "call_id": "swarm_w1"}) is None
    assert tracker.observe({"type": "tool_call.completed", "call_id": "swarm_w5"}) is None
    assert tracker.observe({"type": "tool_call.completed", "call_id": "swarm_w6"}) is None
    assert tracker.observe({"type": "tool_call.started", "call_id": "swarm_w1"}) is None
    assert tracker.completed == 4


def test_swarm_runtime_progress_keeps_vision_subcalls_visible_without_overcounting(tmp_path: Path, monkeypatch):
    """End-to-end #307 regression: VisionRouter emits swarm_w*_m0-vision sub-calls without inflating shard count."""
    from modules.llm.vision import VisionRouter

    monkeypatch.setenv("AGENT_MODE", "swarm")
    monkeypatch.setenv("SWARM_SHARDS", "2")
    job = make_long_job(tmp_path, duration=200.0, n_slots=12)

    def text_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sys_prompt = body["messages"][0]["content"]
        if "独立验证与汇总代理" in sys_prompt:
            return httpx.Response(200, text=text_sse("全片在 00:15 处有关键演示 [画面 00:15]。"))
        return httpx.Response(200, text=text_sse("- [画面 00:15] 观察到操作界面。"))

    def vision_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=text_sse("画面显示 Blender 几何节点操作界面。"))

    text_client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-chat", "test"),
                             transport=httpx.MockTransport(text_handler))
    vision_client = ChatClient(LLMConfig("https://api.vision.test", "qwen-vl", "test"),
                               transport=httpx.MockTransport(vision_handler))
    router = VisionRouter(text_client, vision_client)
    events = collect(run_agent(job, router, "总结全片的关键步骤", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    # VisionRouter emits real swarm_w1_m0-vision & swarm_w2_m0-vision sub-calls and keeps them visible!
    subcall_completions = sorted(
        e["call_id"] for e in events
        if e["type"] == "tool_call.completed" and str(e.get("call_id", "")).endswith("-vision")
    )
    assert subcall_completions == ["swarm_w1_m0-vision", "swarm_w2_m0-vision"]
    # Shard progress updates count strictly 1/2 -> 2/2 and never count vision sub-calls
    shard_progress_events = [
        e for e in events
        if e["type"] == "progress.update" and "task_progress" in e
    ]
    assert [e["task_progress"]["completed_shards"] for e in shard_progress_events] == [1, 2]
    assert all(e["task_progress"]["active_shards"] == 2 for e in shard_progress_events)
    assert all(e["coverage_status"] == "pending_consolidation" for e in shard_progress_events)

