import asyncio
import json
from contextlib import aclosing

import httpx
import pytest

from modules.agent.run import run_agent
from modules.agent.tools import AgentTools, ToolResult, parse_time
from modules.frames import FrameJob, GrabResult
from modules.llm import ChatClient, LLMConfig
from modules.transcript import Segment, Transcript
from modules.video_source import ResolveError, ResolvedVideo, Stream
from modules.video_source.base import Comment, CommentPage

pytestmark = pytest.mark.usefixtures("classic_video_mode")


def video(streams=("https://v",)):
    return ResolvedVideo("bilibili", "BV1", "https://www.bilibili.com/video/BV1", "标题", 600.0,
                         [Stream(u, {}, f"s{i}") for i, u in enumerate(streams)])


class Resolver:
    def __init__(self, fail=False):
        self.fail, self.calls = fail, 0

    async def refresh(self, v):
        self.calls += 1
        if self.fail:
            raise ResolveError("local_file", "已删除")
        return video(("https://fresh",))


def make_job(tmp_path, v=None, resolver=None, statuses=("ok",) * 4):
    job = FrameJob("j", v or video(), resolver or Resolver(), tmp_path / "j", count=len(statuses))
    for slot, status in zip(job.slots, statuses):
        slot.status = status
        if status == "ok":
            job.frame_path(slot.index).write_bytes(b"jpg")
    job.transcript = Transcript("done", "", [Segment(10, 14, "今天聊体重"), Segment(250, 255, "体重保持在120斤以下"),
                                             Segment(400, 404, "我们来化眼妆")])
    return job


def grabber(ok_urls):
    calls = []

    async def grab(stream, t, out):
        calls.append((stream.url, t))
        if stream.url in ok_urls:
            out.write_bytes(b"jpg")
            return GrabResult(True)
        return GrabResult(False, "forbidden")
    grab.calls = calls
    return grab


def test_parse_time():
    assert parse_time(75) == 75 and parse_time("01:15") == 75 and parse_time("1:00:00") == 3600 and parse_time("x") is None


def test_search_and_read_transcript(tmp_path):
    tools = AgentTools(make_job(tmp_path))
    hits = asyncio.run(tools.run("search_transcript", {"query": "体重"}))
    assert hits.text.splitlines() == ["[00:10] 今天聊体重", "[04:10] 体重保持在120斤以下"] and hits.count == 2
    assert "没有找到" in asyncio.run(tools.run("search_transcript", {"query": "直播"})).text
    read = asyncio.run(tools.run("read_transcript", {"start": "04:00", "end": "07:00"}))
    assert read.count == 2 and read.text.startswith("[04:10]")
    assert asyncio.run(tools.run("nope", {})).error


def test_view_frames_grabs_then_refreshes_expired_addresses(tmp_path):
    job = make_job(tmp_path)
    grab = grabber({"https://fresh"})
    result = asyncio.run(AgentTools(job, grab=grab).run("view_frames", {"start": "02:00", "end": "03:00", "count": 3}))
    assert result.count == 3 and [label for label, _ in result.images] == ["画面 · 02:10.00", "画面 · 02:30.00", "画面 · 02:50.00"]
    assert job.resolver.calls == 1 and all(p.is_file() for _, p in result.images)
    # the timeline shows these frames too: exact seconds and where to fetch each one
    assert result.data["secs"] == [130.0, 150.0, 170.0]
    assert result.data["frames"] == [f"/api/link-jobs/{job.id}/extra/{p.name}" for _, p in result.images]


def test_view_frames_falls_back_to_sampled_frames(tmp_path):
    # An upload whose source was deleted: refresh fails, so the frames already sampled in range are used.
    job = make_job(tmp_path, video(streams=()), Resolver(fail=True))
    result = asyncio.run(AgentTools(job, grab=grabber(set())).run("view_frames", {"start": 0, "end": 200}))
    assert "已有的关键帧" in result.text and [label for label, _ in result.images] == ["画面 · 01:15.00"]
    assert "frames" not in result.data  # keyframes are on the timeline already


def sse(*chunks):
    return "".join(f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks) + "data: [DONE]\n\n"


def test_loop_runs_tool_and_answers(tmp_path):
    requests = []

    def handler(request):
        body = json.loads(request.content)
        requests.append(body)
        if len(requests) == 1:  # first round: ask for a transcript search, arguments split across chunks
            return httpx.Response(200, text=sse(
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "search_transcript", "arguments": "{\"query\""}}]}}]},
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": ": \"体重\"}"}}]}, "finish_reason": "tool_calls"}]},
                {"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}))
        return httpx.Response(200, text=sse(
            {"choices": [{"delta": {"content": "在 [04:10] 她说体重保持在120斤以下。"}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 150, "completion_tokens": 20}}))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "k"), transport=httpx.MockTransport(handler))

    async def go():
        return [e async for e in run_agent(make_job(tmp_path), client, "她什么时候提到体重？")]
    events = asyncio.run(go())

    assert "tools" in requests[0] and requests[0]["tools"][0]["function"]["name"] == "search_transcript"
    second = requests[1]["messages"]
    assert second[-2]["role"] == "assistant" and second[-2]["tool_calls"][0]["function"]["name"] == "search_transcript"
    assert second[-1] == {"role": "tool", "tool_call_id": "c1", "name": "search_transcript",
                          "content": "[00:10] 今天聊体重\n[04:10] 体重保持在120斤以下"}
    names = [e["tool_name"] for e in events if e["type"] == "tool_call.started"]
    assert names == ["frames.select", "transcript.read", "decision.intent", "decision.research_intent", "vision.deepseek-flash",
                     "transcript.search", "vision.deepseek-flash"]
    assert "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta") == "在 [04:10] 她说体重保持在120斤以下。"
    assert events[-1]["type"] == "run.completed" and "调用工具 1 次" in events[-1]["summary"] and "输入 250" in events[-1]["summary"]


def client_with_tools(calls, requests):
    def handler(request):
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            tool_calls = [
                {"index": i, "id": f"call-{i}", "type": "function",
                 "function": {"name": name, "arguments": json.dumps(args)}}
                for i, (name, args) in enumerate(calls)
            ]
            return httpx.Response(200, text=sse(
                {"choices": [{"delta": {"tool_calls": tool_calls}, "finish_reason": "tool_calls"}]},
            ))
        return httpx.Response(200, text=sse(
            {"choices": [{"delta": {"content": "整理完毕"}, "finish_reason": "stop"}]},
        ))

    return ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "k"),
                      transport=httpx.MockTransport(handler))


def test_tool_round_reads_comment_pages_in_order(tmp_path):
    cursors = []

    class CommentsResolver(Resolver):
        audience = ("comments",)

        async def comments(self, video, sort, cursor):
            cursors.append(cursor)
            await asyncio.sleep(0)
            if cursor is None:
                return CommentPage([Comment("观众", "第一页内容")], 2, "p2")
            return CommentPage([Comment("观众", "第二页内容")], 2, None)

    job = make_job(tmp_path, resolver=CommentsResolver())
    requests = []
    client = client_with_tools([("read_comments", {"page": 1}), ("read_comments", {"page": 2})], requests)

    async def scenario():
        return [event async for event in run_agent(job, client, "读评论", web=False, papers=False)]

    events = asyncio.run(scenario())
    assert events[-1]["type"] == "run.completed"
    assert cursors == [None, "p2"]
    results = [m["content"] for m in requests[1]["messages"] if m["role"] == "tool"]
    assert "第一页内容" in results[0]
    assert "第二页内容" in results[1]


def test_tool_round_reuses_overlapping_frame_reads(tmp_path, monkeypatch):
    frame_targets = []

    async def grab(stream, timestamp, out):
        frame_targets.append(out)
        await asyncio.sleep(0)
        out.write_bytes(b"jpg")
        return GrabResult(True)

    monkeypatch.setattr("modules.agent.tools.grab_frame", grab)
    requests = []
    args = {"start": 24, "end": 24, "count": 1}
    client = client_with_tools([("view_frames", args), ("view_frames", args)], requests)
    job = make_job(tmp_path)

    async def scenario():
        return [event async for event in run_agent(job, client, "比较画面", web=False, papers=False)]

    events = asyncio.run(scenario())
    assert events[-1]["type"] == "run.completed"
    assert len(frame_targets) == 1
    observed = [event for event in events if event["type"] == "tool_call.output"
                and event["call_id"] in {"tool1", "tool2"}]
    assert [event["exit_code"] for event in observed] == [0, 0]
    assert observed[0]["data"]["frames"] == observed[1]["data"]["frames"]


@pytest.mark.parametrize("cancel", [True, False])
def test_independent_tools_stream_as_ready_and_keep_model_order(tmp_path, monkeypatch, cancel):
    requests = []
    client = client_with_tools([("search_transcript", {"query": "slow"}),
                                ("read_transcript", {})], requests)
    job = make_job(tmp_path)

    async def scenario():
        started, release, closed = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def run(self, name, args):
            if name == "read_transcript":
                await started.wait()
                return ToolResult("较快的结果", "已完成")
            started.set()
            try:
                await release.wait()
                return ToolResult("较慢的结果", "已完成")
            finally:
                closed.set()

        monkeypatch.setattr(AgentTools, "run", run)
        seen = []
        async with aclosing(run_agent(job, client, "视频说了什么", web=False, papers=False)) as events:
            async for event in events:
                if event["type"] == "tool_call.output" and event["call_id"] in {"tool1", "tool2"}:
                    seen.append(event["call_id"])
                    if event["call_id"] == "tool2":
                        if cancel:
                            break
                        release.set()
        assert closed.is_set()
        assert seen == (["tool2"] if cancel else ["tool2", "tool1"])

    asyncio.run(asyncio.wait_for(scenario(), timeout=6))
    if not cancel:
        results = [m["tool_call_id"] for m in requests[1]["messages"] if m["role"] == "tool"]
        assert results == ["call-0", "call-1"]


def test_last_round_has_no_tools(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_MAX_TOOL_ROUNDS", "1")
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            return httpx.Response(200, text=sse({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {
                "name": "view_frames", "arguments": "{\"start\": \"02:00\", \"end\": \"03:00\", \"count\": 2}"}}]}}]}))
        return httpx.Response(200, text=sse({"choices": [{"delta": {"content": "好的"}, "finish_reason": "stop"}]}))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "k"), transport=httpx.MockTransport(handler))
    job = make_job(tmp_path)
    import modules.agent.tools as tools_module
    monkeypatch.setattr(tools_module, "grab_frame", grabber({"https://v"}))

    async def go():
        return [e async for e in run_agent(job, client, "q")]
    events = asyncio.run(go())
    assert len(requests) == 2 and "tools" not in requests[1]
    # the frames it asked for, then the reminder that no tools are left: answer in words
    images = [p for p in requests[1]["messages"][-2]["content"] if p["type"] == "image_url"]
    assert len(images) == 2 and events[-1]["type"] == "run.completed"
    assert requests[1]["messages"][-1]["content"].startswith("工具调用次数已经用完")


def test_asked_ranges():
    from modules.agent.run import asked_ranges
    assert asked_ranges("06:10 到 06:40 她在画什么") == [("06:10", "06:40")]
    assert asked_ranges("1:02:03-1:02:30 和 05:30 时") == [("1:02:03", "1:02:30"), ("320.0", "340.0")]
    assert asked_ranges("她提到了 MBTI 吗") == []


def test_narration_before_tools_stays_out_of_the_answer(tmp_path):
    requests = []

    def handler(request):
        requests.append(1)
        if len(requests) == 1:
            return httpx.Response(200, text=sse(
                {"choices": [{"delta": {"content": "我来查一下转写。"}}]},
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "search_transcript", "arguments": "{\"query\": \"体重\"}"}}]}}]}))
        return httpx.Response(200, text=sse({"choices": [{"delta": {"content": "在 [04:10]。"}, "finish_reason": "stop"}]}))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "k"), transport=httpx.MockTransport(handler))

    async def go():
        return [e async for e in run_agent(make_job(tmp_path), client, "q")]
    events = asyncio.run(go())
    assert "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta") == "在 [04:10]。"
    assert any(e["type"] == "progress.update" and e["step"] == "我来查一下转写。" for e in events)


def test_research_question_cannot_skip_the_lookup(tmp_path, monkeypatch):
    import modules.agent.web as web_module

    async def fake_search(query, limit=6):
        return [web_module.SearchResult("CMAJ 2012", "https://cmaj.ca/x", "85 drugs")]
    monkeypatch.setattr(web_module, "search", fake_search)
    requests = []

    def handler(request):
        body = json.loads(request.content)
        requests.append(body)
        if len(requests) == 1:  # answers from memory, claiming to have searched
            return httpx.Response(200, text=sse({"choices": [{"delta": {"content": "我查了资料，" * 20}, "finish_reason": "stop"}]}))
        if len(requests) == 2:
            return httpx.Response(200, text=sse({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {
                "name": "web_search", "arguments": "{\"query\": \"grapefruit 85 drugs\"}"}}]}}]}))
        return httpx.Response(200, text=sse({"choices": [{"delta": {"content": "出处是 CMAJ 2012（https://cmaj.ca/x）。"}, "finish_reason": "stop"}]}))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "k"), transport=httpx.MockTransport(handler))

    async def go():
        return [e async for e in run_agent(make_job(tmp_path), client, "85 种药物这个说法可靠吗？帮我上网核实一下")]
    events = asyncio.run(go())
    answer = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert answer == "出处是 CMAJ 2012（https://cmaj.ca/x）。"  # the unresearched first answer never reached the user
    assert requests[1]["messages"][-1]["content"].startswith("你还没有调用")
    assert any(e["type"] == "tool_call.started" and e["tool_name"] == "web.search" for e in events)


def test_tool_markup_written_out_in_the_final_round_is_not_shown_and_asked_again(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_MAX_TOOL_ROUNDS", "0")
    requests = []
    leak = "<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name=\"fetch_page\">\n<｜｜DSML｜｜ parameter name=\"url\">https://x</｜｜DSML｜｜ parameter>"

    def handler(request):
        requests.append(json.loads(request.content))
        text = leak if len(requests) == 1 else "视频在 01:24 点了「报表布局」。"
        return httpx.Response(200, text=sse({"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]}))

    client = ChatClient(LLMConfig("https://api.deepseek.com", "deepseek-flash", "k"), transport=httpx.MockTransport(handler))

    async def go():
        return [e async for e in run_agent(make_job(tmp_path), client, "q")]
    events = asyncio.run(go())
    answer = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert "DSML" not in answer and answer == "视频在 01:24 点了「报表布局」。"
    assert len(requests) == 2 and requests[1]["messages"][-1]["content"].startswith("工具调用次数已经用完")


def test_sharp_reads_at_once_share_one_refresh(tmp_path, monkeypatch):
    # Step pictures are read four at a time; on a restored session every address has expired. Before, the
    # first read refreshed and the other three gave up (live: 1 of 42 pictures).
    class Slow(Resolver):
        async def refresh(self, v):
            await asyncio.sleep(0.02)
            return await super().refresh(v)

    job = make_job(tmp_path, resolver=Slow())
    grab = grabber({"https://fresh"})

    async def grab_frame(stream, t, out, width=640):
        return await grab(stream, t, out)
    monkeypatch.setattr("modules.agent.tools.grab_frame", grab_frame)
    tools = AgentTools(job)

    async def go():
        return await asyncio.gather(*(tools.sharp(t, tmp_path / f"{t}.jpg", 1600) for t in (5, 9, 13, 17)))
    assert asyncio.run(go()) == [True] * 4 and job.resolver.calls == 1


def test_natural_chinese_questions_retrieve_without_ocr_and_apply_6s_nms(tmp_path):
    from modules.agent.active_tools import ActiveVideoTools
    from modules.agent.state import VideoAgentState
    from modules.screentext import ScreenText

    base_vid = video()
    v = ResolvedVideo("local", "BV213", "local://BV213", "综合建模与表格教程", 900.0, base_vid.streams)
    job = make_job(tmp_path, v=v)
    job.screentext = ScreenText(status="disabled", segments=[])

    segs = [
        Segment(12.0, 18.0, "大家好欢迎来到本期的完整项目实战课程，今天我们会串讲几个常见软件高频技巧。"),
        Segment(48.0, 53.0, "第一步我们先在文件菜单把外部参考的 FBX 模型导入进来，放到世界坐标原点。"),
        Segment(142.0, 148.0, "选中透视区域后点设计选项卡的报表布局，选择以表格形式显示这个数据透视表。"),
        Segment(318.0, 323.5, "切到遮罩属性面板，我们把这里的蒙版羽化半径往上拖到十五像素让边缘柔和过渡。"),
        Segment(512.0, 518.0, "接着先选中下方的底座网格，添加布尔修改器切到差集模式就能在底部挖出定位凹槽。"),
        Segment(780.0, 782.0, "全部检查好之后准备最后导出 FBX 模型。"),
        Segment(782.4, 785.2, "最后点文件导出 FBX 模型，在右侧面板把仅选定的物体和应用变换这两个选项勾上。"),
        Segment(785.4, 787.0, "勾好右侧面板这两个导出选项就可以点确定了。"),
        Segment(845.0, 850.0, "如果你要单独导出碰撞体 FBX 模型，右侧面板同样勾选仅选定的物体即可。"),
    ]
    for idx in range(25):
        t0 = 560.0 + idx * 8.0
        segs.append(Segment(t0, t0 + 5.5, f"第{idx + 1}段常规过渡讲解：调整视图角度并检查布线均匀度与法线朝向。"))
    segs.sort(key=lambda s: s.start)
    job.transcript = Transcript("done", "", segs)

    classic_tools = AgentTools(job)
    active_state = VideoAgentState(video_id=job.id, video_duration=900.0)
    active_tools = ActiveVideoTools(classic_tools, active_state, allow_unwatched=False)

    cases = [
        ("视频里第几秒把数据透视表改成了表格形式？", 142.0),
        ("他在哪里调了羽化半径的参数？", 318.0),
        ("怎么给底座做布尔差集挖出凹槽的？", 512.0),
        ("最后导出 FBX 模型的时候右侧面板勾选了哪两个选项？", 782.4),
    ]
    results_by_q = {}
    scouts_by_q = {}
    for question, expected_sec in cases:
        res = asyncio.run(classic_tools.run("search_transcript", {"query": question}))
        assert res.count >= 1, f"search_transcript returned empty for: {question}"
        top3_hits = sorted(res.data["hits"], key=lambda h: -h["score"])[:3]
        assert any(abs(h["t"] - expected_sec) <= 3.0 for h in top3_hits), (question, top3_hits)
        results_by_q[question] = res

        scout = asyncio.run(active_tools.scout_timeline(query=question, top_k=5))
        assert scout.count >= 1, f"scout_timeline returned empty for: {question}"
        cands = scout.data["candidates"]
        top3_cands = sorted(cands, key=lambda c: -c["score"])[:3]
        assert any(c["start"] - 1.0 <= expected_sec <= c["end"] + 1.0 for c in top3_cands), (question, top3_cands)
        scouts_by_q[question] = scout

    fbx_q = "最后导出 FBX 模型的时候右侧面板勾选了哪两个选项？"
    fbx_hits = results_by_q[fbx_q].data["hits"]
    burst_hits = [h for h in fbx_hits if 778.0 <= h["t"] <= 789.0]
    assert len(burst_hits) == 1 and burst_hits[0]["t"] == 782.4
    assert any(abs(h["t"] - 845.0) <= 1.0 for h in fbx_hits)
    ranked_fbx = sorted(fbx_hits, key=lambda h: -h["score"])
    assert {h["t"] for h in ranked_fbx[:2]} == {782.4, 845.0}
    import_hit = next((h for h in fbx_hits if h["t"] == 48.0), None)
    if import_hit is not None:
        assert burst_hits[0]["score"] > import_hit["score"] * 2.0

    fbx_cands = scouts_by_q[fbx_q].data["candidates"]
    burst_clusters = [c for c in fbx_cands if 778.0 <= c["start"] <= 789.0]
    assert len(burst_clusters) == 1
    assert len(burst_clusters[0]["snippets"]) >= 2
    assert any(abs(c["start"] - 845.0) <= 1.0 for c in fbx_cands)


def test_view_frames_single_pass_960p_default_6_and_point_window(tmp_path, monkeypatch):
    from modules.agent import tools as tools_module
    from modules.frames import replay as slowmo

    v = ResolvedVideo("local", "BV214", "local://BV214", "Excel 数据透视表教程", 2481.0,
                      [Stream("local://stream214", {}, "s0", 1080)])
    job = make_job(tmp_path, v=v)

    clip_calls = []
    single_frame_calls = []

    async def fake_grab_clip(stream, p, folder, timeout=45):
        clip_calls.append((stream.url, p.start, p.end, p.count, p.width, round(p.fps, 3)))
        folder.mkdir(parents=True, exist_ok=True)
        for idx in range(1, p.count + 1):
            (folder / f"{idx:02d}.jpg").write_bytes(f"jpg-{idx}".encode())
        return GrabResult(True)

    async def fail_if_per_frame_seek(stream, t, out, width=640):
        single_frame_calls.append((t, width))
        out.write_bytes(b"fallback")
        return GrabResult(True)

    monkeypatch.setattr(slowmo, "grab_clip", fake_grab_clip)
    monkeypatch.setattr(tools_module, "grab_frame", fail_if_per_frame_seek)
    monkeypatch.setattr(tools_module, "_DEFAULT_GRAB_FRAME", fail_if_per_frame_seek)

    tools = AgentTools(job)
    res = asyncio.run(tools.run("view_frames", {"start": "10:00", "end": "10:12"}))
    assert res.count == 6 and not res.error
    assert len(clip_calls) == 1 and single_frame_calls == []
    _, p_start, p_end, p_count, p_width, _ = clip_calls[0]
    assert p_count == 6 and p_width == 960
    assert p_start == pytest.approx(601.0, abs=0.05) and p_end == pytest.approx(611.0, abs=0.05)
    assert res.data["width"] == 960
    assert res.data["secs"] == sorted(res.data["secs"])
    assert [lbl for lbl, _ in res.images] == [
        "画面 · 10:01.00",
        "画面 · 10:03.00",
        "画面 · 10:05.00",
        "画面 · 10:07.00",
        "画面 · 10:09.00",
        "画面 · 10:11.00",
    ]

    # Single-point view_frames (start == end) auto-expands to ±5.0s window at max 8 frames
    clip_calls.clear()
    point_res = asyncio.run(tools.run("view_frames", {"start": "20:00", "end": "20:00", "count": 12}))
    assert point_res.count == 8 and len(clip_calls) == 1 and single_frame_calls == []
    assert point_res.data["start"] == 1195.0 and point_res.data["end"] == 1205.0
    assert point_res.data["secs"] == sorted(point_res.data["secs"])


def test_out_of_order_multi_tool_frames_are_sorted_chronologically_for_vlm(tmp_path, monkeypatch):
    from modules.agent import tools as tools_module

    base_v = video()
    job = make_job(tmp_path, v=base_v)
    monkeypatch.setattr(tools_module, "grab_frame", grabber({base_v.streams[0].url}))
    requests = []
    client = client_with_tools(
        [
            ("view_frames", {"start": "06:10", "end": "06:20", "count": 1}),
            ("view_frames", {"start": "01:10", "end": "01:20", "count": 1}),
        ],
        requests,
    )

    async def scenario():
        return [ev async for ev in run_agent(job, client, "对比这两处画面差异", web=False, papers=False)]

    events = asyncio.run(scenario())
    assert events[-1]["type"] == "run.completed"
    vlm_img_msg = next(
        m for m in reversed(requests[1]["messages"])
        if m["role"] == "user" and isinstance(m["content"], list)
        and any(p.get("type") == "image_url" for p in m["content"])
    )
    labels = [p["text"] for p in vlm_img_msg["content"] if p.get("type") == "text"]
    assert labels == ["画面 · 01:15.00", "画面 · 06:15.00"]


def test_sort_timed_images_and_prompt_drift_cleanup(tmp_path):
    from pathlib import Path
    from modules.agent import active_run, active_tools, run as run_mod, tools as tools_mod
    from modules.agent.state import VideoAgentState
    from modules.chapters import save as save_chapters
    from modules.screentext import ScreenText

    raw_imgs = [
        ("画面 · 06:20.00", Path("/tmp/f3.jpg")),
        ("画面 · 06:10.00", Path("/tmp/f2.jpg")),
        ("运动热力图", Path("/tmp/heat.jpg")),
        ("画面 · 01:15.50", Path("/tmp/f1.jpg")),
    ]
    ordered = tools_mod.sort_timed_images(raw_imgs)
    assert [lbl for lbl, _ in ordered] == [
        "画面 · 01:15.50",
        "画面 · 06:10.00",
        "画面 · 06:20.00",
        "运动热力图",
    ]

    for d in tools_mod.DEFINITIONS:
        desc = d["function"]["description"]
        assert "拼成一张网格图" not in desc and "拼成网格" not in desc
    full_guide = run_mod.build_tool_guide({d["function"]["name"] for d in tools_mod.definitions()}, 4)
    assert "拼成网格" not in full_guide and "网格图" not in full_guide

    # Non-Blender job without chapters and with INSTRUMENTS=off & OCR unavailable prunes dead schemas/prompts
    plain_v = ResolvedVideo("local", "BV_PLAIN", "local://plain", "Excel 报表透视教程", 600.0,
                            [Stream("local://s", {}, "s0", 720)])
    plain_job = make_job(tmp_path / "plain", v=plain_v)
    plain_job.transcript = Transcript("done", "", [])
    plain_job.screentext = ScreenText(status="disabled", segments=[])

    orig_inst = tools_mod.instruments_enabled
    from modules.screentext import ocr as ocr_mod
    orig_ocr = ocr_mod.available
    try:
        tools_mod.instruments_enabled = lambda: False
        ocr_mod.available = lambda: False

        classic_allowed = run_mod.allowed_tools(plain_job, web=False, papers=False, audience=())
        classic_names = {d["function"]["name"] for d in classic_allowed}
        assert "lookup_software" not in classic_names
        assert "read_chapters" not in classic_names
        assert "read_transcript" not in classic_names
        assert "measure_motion" not in classic_names
        assert {"search_transcript", "view_frames", "replay"} <= classic_names

        guide = run_mod.build_tool_guide(classic_names, 4)
        for omitted in ("lookup_software", "read_chapters", "read_transcript", "measure_motion", "web_search", "browse", "search_papers"):
            assert omitted not in guide

        st = VideoAgentState(video_id=plain_job.id, video_duration=600.0)
        av_tools = active_tools.ActiveVideoTools(AgentTools(plain_job), st)
        seq_defs = av_tools.definitions(include_transcript_search=True, include_web=False, papers=False, audience=())
        seq_names = {d["function"]["name"] for d in seq_defs}
        assert "run_perception_calibration" not in seq_names
        assert "lookup_software" not in seq_names
        assert "read_chapters" not in seq_names
        seq_prompt = active_run.build_online_system_prompt(seq_names, instruments_on=False)
        assert "run_perception_calibration" not in seq_prompt
        assert "lookup_software" not in seq_prompt

        # Blender job with generated chapters retains lookup_software and read_chapters
        from modules.chapters import Chapter

        blender_v = ResolvedVideo("local", "BV_BL", "local://bl", "Blender 几何节点入门", 600.0,
                                  [Stream("local://s", {}, "s0", 720)])
        blender_job = make_job(tmp_path / "bl", v=blender_v)
        save_chapters(blender_job.root, "done", [Chapter(0, 300, "节点基础", "添加几何节点")])
        bl_names = {d["function"]["name"] for d in run_mod.allowed_tools(blender_job, web=False, papers=False, audience=())}
        assert {"lookup_software", "read_chapters", "read_transcript"} <= bl_names
        bl_seq = active_tools.ActiveVideoTools(AgentTools(blender_job), st).definitions(
            include_transcript_search=True, include_web=False, papers=False, audience=()
        )
        assert {"lookup_software", "read_chapters"} <= {d["function"]["name"] for d in bl_seq}
    finally:
        tools_mod.instruments_enabled = orig_inst
        ocr_mod.available = orig_ocr
