"""Regression tests for cross-mode token optimizations across `two_stage`, `sequential`, `classic`, and `VisionRouter`."""
from __future__ import annotations

import asyncio
from contextlib import aclosing
import json
from pathlib import Path

import cv2
import httpx
import numpy as np

from modules.tutorials import steps
from modules.agent.active_run import (
    CLOUD_CACHE_VISUAL_WINDOW,
    STAGE2_RICH_MEMORY_FRAMES,
    TransientVisualTurn,
    _detect_conflict,
    evict_transient_frames,
)
from modules.agent.run import CLASSIC_ADAPTIVE_FIRST_PASS, IMPORT_OVERVIEW_PROMPT, run_agent
from modules.agent.state import VideoAgentState
from modules.agent.tools import AgentTools
from modules.frames import FrameJob
from modules.frames.grabber import DETAIL_WIDTH, PAUSE_WIDTH
from modules.llm import ChatClient, LLMConfig, Usage
from modules.llm.vision import VISION_CACHE_FILE, VisionRouter
from modules.screentext import ScreenText
from modules.screentext.merge import Caption as ScreenSeg
from modules.transcript import Transcript
from modules.transcript.asr import Segment as SpeechSeg
from modules.video_source import ResolvedVideo, Stream


def _write_jpg(path: Path, color=(40, 120, 210), size=(360, 640)) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = np.full((size[0], size[1], 3), color, dtype=np.uint8)
    cv2.rectangle(img, (60, 50), (240, 160), (245, 245, 245), -1)
    cv2.imwrite(str(path), img)


def make_video_job(tmp_path: Path, *, duration: float = 12.0, n_slots: int = 16, rich_speech: bool = True) -> FrameJob:
    video = ResolvedVideo(
        "local", "vid_opt", "local://vid_opt", "跨模式省流优化验证教程", duration,
        [Stream(str(tmp_path / "source.mp4"), {}, "local-file")],
        description="验证 two_stage、sequential、classic 与 VisionRouter 落盘共享缓存",
    )
    job = FrameJob("job_opt", video, None, tmp_path / "job", count=n_slots)
    for slot in job.slots:
        slot.status = "ok"
        _write_jpg(job.frame_path(slot.index), color=(25 + (slot.index * 9) % 200, 95, 180))
    if rich_speech:
        job.transcript = Transcript(status="done", segments=[
            SpeechSeg(0.5, 4.0, "第一步在顶部菜单栏打开几何节点工作区，新建修改器堆栈并检查输入网格连接状态"),
            SpeechSeg(4.0, 8.0, "第二步在属性面板添加细分曲面节点，将视图层级调整为二级并观察线框平滑效果"),
            SpeechSeg(8.0, 11.8, "第三步打开文件菜单点击导出 FBX 模型文件，勾选仅选定物体与应用变换完成输出"),
        ])
    else:
        job.transcript = Transcript(status="done", segments=[])
    job.screentext = ScreenText(status="done", segments=[
        ScreenSeg(2.0, 3.5, "Geometry Nodes", "top"),
        ScreenSeg(5.0, 6.5, "Subdivision Level: 2", "top"),
        ScreenSeg(9.5, 11.0, "Export FBX", "bottom"),
    ])
    return job


def sse_body(*chunks) -> str:
    return "".join(f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks) + "data: [DONE]\n\n"


def tool_call_sse(call_id: str, name: str, args: dict, prompt_tokens: int = 200, cached: int = 0) -> str:
    usage = {"prompt_tokens": prompt_tokens, "completion_tokens": 24}
    if cached:
        usage["prompt_cache_hit_tokens"] = cached
    return sse_body(
        {"choices": [{"delta": {}}]},
        {"choices": [{"delta": {
            "tool_calls": [{"index": 0, "id": call_id, "type": "function",
                            "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}],
        }, "finish_reason": "tool_calls"}]},
        {"choices": [], "usage": usage},
    )


def text_sse(text: str, prompt_tokens: int = 220, cached: int = 0) -> str:
    usage = {"prompt_tokens": prompt_tokens, "completion_tokens": 30}
    if cached:
        usage["prompt_cache_hit_tokens"] = cached
    return sse_body(
        {"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]},
        {"choices": [], "usage": usage},
    )


def collect(gen):
    async def _go():
        return [ev async for ev in gen]
    return asyncio.run(_go())


def test_auto_overview_downgrades_two_stage_to_sequential(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "two_stage")
    job = make_video_job(tmp_path, duration=12.0, n_slots=12)
    requests_seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        requests_seen.append(body)
        if len(requests_seen) == 1:
            return httpx.Response(200, text=tool_call_sse("s1", "step_forward", {
                "duration": 12.0,
                "observation": "[画面 00:05] 演示添加细分曲面节点并导出 FBX。",
            }))
        return httpx.Response(200, text=text_sse(
            "【证据摘要】00:02 几何节点，00:05 细分曲面，00:10 导出 FBX。\n"
            "【初版结论】视频依次演示了打开几何节点 [原声 00:01]、添加细分曲面 [画面 00:05] 与导出 FBX [原声 00:09]。"
        ))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "test-key"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, IMPORT_OVERVIEW_PROMPT, web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    started_tools = [e.get("tool_name") for e in events if e["type"] == "tool_call.started"]
    assert "review.stage1_draft" not in started_tools
    assert "review.stage2a_blind" not in started_tools
    assert "review.stage2b_arbitrate" not in started_tools


def test_cloud_active_run_preserves_prefix_cache_and_uses_1280p_pause(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "sequential")
    monkeypatch.setenv("ACTIVE_MAX_ROUNDS", "3")
    job = make_video_job(tmp_path, duration=12.0, n_slots=12)
    grabbed_widths: list[tuple[str, int]] = []

    async def fake_sharp(self_tools, timestamp: float, out: Path, width: int = DETAIL_WIDTH) -> bool:
        grabbed_widths.append((out.name, width))
        _write_jpg(out, size=(720, 1280))
        return True

    monkeypatch.setattr(AgentTools, "sharp", fake_sharp)

    # Verify CLOUD_CACHE_VISUAL_WINDOW keeps up to 6 turns unmutated in mid-history
    state = VideoAgentState(video_id="v1", video_duration=30.0)
    msgs = [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AA"}}]}
            for _ in range(5)]
    turns = [TransientVisualTurn(msg_idx=i, label=f"t{i}", start_sec=float(i), end_sec=float(i + 1), distilled=True)
             for i in range(5)]
    assert evict_transient_frames(msgs, turns, state=state, keep_recent=CLOUD_CACHE_VISUAL_WINDOW) == 0

    requests_seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        requests_seen.append(body)
        if len(requests_seen) == 1:
            return httpx.Response(200, text=tool_call_sse("p1", "pause_at", {"timestamp": 2.0}))
        if len(requests_seen) == 2:
            return httpx.Response(200, text=tool_call_sse("s1", "step_forward", {
                "duration": 4.0,
                "observation": "[画面 00:02] 顶部菜单打开几何节点工作区。",
            }, cached=520))
        if len(requests_seen) == 3:
            return httpx.Response(200, text=tool_call_sse("s2", "step_forward", {
                "duration": 4.0,
                "observation": "[画面 00:05] 属性面板添加细分曲面节点。",
            }, cached=680))
        # 4th call is `STAGE1_WRAPUP_PROMPT` after 3 online rounds complete
        return httpx.Response(200, text=text_sse(
            "【证据摘要】00:02 定格确认菜单。\n【初版结论】在顶部打开几何节点工作区 [画面 00:02]。",
            cached=940,
        ))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "test-key"),
                        transport=httpx.MockTransport(handler))
    events = collect(run_agent(job, client, "第一步在顶部打开了哪个工作区？", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    assert ("00000200-md.jpg", PAUSE_WIDTH) in grabbed_widths
    assert len(requests_seen) == 4
    # Wrapup turn keeps identical `tools` list with `tool_choice="none"` to preserve prefix cache
    assert requests_seen[0]["tools"] == requests_seen[3]["tools"]
    assert requests_seen[3].get("tool_choice") == "none"
    # Earlier visual turns were NOT mutated into eviction placeholder strings within the 6-turn cloud window
    assert all("原图已从上下文释放" not in json.dumps(m, ensure_ascii=False) for m in requests_seen[3]["messages"])
    assert events[-1]["usage"]["cached"] == 520 + 680 + 940


def test_two_stage_confidence_gate_and_local_open_answer_fast_check(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "two_stage")
    job = make_video_job(tmp_path, duration=12.0, n_slots=16)
    calls = 0

    def confident_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            # Initial step covered 00:00–00:04; archive observation in that window and advance to 12.0s
            return httpx.Response(200, text=tool_call_sse("s1", "step_forward", {
                "duration": 8.0,
                "observation": "[画面 00:02] 顶部打开几何节点工作区。",
                "uncertainties": [],
            }))
        return httpx.Response(200, text=text_sse(
            "【证据摘要】00:02 打开几何节点，00:05 细分曲面设为二级。\n"
            "【初版结论】在属性面板添加细分曲面并设为二级 [画面 00:05]。"
        ))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "test-key"),
                        transport=httpx.MockTransport(confident_handler))
    events = collect(run_agent(job, client, "第二步添加了什么修改器节点并设成了几级？", web=False, papers=False))

    assert events[-1]["type"] == "run.completed"
    started_tools = [e.get("tool_name") for e in events if e["type"] == "tool_call.started"]
    assert "review.stage2a_blind" not in started_tools
    s2b_out = next(e for e in events if e["type"] == "tool_call.output" and e.get("call_id") == "stage2b")
    assert s2b_out["data"]["skipped_stage2a"] is True

    # When forced to run Stage 2 (`TWO_STAGE_ALWAYS_REVIEW=1`), verify Stage 2A trims global frames to 8
    # once Stage 1 has >= 2 memory nodes, and `_detect_conflict` resolves open-ended agreement with 0 LLM calls.
    monkeypatch.setenv("TWO_STAGE_ALWAYS_REVIEW", "1")
    monkeypatch.delenv("STAGE2_GLOBAL_FRAMES", raising=False)
    diff_llm_calls = 0
    s2a_image_counts: list[int] = []

    def forced_review_handler(request: httpx.Request) -> httpx.Response:
        nonlocal diff_llm_calls
        body = json.loads(request.content)
        sys_text = body["messages"][0]["content"]
        if "Stage 2B Diff Detector" in sys_text:
            diff_llm_calls += 1
            return httpx.Response(200, text=text_sse('{"agree": true, "start_sec": 0, "end_sec": 0}'))
        if "Stage 2A Holistic Reviewer" in sys_text:
            imgs = [p for p in body["messages"][-1]["content"] if isinstance(p, dict) and p.get("type") == "image_url"]
            s2a_image_counts.append(len(imgs))
            return httpx.Response(200, text=text_sse(
                "【证据摘要】00:05 细分曲面二级。\n【初版结论】第二步添加细分曲面节点并将层级调为二级 [画面 00:05]。"
            ))
        tool_msgs = [m for m in body["messages"] if m.get("role") == "tool"]
        if len(tool_msgs) == 0:
            return httpx.Response(200, text=tool_call_sse("m1", "step_forward", {
                "duration": 4.0,
                "observation": "[画面 00:02] 打开几何节点工作区。",
            }))
        if len(tool_msgs) == 1:
            return httpx.Response(200, text=tool_call_sse("m2", "step_forward", {
                "duration": 4.0,
                "observation": "[画面 00:05] 添加细分曲面节点并将层级调为二级。",
            }))
        return httpx.Response(200, text=text_sse(
            "【证据摘要】00:05 细分曲面二级。\n【初版结论】第二步在属性面板添加细分曲面节点并设为二级 [画面 00:05]。"
        ))

    client2 = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "test-key"),
                         transport=httpx.MockTransport(forced_review_handler))
    events2 = collect(run_agent(job, client2, "第二步添加了什么修改器节点并设成了几级？", web=False, papers=False))
    assert events2[-1]["type"] == "run.completed"
    assert s2a_image_counts == [STAGE2_RICH_MEMORY_FRAMES]
    assert diff_llm_calls == 0

    # Negative check: negation disagreement MUST still invoke the LLM Diff Detector
    neg_state = VideoAgentState(video_id="v_neg", video_duration=12.0)
    neg_state.stage1_draft_answer = "第二步添加了细分曲面节点 [画面 00:05]。"
    neg_state.stage2_blind_answer = "第二步并没有添加细分曲面节点 [画面 00:05]。"
    diff_res = asyncio.run(_detect_conflict(client2, "是否添加了细分曲面？", neg_state))
    assert diff_llm_calls == 1
    assert diff_res["agree"] is True


def test_vision_router_disk_cache_reuses_descriptions_across_instances_and_steps(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "classic")
    monkeypatch.setenv("LLM_TOOLS", "off")
    job = make_video_job(tmp_path, duration=12.0, n_slots=4, rich_speech=False)
    job.screentext = ScreenText(status="done", segments=[])

    vision_calls = 0

    def vision_handler(request: httpx.Request) -> httpx.Response:
        nonlocal vision_calls
        vision_calls += 1
        body = json.loads(request.content)
        n_imgs = sum(
            1 for part in body["messages"][0]["content"]
            if isinstance(part, dict) and part.get("type") == "image_url"
        )
        arr = [f"第 {i + 1} 张关键帧可见几何节点界面与细分参数" for i in range(n_imgs)]
        return httpx.Response(200, text=text_sse(json.dumps(arr, ensure_ascii=False)))

    def text_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=text_sse("画面展示了几何节点界面 [画面 00:03]。"))

    v_cfg = LLMConfig("https://api.deepseek.com", "qwen-vl-test", "test-key")
    t_cfg = LLMConfig("https://api.deepseek.com", "deepseek-text", "test-key")

    router1 = VisionRouter(
        ChatClient(t_cfg, transport=httpx.MockTransport(text_handler)),
        ChatClient(v_cfg, transport=httpx.MockTransport(vision_handler)),
    )
    ev1 = collect(run_agent(job, router1, "画面里展示了什么界面？", web=False, papers=False))
    assert ev1[-1]["type"] == "run.completed"
    first_vision_calls = vision_calls
    assert first_vision_calls >= 1
    cache_file = job.root / VISION_CACHE_FILE
    assert cache_file.is_file()

    # Brand-new VisionRouter instance (simulating a second chat turn or notes/steps task) hits disk cache -> 0 vision calls!
    router2 = VisionRouter(
        ChatClient(t_cfg, transport=httpx.MockTransport(text_handler)),
        ChatClient(v_cfg, transport=httpx.MockTransport(vision_handler)),
    )
    ev2 = collect(run_agent(job, router2, "再确认一下画面里的参数是什么？", web=False, papers=False))
    assert ev2[-1]["type"] == "run.completed"
    assert vision_calls == first_vision_calls

    # Visual fallback `steps.build` using a 3rd fresh VisionRouter also reuses `<job.root>/vision_cache.json`
    def step_text_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=text_sse("类型|操作\n1.5|打开「几何节点」面板|检查参数"))

    router3 = VisionRouter(
        ChatClient(t_cfg, transport=httpx.MockTransport(step_text_handler)),
        ChatClient(v_cfg, transport=httpx.MockTransport(vision_handler)),
    )

    async def complete_steps(msgs):
        async with aclosing(router3.stream(msgs, Usage(), max_tokens=800)) as s:
            return "".join([d async for d in s])

    step_rec = asyncio.run(steps.build(job, complete_steps, visual=True))
    assert step_rec["status"] == "done"
    assert vision_calls == first_vision_calls


def test_classic_adaptive_first_pass_cap_preserves_detail_and_silent_videos(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("AGENT_MODE", "classic")
    monkeypatch.delenv("LLM_MAX_IMAGES", raising=False)
    monkeypatch.setenv("LLM_TOOLS", "on")
    monkeypatch.setenv("LLM_MAX_TOOL_ROUNDS", "4")

    # 1. Speech-rich (>= 240 chars) non-DETAIL whole-video classic query caps first-pass frames at 20
    rich_job = make_video_job(tmp_path / "rich", duration=120.0, n_slots=48, rich_speech=True)
    speech_blob = "".join(s.text for s in rich_job.transcript.segments)
    while len(speech_blob) < 260:
        rich_job.transcript.segments.append(
            SpeechSeg(20.0, 30.0, "补充详细语音讲解：在右侧修改器面板确认细分曲面等级并应用修改器。")
        )
        speech_blob = "".join(s.text for s in rich_job.transcript.segments)

    seen_reqs: list[dict] = []

    def rich_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen_reqs.append(body)
        if len(seen_reqs) == 1:
            return httpx.Response(200, text=tool_call_sse("t1", "read_transcript", {"start": "00:00", "end": "00:12"}))
        return httpx.Response(200, text=text_sse("教程先打开几何节点 [原声 00:01]，再导出 FBX [原声 00:09]。", cached=880))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "qwen-vl-max", "test-key"),
                        transport=httpx.MockTransport(rich_handler))
    events = collect(run_agent(rich_job, client, "导出 FBX 格式时右侧勾选了哪两个选项？", web=False, papers=False))
    assert events[-1]["type"] == "run.completed"
    frames_in = next(e for e in events if e["type"] == "tool_call.input" and e.get("call_id") == "frames")
    assert frames_in["input"]["params"]["limit"] == CLASSIC_ADAPTIVE_FIRST_PASS
    assert len(seen_reqs) == 2
    assert seen_reqs[0]["tools"] == seen_reqs[1]["tools"]

    # 2. Explicit DETAIL request ("逐帧...") keeps full 64-frame budget even on speech-rich videos
    detail_events = collect(run_agent(rich_job, client, "逐帧总结视频内容", web=False, papers=False))
    detail_frames_in = next(e for e in detail_events if e["type"] == "tool_call.input" and e.get("call_id") == "frames")
    assert detail_frames_in["input"]["params"]["limit"] == 64

    # 3. Silent video (< 240 chars speech) preserves full 64-frame budget so pure-visual tutorials lose zero coverage
    silent_job = make_video_job(tmp_path / "silent", duration=120.0, n_slots=48, rich_speech=False)
    silent_client = ChatClient(
        LLMConfig("https://api.deepseek.com", "qwen-vl-max", "test-key"),
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, text=text_sse("纯画面演示 [画面 00:10]。"))),
    )
    silent_events = collect(run_agent(silent_job, silent_client, "这里展示了什么？", web=False, papers=False))
    silent_frames_in = next(e for e in silent_events if e["type"] == "tool_call.input" and e.get("call_id") == "frames")
    assert silent_frames_in["input"]["params"]["limit"] == 64
