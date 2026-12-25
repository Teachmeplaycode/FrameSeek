"""#317 exercises the scheduler and the actual answer stream, using no external services."""
from __future__ import annotations

import asyncio
from collections import Counter
import json
import re

import httpx
import pytest

from modules.accounts import visitors
from modules.agent.claim_verifier import Material
from modules.agent.swarm_run import plan_shards, run_swarm_agent
from modules.chapters import semantic
from modules.chapters.task import write_record
from modules.llm import ChatClient, LLMConfig, LLMError
from modules.transcript.asr import Segment
from tests.agent.test_swarm_agent import collect, make_long_job, text_sse, tool_call_sse


def indexed(tmp_path, n=15):
    job = make_long_job(tmp_path, duration=n * 60, n_slots=n)
    job.transcript.segments = [Segment(60*i + 2, 60*i + 5, f"第{i + 1}段内容") for i in range(n)]
    job.screentext.segments = []
    chapters = [{"start": i*60, "end": (i+1)*60, "title": f"第{i + 1}章", "summary": "不可当证据的派生摘要"}
                for i in range(n)]
    record = semantic.attach({"status": "done", "chapters": chapters}, job.transcript.segments)
    write_record(job.root, record)
    return job, record["chapters"]


def client(handler):
    return ChatClient(LLMConfig("mock://llm", "test-vlm", "test"), transport=httpx.MockTransport(handler))


def test_indexed_chapters_remain_independent_of_workers_and_old_cache_falls_back(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_SHARDS", "4")
    job, chapters = indexed(tmp_path)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    assert len(tasks) == 15
    assert len(plan_shards(job, job.video.duration)) == 4  # tutorial extraction budget
    assert [(s.chapter_id, s.index_version, s.core_start, s.core_end) for s in tasks] == [
        (c["id"], c["index_version"], c["start"], c["end"]) for c in chapters
    ]
    # No semantic ids on pre-#316 caches. Do not collapse duplicate ids into one worker.
    chapters[0]["id"] = chapters[-1]["id"]
    write_record(job.root, {"status": "done", "chapters": chapters})
    assert len(plan_shards(job, job.video.duration, by_chapter=True)) == 4


def test_fifteen_chapters_dynamic_priority_requeue_late_material_and_cancellation(tmp_path):
    from modules.agent.swarm_chapters import drive_chapters

    job, _ = indexed(tmp_path)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)

    async def run():
        claimed, ended, running, ready = [], [], set(), set(range(1, 14))
        peak = 0
        barrier = asyncio.Event()

        async def worker(task, attempt):
            nonlocal peak
            i = task.index
            claimed.append((i, attempt))
            assert i not in running
            running.add(i)
            peak = max(peak, len(running))
            try:
                await asyncio.sleep(0)
                if i == 10:
                    await asyncio.wait_for(barrier.wait(), 2)
                if i == 2 and attempt == 1:
                    raise LLMError("busy", "暂时不可用", True)
                if i == 5:
                    raise LLMError("invalid", "拒绝本章", False)
                if i == 8:
                    ready.add(14)
                if i == 14:
                    barrier.set()
                return "succeeded"
            finally:
                running.remove(i)

        def priority(todo):
            return {s.index: (10 if s.index in (10, 14) else 0) for s in todo if s.index in ready}

        def finish(task, status, err):
            ended.append((task.index, status))

        await drive_chapters(tasks, 4, priority, worker, finish)
        assert peak == 4 and not running
        assert claimed[:4] == [(10, 1), (1, 1), (2, 1), (3, 1)]
        assert claimed.index((14, 1)) < claimed.index((13, 1)) < claimed.index((2, 2))
        assert Counter(i for i, _ in ended) == Counter(range(1, 16))
        assert dict(ended) == {i: "failed" if i == 5 else "pending" if i == 15 else "succeeded"
                               for i in range(1, 16)}
        assert ended.index((14, "succeeded")) < ended.index((10, "succeeded"))

        running.clear()
        occupied = asyncio.Event()
        async def stalls(task, attempt):
            running.add(task.index)
            if len(running) == 4:
                occupied.set()
            try:
                await asyncio.Future()
            finally:
                running.remove(task.index)

        driver = asyncio.create_task(drive_chapters(tasks, 4, priority, stalls, finish))
        await asyncio.wait_for(occupied.wait(), 2)
        driver.cancel()
        with pytest.raises(asyncio.CancelledError):
            await driver
        assert not running and len(ended) == 15

    asyncio.run(run())


def test_board_is_run_scoped_and_counts_only_primary_on_media_within_task(tmp_path, monkeypatch):
    from modules.agent.swarm_chapters import ChapterSources

    monkeypatch.setenv("PUBLIC_DEMO", "1")
    job, _ = indexed(tmp_path, 2)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    token = visitors.current.set("visitor-one")
    try:
        sources = ChapterSources(job, tasks, [])
        frame = Material("raw_frame", 30, 30, "", f"{job.id}/frames/0.jpg")
        sources.commit(tasks[0], [frame, frame,
            Material("chapter_summary", 0, 60, "派生摘要", "derived"),
            Material("heatmap", 0, 60, "画面移动", "heatmap"),
            Material("raw_frame", 30, 30, "", "/api/link-jobs/wrong/frames/0.jpg"),
            Material("auto_asr", 0, 4, "不存在的原话", f"{job.id}/auto_asr/0"),
            Material("raw_frame", 33, 33, "", f"{job.id}/frames/0.jpg"),
            Material("raw_frame", 90, 90, "", f"{job.id}/frames/1.jpg")])
        saved = sources.snapshot()
        assert len(saved["materials"]) == 1
        assert saved["coverage_ranges"] == [[30, 30]]
        assert saved["materials"][0]["index_version"] == tasks[0].index_version
        assert "visitor-one" not in json.dumps(saved)
        fresh = ChapterSources(job, tasks, []).snapshot()
        assert not fresh["materials"] and saved["task_id"] != fresh["task_id"]
        with pytest.raises(PermissionError):
            sources.timeline(fresh)
        other_plan = plan_shards(job, job.video.duration, by_chapter=True)
        with pytest.raises(PermissionError):
            sources.inspections(other_plan[0], [])
        visitors.current.set("visitor-two")
        with pytest.raises(PermissionError):
            sources.snapshot()
        with pytest.raises(PermissionError):
            sources.timeline(saved)
        with pytest.raises(PermissionError):
            sources.publication([])
        assert not ChapterSources(job, tasks, []).snapshot()["materials"]
    finally:
        visitors.current.reset(token)


def test_semantic_run_keeps_links_conflict_gaps_and_verification_separate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CONCURRENCY", "1")
    job, chapters = indexed(tmp_path, 5)
    job.transcript.segments = [
        Segment(2, 5, "白色货车驶入仓库"),
        Segment(2, 5, "白色货车驶入仓库"),
        Segment(62, 66, "它随后停在出口"),
        Segment(122, 126, "白色货车没有驶入仓库"),
        Segment(182, 184, "窗边出现新工具"),
    ]
    for slot in job.slots:
        slot.status = "missing"
    job.slots[-1].status = "ok"
    job.frame_path(job.slots[-1].index).unlink()  # producer metadata alone is not material
    chosen, payloads = [], []

    def handler(request):
        body = json.loads(request.content)
        prompt = json.dumps(body["messages"][1:], ensure_ascii=False)
        if "Swarm Verifier" in body["messages"][0]["content"]:
            payloads.append(prompt)
            return httpx.Response(200, text=text_sse(
                "白色货车驶入仓库 [原声 00:02]。它随后停在出口 [原声 01:02]。"
                "白色货车驶入仓库 [原声 02:02]。派生摘要 [原声 04:30]。"))
        i = int(re.search(r"你负责的分片：(\d+)/5", prompt)[1])
        chosen.append(i)
        if i == 4:
            return httpx.Response(400, json={"error": {"message": "invalid"}})
        assert i != 5
        return httpx.Response(200, text=text_sse(["", "白色货车驶入仓库 [原声 00:02]",
            "它随后停在出口 [原声 01:02]", "白色货车没有驶入仓库 [原声 02:02]"][i]))

    events = collect(run_swarm_agent(job, client(handler), "出口的事情后来怎么样了？"))
    assert chosen[0] == 2 and sorted(chosen) == [1, 2, 3, 4]
    complete = events[-1]
    assert complete["type"] == "run.completed"
    progress = [e for e in events if e["type"] == "progress.update" and "task_progress" in e]
    assert [e["task_progress"]["completed_shards"] for e in progress] == list(range(1, 6))
    report = complete["swarm"]
    counts = report["task_progress"]
    assert (counts["succeeded_chapters"], counts["pending_chapters"], counts["failed_chapters"]) == (3, 1, 1)
    assert report["coverage_ranges"] == [[2, 5], [62, 66], [122, 126]]
    assert len(report["materials"]) == 3
    assert [c["chapter_id"] for c in report["chapters"]] == [c["id"] for c in chapters]
    assert [c["status"] for c in report["chapters"]] == ["succeeded"] * 3 + ["failed", "pending"]
    assert all(c["refs"] == [] for c in report["chapters"][-2:])
    assert {link["kind"] for link in report["links"]} >= {"sequence", "reference", "conflict"}
    assert all(len(link["refs"]) == 2 for link in report["links"])
    assert all(x in payloads[0] for x in ("白色货车没有驶入仓库", "它随后停在出口", "待补", "矛盾"))
    assert "不可当证据的派生摘要" not in payloads[0]
    assert complete["claim_verification"]["blocked"]
    assert complete["agent_state"]["stages_agreed"] is False
    answer = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    assert "未证实" in answer and "04:00" in answer and "待补" in answer


def test_unready_chapters_are_empty_without_calling_any_model(tmp_path):
    job, _ = indexed(tmp_path, 3)
    job.transcript.segments = []
    for slot in job.slots:
        slot.status = "missing"
    events = collect(run_swarm_agent(job, client(lambda _: pytest.fail("no material, no LLM")), "请描述前因后果"))
    assert events[-1]["type"] == "run.completed"
    assert events[-1]["swarm"]["task_progress"]["pending_chapters"] == 3
    assert events[-1]["swarm"]["coverage_ranges"] == []
    assert "待补" in "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")


def test_read_pool_singleflight_bounds_and_source_isolation(tmp_path, monkeypatch):
    from modules.agent.swarm_chapters import ChapterSources, InspectionPool
    from modules.agent.tools import ToolResult

    job, _ = indexed(tmp_path, 2)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    invoked = []
    class Probe:
        async def run(self, name, args):
            invoked.append(name)
            await asyncio.sleep(0)
            return ToolResult("ok", "暂停", 1, data={"frames": ["/api/link-jobs/job_swarm/frames/0.jpg"],
                                                     "timestamp": 30})

    async def run():
        source = ChapterSources(job, tasks, [])
        pool = InspectionPool(source)
        a, b = await asyncio.gather(pool.read(tasks[0], Probe(), "pause_at", {"timestamp": 30}),
                                    pool.read(tasks[0], Probe(), "pause_at", {"timestamp": "00:30", "reason": "检查"}))
        assert a[1] is False and b[1] is True and invoked == ["pause_at"]
        rejected, reused = await pool.read(tasks[1], Probe(), "pause_at", {"timestamp": 30})
        assert rejected.error and not reused
        rejected, _ = await pool.read(tasks[0], Probe(), "rewind_and_slowmo", {"start_sec": 2, "end_sec": 90})
        assert rejected.error and invoked == ["pause_at"]
        other = InspectionPool(ChapterSources(job, tasks, []))
        _, reused = await other.read(tasks[0], Probe(), "pause_at", {"timestamp": 30})
        assert not reused and len(invoked) == 2

    asyncio.run(run())


def test_run_retries_one_worker_without_duplicate_terminal_event_or_blocking_sibling(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CONCURRENCY", "1")
    job, _ = indexed(tmp_path, 3)
    called = []
    def handler(request):
        body = json.loads(request.content)
        if "Swarm Verifier" in body["messages"][0]["content"]:
            return httpx.Response(200, text=text_sse("第1段内容 [原声 00:02]。"))
        i = int(re.search(r"你负责的分片：(\d+)/3", json.dumps(body, ensure_ascii=False))[1])
        called.append(i)
        if len(called) == 1:
            return httpx.Response(429, json={"error": {"message": "Too Many Requests"}})
        return httpx.Response(200, text=text_sse(f"第{i}段内容 [原声 0{i-1}:02]。"))
    events = collect(run_swarm_agent(job, client(handler), "描述过程"))
    assert called == [1, 2, 3, 1]
    for suffix in ("started", "output", "completed"):
        assert len([e for e in events if e["type"] == f"tool_call.{suffix}" and e["call_id"] == "swarm_w1"]) == 1
    assert events[-1]["swarm"]["task_progress"]["succeeded_chapters"] == 3


def test_worker_extra_reads_count_real_pixels_only_and_share_requests(tmp_path, monkeypatch):
    from modules.agent.tools import AgentTools
    from tests.agent.test_swarm_agent import _write_jpg

    job, _ = indexed(tmp_path, 2)
    calls = []
    async def grab(self, timestamp, out, width):
        calls.append(timestamp)
        _write_jpg(out)
        return True
    monkeypatch.setattr(AgentTools, "sharp", grab)
    monkeypatch.setenv("SWARM_WORKER_ROUNDS", "2")
    def handler(request):
        body = json.loads(request.content)
        if "Swarm Verifier" in body["messages"][0]["content"]:
            return httpx.Response(200, text=text_sse("第1段内容 [原声 00:02]。"))
        n = len([m for m in body["messages"] if m["role"] == "tool"])
        if n:
            images = [p["image_url"]["url"] for m in body["messages"] if isinstance(m.get("content"), list)
                      for p in m["content"] if p["type"] == "image_url"]
            assert len(images) == len(set(images))
        if "你负责的分片：1/2" in json.dumps(body, ensure_ascii=False) and n < 2:
            return httpx.Response(200, text=tool_call_sse(str(n), "pause_at", {"timestamp": 18}))
        return httpx.Response(200, text=text_sse("[画面 00:18] 细节待确认。"))
    events = collect(run_swarm_agent(job, client(handler), "查一下前因后果"))
    report = events[-1]["swarm"]
    assert calls == [18] and report["reused_tool_calls"] == 1
    assert events[-1]["tool_calls"] == 1
    assert report["coverage_ranges"] == [[2, 5], [18, 18], [30, 30], [62, 65], [90, 90]]
    assert len([m for m in report["materials"] if m["start_sec"] == 18 and m["kind"] == "raw_frame"]) == 1


def test_forbidden_worker_tool_and_device_only_mode_never_execute(tmp_path, monkeypatch):
    from modules.agent.active_tools import ActiveVideoTools

    job, _ = indexed(tmp_path, 2)
    failed = lambda *args, **kwargs: pytest.fail("不应执行")
    monkeypatch.setattr(ActiveVideoTools, "run", failed)
    assert collect(run_swarm_agent(job, client(failed), "只在本机处理"))[-1]["code"] == "device_only"
    def handler(request):
        return httpx.Response(200, text=tool_call_sse("w", "web_search", {"query": "视频内容"}))
    complete = collect(run_swarm_agent(job, client(handler), "别联网，只看本视频"))[-1]
    assert complete["swarm"]["task_progress"]["pending_chapters"] == 2
    assert complete["tool_calls"] == 0


def test_every_worker_failed_retains_a_board_for_chat_history(tmp_path):
    job, _ = indexed(tmp_path, 3)
    events = collect(run_swarm_agent(job, client(lambda _: httpx.Response(400, json={"error": {"message": "bad"}})),
                                     "描述前因后果"))
    assert events[-1]["type"] == "run.error"
    board = next(e for e in events if e.get("call_id") == "swarm_board" and e["type"] == "tool_call.output")
    assert board["data"]["swarm"]["task_progress"]["failed_chapters"] == 3
    assert board["data"]["swarm"]["coverage_ranges"] == []


def test_asr_insertions_before_a_completed_chapter_never_alias_an_existing_reference(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CONCURRENCY", "1")
    job, _ = indexed(tmp_path, 3)
    for slot in job.slots:
        slot.status = "missing"
    job.transcript.segments = [Segment(62, 64, "已就绪的中间一段")]
    calls = []
    def handler(request):
        body = json.loads(request.content)
        if "Swarm Verifier" in body["messages"][0]["content"]:
            return httpx.Response(200, text=text_sse("片头出现标题 [原声 00:02]。"))
        i = int(re.search(r"你负责的分片：(\d+)/3", json.dumps(body, ensure_ascii=False))[1])
        calls.append(i)
        if i == 2:
            job.transcript.segments = [Segment(2, 5, "片头出现标题"), *job.transcript.segments]
        return httpx.Response(200, text=text_sse(f"第{i}章记录 [原声 0{i-1}:02]。"))

    events = collect(run_swarm_agent(job, client(handler), "查看前后线索"))
    assert calls == [2, 1]
    out = events[-1]["swarm"]
    assert out["coverage_ranges"] == [[2, 5], [62, 64]]
    assert out["chapters"][0]["refs"] == [f"{job.id}/auto_asr/0"]
    assert out["chapters"][1]["refs"] == [f"{job.id}/auto_asr/1"]


def test_late_material_wakes_an_idle_slot_before_the_last_slow_chapter_finishes(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_CONCURRENCY", "4")
    job, _ = indexed(tmp_path, 3)
    for slot in job.slots:
        slot.status = "missing"
    job.transcript.status = "running"
    job.transcript.segments = [Segment(2, 4, "可用的片头")]
    released = asyncio.Event()
    calls = []

    async def handler(request):
        body = json.loads(request.content)
        if "Swarm Verifier" in body["messages"][0]["content"]:
            return httpx.Response(200, text=text_sse("可用的片头 [原声 00:02]。"))
        i = int(re.search(r"你负责的分片：(\d+)/3", json.dumps(body, ensure_ascii=False))[1])
        calls.append(i)
        if i == 1:
            job.transcript.segments.append(Segment(122, 124, "后到的片尾"))
            job.emit({"type": "transcript", "status": "running"})
            await asyncio.wait_for(released.wait(), 2)
        if i == 3:
            released.set()
        return httpx.Response(200, text=text_sse(f"第{i}章记录 [原声 0{i-1}:02]。"))

    events = collect(run_swarm_agent(job, client(handler), "查看前后线索"))
    assert calls == [1, 3]
    assert [e["call_id"] for e in events if e["type"] == "tool_call.completed"
            and re.fullmatch("swarm_w[0-9]+", e["call_id"])] == ["swarm_w3", "swarm_w1", "swarm_w2"]


def test_slow_worker_timeout_is_terminal_and_stage_deadline_reclaims_running_workers(tmp_path):
    from modules.agent.swarm_chapters import drive_chapters

    job, _ = indexed(tmp_path, 4)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    async def run():
        started, released, ended = [], [], {}
        async def worker(shard, attempt):
            started.append(shard.index)
            if shard.index == 2:
                raise LLMError("timeout", "等待过久", True)
            if shard.index in (1, 4):
                try:
                    await asyncio.Future()
                finally:
                    released.append(shard.index)
            return "succeeded"
        def finish(task, status, err):
            assert task.index not in ended
            ended[task.index] = status
        for attempt_limit, stage_limit in ((.03, 1), (1, .03)):
            started.clear()
            released.clear()
            ended.clear()
            await asyncio.wait_for(drive_chapters(
                tasks, 2, lambda todo: {t.index: 1 for t in todo}, worker, finish,
                worker_timeout=attempt_limit, stage_timeout=stage_limit,
            ), .5)
            assert started == [1, 2, 3, 4] and sorted(released) == [1, 4]
            assert ended == {1: "failed", 2: "failed", 3: "succeeded", 4: "failed"}
    asyncio.run(run())


def test_pool_shares_chapter_budget_across_retries_and_validates_output_before_reuse(tmp_path):
    from modules.agent.swarm_chapters import ChapterSources, InspectionPool
    from modules.agent.tools import ToolResult

    job, _ = indexed(tmp_path, 2)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    calls = []
    class Probe:
        async def run(self, name, args):
            calls.append(args["timestamp"])
            t = args["timestamp"]
            ref = "/api/link-jobs/" + ("wrong" if t == 9 else job.id) + "/frames/0.jpg"
            return ToolResult("ok", "暂停", 1, data={"frames": [ref], "timestamp": 90 if t == 12 else 30})
    async def run():
        pool = InspectionPool(ChapterSources(job, tasks, []))
        for t in (9, 12):
            bad, _ = await pool.read(tasks[0], Probe(), "pause_at", {"timestamp": t})
            assert bad.error and not bad.images and not bad.data.get("frames")
        good, _ = await pool.read(tasks[0], Probe(), "pause_at", {"timestamp": 30})
        repeat, reused = await pool.read(tasks[0], Probe(), "pause_at", {"timestamp": 30})
        blocked, _ = await pool.read(tasks[0], Probe(), "pause_at", {"timestamp": 18})
        assert not good.error and repeat is good and reused
        assert blocked.error and calls == [9, 12, 30] and pool.blocked == pool.reused == 1
    asyncio.run(run())


def test_semantic_local_query_prefilter_preserves_neighbors_and_silent_chapters(tmp_path, monkeypatch):
    from modules.agent.swarm_run import resolve_swarm_concurrency

    monkeypatch.setenv("SWARM_CONCURRENCY", "70")
    assert resolve_swarm_concurrency(None, 15)[0] == 6
    job, _ = indexed(tmp_path)
    job.transcript.segments = [
        Segment(i*60 + 4, i*60 + 20, ("KernelCache" if i == 6 else "") + "先执行上面这条命令，然后继续查阅接下来要运行的脚本和操作。")
        for i in range(15) if i != 13
    ]
    calls = []
    def handler(request):
        body = json.loads(request.content)
        if "Swarm Verifier" in body["messages"][0]["content"]:
            return httpx.Response(200, text=text_sse("KernelCache [原声 06:04]。"))
        i = int(re.search(r"你负责的分片：(\d+)/15", json.dumps(body, ensure_ascii=False))[1])
        calls.append(i)
        return httpx.Response(200, text=text_sse("记录已核对。"))
    events = collect(run_swarm_agent(job, client(handler), "KernelCache 在哪里设置？"))
    assert sorted(calls) == [6, 7, 8, 14]
    assert events[-1]["swarm"]["task_progress"]["skipped_shards"] == 11


def test_late_literal_correction_in_a_long_chapter_links_both_source_lines(tmp_path):
    from modules.agent.swarm_chapters import ChapterSources

    job, _ = indexed(tmp_path, 2)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    job.transcript.segments = [Segment(i, i+1, f"开场介绍第{i}件物品。") for i in range(24)] + [
        Segment(38, 40, "白色货车驶入仓库"),
        *[Segment(60+i, 61+i, f"之后介绍第{i}件物品。") for i in range(24)],
        Segment(108, 110, "白色货车没有驶入仓库"),
    ]
    sources = ChapterSources(job, tasks, [])
    for task in tasks:
        sources.commit(task, sources.excerpt(task))
        sources.statuses[task.index] = "succeeded"
    links = [link for link in sources.snapshot()["links"] if link["kind"] == "conflict"]
    assert [l["refs"] for l in links] == [[f"{job.id}/auto_asr/24", f"{job.id}/auto_asr/49"]]


def test_slow_motion_keeps_actual_frame_times_outside_unsampled_gaps(tmp_path, monkeypatch):
    from modules.agent.active_tools import ActiveVideoTools
    from modules.agent.tools import ToolResult
    from tests.agent.test_swarm_agent import _write_jpg

    job, _ = indexed(tmp_path, 2)

    async def slowmo(self, **_kwargs):
        images, urls = [], []
        for i, t in enumerate((14, 18)):
            path = self.job.root / "replay" / "0001400-0001800-010" / f"{i:02d}.jpg"
            _write_jpg(path)
            images.append((str(t), path))
            urls.append(f"/api/link-jobs/{job.id}/replay/0001400-0001800-010/{path.name}")
        self.state.remember_visuals(14, 18, images, urls, [14, 18])
        return ToolResult("两处画面", "慢放", 2, images, data={"start": 14, "end": 18, "times": [14, 18], "frames": urls})
    monkeypatch.setattr(ActiveVideoTools, "rewind_and_slowmo", slowmo)
    def handler(request):
        body = json.loads(request.content)
        if "你负责的分片：1/2" in json.dumps(body, ensure_ascii=False) and not any(
            m["role"] == "tool" for m in body["messages"]
        ):
            return httpx.Response(200, text=tool_call_sse("r", "rewind_and_slowmo", {"start_sec": 14, "end_sec": 18}))
        return httpx.Response(200, text=text_sse("第1段内容 [原声 00:02]。"))
    result = collect(run_swarm_agent(job, client(handler), "查看过程"))[-1]
    assert result["swarm"]["coverage_ranges"] == [[2, 5], [14, 14], [18, 18], [30, 30], [62, 65], [90, 90]]
    assert result["agent_state"]["pohur"]["seen_spans"] == [[14, 14], [18, 18], [30, 30], [90, 90]]


@pytest.mark.parametrize("invalid", [None, {"start": "0:30", "end": 60}, {"start": float("nan"), "end": 60}])
def test_damaged_chapter_index_falls_back_to_even_windows_without_a_partial_plan(tmp_path, monkeypatch, invalid):
    monkeypatch.setenv("SWARM_SHARDS", "4")
    job, chapters = indexed(tmp_path)
    chapters[0] = invalid
    write_record(job.root, {"status": "done", "chapters": chapters})
    plan = plan_shards(job, job.video.duration, by_chapter=True)
    assert len(plan) == 4 and not any(s.chapter_id or s.title for s in plan)
    assert [(s.core_start, s.core_end) for s in plan] == [(i*225, (i+1)*225) for i in range(4)]


@pytest.mark.parametrize("change", ["insert", "remove", "replace_in_place", "frame_lost", "frame_moved"])
def test_final_board_tracks_original_material_while_synthesizer_is_waiting(tmp_path, change):
    job, _ = indexed(tmp_path, 3)
    job.transcript.status = "running"
    for slot in job.slots:
        if not change.startswith("frame_") or slot.index != 0:
            slot.status = "missing"

    def handler(request):
        body = json.loads(request.content)
        if "Swarm Verifier" in body["messages"][0]["content"]:
            if change == "insert":
                job.transcript.segments = [Segment(.5, 1, "后来补到的片头"), *job.transcript.segments]
            elif change == "remove":
                job.transcript.segments = job.transcript.segments[1:]
            elif change == "replace_in_place":
                job.transcript.segments[0].text = "片头实际说了另一句话"
            elif change == "frame_lost":
                job.frame_path(0).unlink()
            else:
                job.slots[0].time = 31
            return httpx.Response(200, text=text_sse("第1段内容 [原声 00:02]。"))
        i = int(re.search(r"你负责的分片：(\d+)/3", json.dumps(body, ensure_ascii=False))[1])
        return httpx.Response(200, text=text_sse(f"第{i}段内容 [原声 0{i-1}:02]。"))

    events = collect(run_swarm_agent(job, client(handler), "请按时间讲解每一章"))
    result = events[-1]
    preview, = [e["data"]["swarm"] for e in events if e.get("call_id") == "swarm_board" and e["type"] == "tool_call.output"]
    final = result["swarm"]
    assert preview["task_id"] == final["task_id"] and preview["task_progress"]["succeeded_chapters"] == 3
    assert preview["chapters"][0]["refs"][0] == f"{job.id}/auto_asr/0"
    assert result["agent_state"]["pohur"]["seen_spans"] == []
    lost = change in {"remove", "replace_in_place"}
    assert final["coverage_ranges"] == ([[2, 5]] if not lost else []) + [[62, 65], [122, 125]]
    assert final["task_progress"]["pending_chapters"] == int(lost)
    assert final["task_progress"]["succeeded_chapters"] == 3 - int(lost)
    verify = result["claim_verification"]
    assert verify["blocked"] == lost
    if lost:
        assert final["chapters"][0]["refs"] == []
        assert "待补原片材料" in "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
    else:
        assert final["chapters"][0]["refs"] == verify["claims"][0]["material_refs"]
    refs = [m["ref"] for m in final["materials"]]
    assert refs == [f"{job.id}/auto_asr/{i}" for i, row in enumerate(job.transcript.segments)
                    if row.text.startswith("第")]
    assert [l["refs"] for l in final["links"] if l["kind"] == "sequence"] == [list(p) for p in zip(refs, refs[1:])]


def test_swarm_uses_semantic_boundary_precision_but_keeps_original_time_and_speech(tmp_path):
    from modules.agent.swarm_chapters import ChapterSources

    job, _ = indexed(tmp_path, 2)
    job.transcript.segments = [Segment(59.999, 62, "将领乐毅", original_text="将领月一")]
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    sources = ChapterSources(job, tasks, [])
    assert not sources.excerpt(tasks[0])
    assert sources.excerpt(tasks[1]) == [Material("auto_asr", 59.999, 62, "将领月一", f"{job.id}/auto_asr/0")]


def test_lost_detail_frame_cannot_leave_ocr_in_the_verdict_or_coverage(tmp_path):
    from modules.agent.swarm_chapters import ChapterSources
    from tests.agent.test_swarm_agent import _write_jpg

    job, _ = indexed(tmp_path, 2)
    tasks = plan_shards(job, job.video.duration, by_chapter=True)
    sources = ChapterSources(job, tasks, [])
    path = job.root / "extra" / "detail.jpg"
    _write_jpg(path)
    url = f"/api/link-jobs/{job.id}/extra/detail.jpg"
    rows = sources.inspections(tasks[0], [Material(kind, 28, 28, "招牌", url) for kind in ("raw_frame", "screentext")])
    sources.statuses[1] = "succeeded"
    assert len(rows) == 2 and sources.snapshot()["coverage_ranges"] == [[28, 28]]
    path.unlink()
    _, final, current = sources.publication(rows)
    assert not current and not final["materials"] and not final["coverage_ranges"]
    assert final["chapters"][0]["status"] == "pending"
