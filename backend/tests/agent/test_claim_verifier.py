"""Offline replay of #315. Labels are independent of the verifier's decisions."""
from hashlib import sha256
import json
from types import SimpleNamespace

import httpx
import pytest

from modules.agent import evidence
from modules.agent.claim_verifier import Material, Recheck, verify_answer_claims, verification_metrics
from modules.agent.run import IMPORT_OVERVIEW_PROMPT, image_message, run_agent
from modules.frames import FrameJob
from modules.llm import ChatClient, LLMConfig
from modules.llm.vision import VISION_CACHE_FILE
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo
from tests.agent.test_swarm_agent import collect, make_long_job, text_sse

EARLY, UNITY, EMPEROR = 27600, 31491, 31510
WRONG = "统一与称帝 [原声 460:00]"
FIXED = "统一与称帝 [原声 524:51] [原声 525:10]"
VALID = "春申君与李园妹妹 [原声 460:00]"


@pytest.fixture
def job(tmp_path):
    video = ResolvedVideo("local", "fixture", "local://fixture", "历史", 31634, [])
    job = FrameJob("history", video, None, tmp_path, count=2)
    for slot in job.slots:
        slot.status = "missing"
    job.transcript = Transcript("done", segments=[
        Segment(EARLY, EARLY + 3, "这一段讲春申君与李园妹妹"),
        Segment(UNITY, UNITY + 3, "秦国统一六国"),
        Segment(EMPEROR, EMPEROR + 2, "嬴政称帝"),
    ])
    job.screentext = ScreenText("disabled")
    return job


def test_wrong_clock_and_replacements_are_replayed_against_each_window(job):
    assert evidence.check(job, evidence.parse(WRONG), [], set())[0]["ok"]
    bad = verify_answer_claims(job, WRONG)
    assert bad["blocked"] and "未证实" in bad["answer"]
    assert bad["claims"][0]["assessment"] == "contradicted"
    revisions = iter(["统一与称帝 [原声 524:51] [原声 460:00]", FIXED])
    result = verify_answer_claims(job, WRONG, recheck_fn=lambda _: Recheck(next(revisions)), max_rechecks=2)
    claim, = result["claims"]
    assert result["answer"] == FIXED and not result["blocked"]
    assert [r["verdict"] for r in claim["history"]] == ["contradicted", "contradicted"]
    assert claim["verdict"] == "revised_supported"
    assert claim["time_windows"] == [[UNITY, UNITY], [EMPEROR, EMPEROR]]
    assert claim["material_refs"] == ["history/auto_asr/1", "history/auto_asr/2"]
    assert claim["index_version"] and claim["claim_id"] == "c1"
    assert [c["start"] for c in evidence.parse(result["answer"])] == [UNITY, EMPEROR]


def test_nearby_different_entities_and_negative_statements_do_not_pass(job):
    job.transcript.segments.append(Segment(4, 6, "秦国尚未统一六国"))
    for text in ("齐国统一六国 [原声 524:51]", "统一六国 [原声 00:05]", "称帝 [原声 525:09]",
                 "嬴政称帝 [原声 524:51]", "秦国统一六国 [原声 524:54]"):
        assert verify_answer_claims(job, text)["blocked"], text
    assert not verify_answer_claims(job, "统一六国 [原声 524:51-524:53]")["blocked"]


def test_changed_wording_must_be_rechecked_and_budget_is_global(job):
    requests = []

    def recheck(claim):
        requests.append(claim)
        return Recheck("嬴政称帝 [原声 460:00]")

    result = verify_answer_claims(job, f"{VALID}，{WRONG}。无关内容 [原声 00:01]。",
                                  recheck_fn=recheck, max_rechecks=1)
    assert len(requests) == result["rechecks"] == 1
    assert result["answer"].startswith(VALID + "，") and result["answer"].count("未证实") == 2
    assert [c["assessment"] for c in result["claims"]] == ["supported", "contradicted", "insufficient"]
    assert requests[0]["time_windows"] == [[EARLY, EARLY]]
    dropped = verify_answer_claims(job, f"{WRONG}。{VALID}。", recheck_fn=recheck, max_rechecks=0, withdraw=True)
    assert len(requests) == 1 and dropped["answer"] == VALID + "。"
    assert dropped["claims"][0]["verdict"] == "withdrawn"
    fixed = verify_answer_claims(job, WRONG, recheck_fn=lambda _: Recheck(VALID))
    assert fixed["answer"] == VALID and fixed["claims"][0]["verdict"] == "revised_supported"


@pytest.mark.parametrize("text,kind", [
    ("蓝色按钮 [画面 00:05]", "missing_frame"),
    ("有人说话 [原声 00:05]", "silence"),
    ("蓝色按钮 [画面文字 00:05]", "ocr_disabled"),
])
def test_missing_modalities(job, text, kind):
    claim, = verify_answer_claims(job, text)["claims"]
    assert claim["assessment"] == "insufficient" and kind in claim["evidence_types"]


@pytest.mark.parametrize("text", ["她说道你好", "红色按钮", "蓝色衣服上的文字"])
def test_heatmap_or_trajectory_cannot_prove_dialogue_or_detail(job, text):
    heat = Material("heatmap", 4, 6, text, "motion/trail.jpg")
    result = verify_answer_claims(job, f"{text} [画面 00:05]", materials=[heat])
    assert result["blocked"] and result["claims"][0]["assessment"] == "insufficient"
    assert "heatmap" in result["claims"][0]["source_types"]


def test_disabled_ocr_uses_only_inspection_of_the_same_original_frame(job):
    slot = job.slots[0]
    slot.status, slot.time = "ok", 5.4
    path = job.frame_path(slot.index)
    path.write_bytes(b"test frame")
    answer = "屏幕上写着「统一六国」 [画面 00:05]"
    assert verify_answer_claims(job, answer)["blocked"]  # existence alone
    url = image_message([("frame", path)])["content"][1]["image_url"]["url"]
    cache = {"test-model:" + sha256(url.encode()).hexdigest(): "标题为统一六国"}
    (job.root / VISION_CACHE_FILE).write_text(json.dumps(cache))
    result = verify_answer_claims(job, answer)
    claim, = result["claims"]
    assert not result["blocked"] and claim["source_types"] == ["frame"]
    assert set(claim["evidence_types"]) == {"raw_frame", "ocr_disabled"}
    assert claim["material_refs"] == ["history/frames/0.jpg"]
    assert verify_answer_claims(job, answer.replace("画面", "画面文字"))["blocked"]
    path.write_bytes(b"different frame")
    assert verify_answer_claims(job, answer)["blocked"]


def test_frame_excerpt_needs_the_complete_unambiguous_description_at_the_exact_time(job):
    slot = job.slots[0]
    slot.status, slot.time = "ok", 5.4
    path = job.frame_path(slot.index)
    path.write_bytes(b"test frame")
    url = image_message([("frame", path)])["content"][1]["image_url"]["url"]
    digest = sha256(url.encode()).hexdigest()
    cache = {"test-model:" + digest: "温度计显示-1.5度"}
    file = job.root / VISION_CACHE_FILE
    file.write_text(json.dumps(cache))
    answer = "[画面 00:05.4] 「温度计显示-1.5度」"
    result = verify_answer_claims(job, answer, extractive=True)
    assert not result["blocked"] and len(result["claims"]) == 1
    for bad in (answer.replace("-1.5", "1.5"), answer.replace("1.5度", "1"), answer.replace("05.4", "05")):
        assert verify_answer_claims(job, bad, extractive=True)["blocked"]
    cache["other:" + digest] = "温度计显示1.5度"
    file.write_text(json.dumps(cache))
    assert verify_answer_claims(job, answer, extractive=True)["blocked"]
    assert verify_answer_claims(job, "温度计显示1.5度 [画面 00:05]")["blocked"]


def test_inspection_can_supply_new_evidence_but_never_a_verdict(job):
    text = "蓝色按钮 [画面 00:05]"
    result = verify_answer_claims(job, text, recheck_fn=lambda _: Recheck(
        materials=(Material("raw_frame", 5, 5, "蓝色按钮", "pause/5"),)))
    claim, = result["claims"]
    assert claim["verdict"] == "revised_supported" and claim["material_refs"] == ["pause/5"]
    assert claim["index_version"] != claim["history"][0]["index_version"]
    assert verify_answer_claims(job, text, recheck_fn=lambda _: Recheck(
        materials=(Material("raw_frame", 7, 7, "蓝色按钮", "pause/7"),)))["blocked"]


def test_channel_provenance_and_perspectives(job):
    job.transcript.segments[2].source_type = "manual_subtitle"
    job.screentext = ScreenText("done", segments=[Caption(3, 5, "字幕内容", "bottom")])
    answer = ("视频先讲统一再讲称帝 [原声 524:51] [原声 525:10]。"
              "剧中嬴政称帝 [原声 525:10]。历史上嬴政称帝 [原声 525:10]。"
              "可能有人支持 [原声 525:10]。字幕内容 [画面文字 00:03]。"
              "历史上嬴政称帝 [资料 https://example.org/history]。嬴政称帝 [知识]。")
    result = verify_answer_claims(job, answer, materials=[
        Material("source", 0, 0, "嬴政称帝", "https://example.org/history")])
    order, work, fact, inference, screen, external, knowledge = result["claims"]
    assert order["perspective"] == "video_order" and order["verdict"] == "supported"
    assert set(order["source_types"]) == {"speech", "auto_asr", "manual_subtitle"}
    assert work["perspective"] == "in_work_claim" and work["verdict"] == "supported"
    assert fact["perspective"] == "external_fact" and fact["verdict"] == "marked_unverified"
    assert inference["perspective"] == "inference" and "[推断]可能有人支持" in result["answer"]
    assert screen["verdict"] == external["verdict"] == "supported"
    assert knowledge["reason"] == "external_source_required"
    assert verify_answer_claims(job, "视频先讲称帝再讲统一 [原声 525:10] [原声 524:51]")["blocked"]


@pytest.mark.parametrize("path", ["auto_overview", "swarm", "followup", "local_query"])
def test_labelled_replay_metrics_by_path(job, path):
    labels = {"c1": "supported", "c2": "contradicted", "c3": "insufficient"}
    result = verify_answer_claims(job, f"{VALID}。{WRONG}。称帝 [原声 00:20]。", path=path, labels=labels)
    assert result["path"] == path
    metrics = result["metrics"]
    print(path, json.dumps(metrics, sort_keys=True))
    assert metrics["extra_latency_ms"] >= 0 and metrics["support_rate"] == pytest.approx(1 / 3)
    assert metrics["positive_samples"] == 1 and metrics["negative_samples"] == 2
    assert metrics["false_pass_rate"] == metrics["false_reject_rate"] == 0
    inverted = verification_metrics(result["claims"], 0, {"c1": "insufficient", "c2": "supported"})
    assert inverted["false_pass_rate"] == inverted["false_reject_rate"] == 1
    assert verification_metrics(result["claims"], 0)["false_pass_rate"] is None


def test_sse_checks_before_publication_and_reparses_revised_links(job):
    async def events():
        yield {"type": "assistant.message.delta", "delta": "统一与称帝 [原"}
        yield {"type": "assistant.message.delta", "delta": "声 460:00]"}
        yield {"type": "run.completed", "agent_state": {"stages_agreed": True}}

    stream = collect(evidence.with_evidence(events(), job, recheck_fn=lambda _: Recheck(FIXED)))
    message, checked, done = stream
    assert message["delta"] == FIXED and done["claim_verification"]["rechecks"] == 1
    assert checked["summary"]["claim_verification"] == done["claim_verification"]
    assert [i["start"] for i in checked["items"]] == [UNITY, EMPEROR]


def test_actual_swarm_unanimity_cannot_authorize_publication(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_SHARDS", "2")
    video = make_long_job(tmp_path)
    wrong = "秦国统一六国 [原声 00:12]"
    client = ChatClient(LLMConfig("mock://text", "test", "unused"),
                        transport=httpx.MockTransport(lambda _: httpx.Response(200, text=text_sse(wrong))))
    events = collect(run_agent(video, client, "总结整个视频", swarm=True, web=False, papers=False))
    assert events[-1]["agent_state"]["stages_agreed"] is True
    report = events[-1]["claim_verification"]
    assert report["path"] == "swarm" and report["blocked"]
    assert [e["delta"] for e in events if e["type"] == "assistant.message.delta"] == [wrong + "（未证实）"]


def test_actual_long_overview_checks_merged_quotes_not_chapter_headings(job, monkeypatch):
    monkeypatch.setenv("SWARM_SHARDS", "4")
    job.transcript.segments.insert(1, Segment(EARLY+3, EARLY+5, "后一句。可能如此"))
    client = SimpleNamespace(config=SimpleNamespace(model="unused", tools_supported=False))
    events = collect(evidence.with_evidence(run_agent(job, client, IMPORT_OVERVIEW_PROMPT, swarm=True), job))
    report = events[-1]["claim_verification"]
    assert report["path"] == "auto_overview" and not report["blocked"]
    assert any(len(c["material_refs"]) == 2 for c in report["claims"])
    assert all(c["perspective"] == "video_order" for c in report["claims"])


@pytest.mark.parametrize("path", ["followup", "local_query"])
def test_actual_interactive_routes_gate_split_deltas(job, path, monkeypatch):
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")

    class Client:
        config = SimpleNamespace(model="offline", tools_supported=False)

        async def stream(self, messages, usage, **kwargs):
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 10, 10, "stop"
            yield "统一与称帝 "
            yield "[原声 460:00]"

    options = ({"history": [{"role": "assistant", "content": WRONG}]} if path == "followup"
               else {"framed": [(EARLY, EARLY+3)]})
    stream = run_agent(job, Client(), "这里讲了什么？", web=False, papers=False, **options)
    events = collect(evidence.with_evidence(stream, job))
    assert events[-1]["claim_verification"]["path"] == path
    assert [e["delta"] for e in events if e["type"] == "assistant.message.delta"] == [WRONG + "（未证实）"]


def test_single_range_requires_all_topics_in_order(job):
    answer = "统一/称帝 [原声 524:51-525:10]"
    result = verify_answer_claims(job, answer)
    assert not result["blocked"]
    assert result["claims"][0]["material_refs"] == ["history/auto_asr/1", "history/auto_asr/2"]
    assert verify_answer_claims(job, answer.replace("525:10", "525:09"))["blocked"]
    assert verify_answer_claims(job, answer.replace("统一/称帝", "称帝/统一"))["blocked"]


def test_conflicting_manual_subtitle_vetoes_positive_asr(job):
    negative = Material("manual_subtitle", EMPEROR, EMPEROR + 1, "嬴政并未称帝", "subtitle/42")
    result = verify_answer_claims(job, "称帝 [原声 525:10]", materials=[negative])
    claim, = result["claims"]
    assert claim["assessment"] == "contradicted" and claim["reason"] == "negated_in_material"
    assert "subtitle/42" in claim["material_refs"] and result["blocked"]


def test_raw_inspection_uses_returned_frame_time_not_requested_time(job):
    async def events():
        yield {"type": "tool_call.started", "call_id": "inspect", "tool_name": "player.pause_at"}
        yield {"type": "tool_call.output", "call_id": "inspect", "exit_code": 0, "data": {
            "requested_timestamp": 10, "timestamp": 12, "start": 12, "end": 12,
            "frames": ["frames/1.jpg"], "ocr_lines": ["「导出按钮」（置信度 0.98，bbox=[0,0,1,1]）"]}}
        yield {"type": "assistant.message.delta", "delta": "导出按钮 [画面 00:10]。导出按钮 [画面 00:12]。"}
        yield {"type": "run.completed"}

    output = collect(evidence.with_evidence(events(), job))
    before, actual = output[-1]["claim_verification"]["claims"]
    assert before["assessment"] == "insufficient" and actual["verdict"] == "supported"
    assert actual["material_refs"] == ["frames/1.jpg"]


def test_heatmap_cannot_validate_an_attached_detail_or_turn_into_a_raw_frame(job):
    async def events():
        yield {"type": "tool_call.started", "call_id": "m", "tool_name": "perception.calibrate"}
        yield {"type": "tool_call.output", "call_id": "m", "exit_code": 0, "data": {
            "start": 5, "end": 7, "camera": "镜头平移，红色衣服", "images": ["motion/heat.jpg"]}}
        yield {"type": "assistant.message.delta", "delta": "镜头平移时出现红色衣服 [画面 00:06]。"}
        yield {"type": "run.completed"}

    output = collect(evidence.with_evidence(events(), job))
    claim, = output[-1]["claim_verification"]["claims"]
    assert "heatmap" in claim["evidence_types"] and claim["assessment"] == "insufficient"
    assert not output[-2]["items"][0]["ok"]


def test_unanimous_uncited_claim_is_blocked_and_progress_remains_live(job):
    async def events():
        yield {"type": "progress.update", "step": "检查"}
        yield {"type": "assistant.message.delta", "delta": "所有人都同意。"}
        yield {"type": "run.completed", "agent_state": {"stages_agreed": True}}

    progress, message, done = collect(evidence.with_evidence(events(), job))
    assert progress["type"] == "progress.update" and "未证实" in message["delta"]
    assert done["claim_verification"]["blocked"]


def test_context_correction_from_elsewhere_is_not_primary_evidence(job):
    job.transcript.segments[0] = Segment(EARLY, EARLY + 3, "统一与称帝", original_text="春申君与李园妹妹")
    assert verify_answer_claims(job, WRONG)["blocked"]
    assert not verify_answer_claims(job, VALID)["blocked"]


def test_repaired_claim_does_not_count_as_a_false_pass_of_the_original(job):
    result = verify_answer_claims(job, WRONG, labels={"c1": "contradicted"},
                                  recheck_fn=lambda _: Recheck(FIXED))
    assert result["metrics"]["false_pass_rate"] == 0 and result["metrics"]["support_rate"] == 1


def test_fenced_code_blocks_are_never_mutated_with_unverified_labels(job):
    answer = '示例说明 [原声 460:00]。\n```python\nprint("hello")\nx = 1 + 2\n```\n'
    result = verify_answer_claims(job, answer)
    assert '```python\nprint("hello")\nx = 1 + 2\n```' in result["answer"]
    assert 'print("hello")（未证实）' not in result["answer"]
    assert '```python（未证实）' not in result["answer"]


def test_numeric_decimal_points_and_signs_are_preserved(job):
    job.transcript.segments.append(Segment(5.0, 8.0, "温度为1.5度，室外温度为-5度"))
    assert verify_answer_claims(job, "温度为15度 [原声 00:05]。")["blocked"]
    assert verify_answer_claims(job, "室外温度为5度 [原声 00:05]。")["blocked"]
    assert not verify_answer_claims(job, "温度为1.5度 [原声 00:05]。")["blocked"]
    assert not verify_answer_claims(job, "室外温度为-5度 [原声 00:05]。")["blocked"]


def test_attributed_quotation_with_modal_word_is_not_misclassified_as_inference(job):
    job.transcript.segments.append(Segment(5.0, 8.0, "明天可能下雨"))
    res = verify_answer_claims(job, "旁白「明天可能下雨」 [原声 00:05]。")
    assert not res["blocked"]
    assert res["claims"][0]["verdict"] == "supported"
    assert res["claims"][0]["perspective"] != "inference"
    assert "[推断]" not in res["answer"]


def test_extra_and_crop_frames_inspected_by_active_tools_resolve_vision_cache(job):
    from hashlib import sha256
    import json
    from modules.agent.run import encode_jpeg
    from modules.llm.vision import VISION_CACHE_FILE

    extra_dir = job.root / "extra"
    crops_dir = job.root / "crops"
    extra_dir.mkdir(parents=True, exist_ok=True)
    crops_dir.mkdir(parents=True, exist_ok=True)
    pause_img = extra_dir / "pause_12.jpg"
    crop_img = crops_dir / "crop_12.jpg"
    pause_img.write_bytes(b"\xff\xd8pause-frame-bytes\xff\xd9")
    crop_img.write_bytes(b"\xff\xd8crop-frame-bytes\xff\xd9")
    pause_hash = sha256(("data:image/jpeg;base64," + encode_jpeg(pause_img)).encode()).hexdigest()
    crop_hash = sha256(("data:image/jpeg;base64," + encode_jpeg(crop_img)).encode()).hexdigest()
    (job.root / VISION_CACHE_FILE).write_text(json.dumps({
        f"vl:{pause_hash}": "画面出现蓝色警示牌",
        f"vl:{crop_hash}": "标签写着电压220V",
    }), encoding="utf-8")

    async def events():
        yield {"type": "tool_call.started", "call_id": "p1", "tool_name": "player.pause_at"}
        yield {"type": "tool_call.output", "call_id": "p1", "exit_code": 0, "data": {
            "timestamp": 12.0, "frames": [f"/api/link-jobs/{job.id}/extra/pause_12.jpg"], "ocr_lines": []}}
        yield {"type": "tool_call.started", "call_id": "c1", "tool_name": "player.crop_zoom"}
        yield {"type": "tool_call.output", "call_id": "c1", "exit_code": 0, "data": {
            "timestamp": 12.0, "frames": [f"/api/link-jobs/{job.id}/crops/crop_12.jpg"]}}
        yield {"type": "assistant.message.delta", "delta": "画面出现蓝色警示牌 [画面 00:12]。标签写着电压220V [画面 00:12]。"}
        yield {"type": "run.completed"}

    output = collect(evidence.with_evidence(events(), job))
    report = output[-1]["claim_verification"]
    assert not report["blocked"], report
    assert [c["verdict"] for c in report["claims"]] == ["supported", "supported"]


def test_replay_nested_paths_and_times_resolve_vision_cache_with_containment(job, tmp_path):
    from modules.agent.claim_verifier import _resolve_job_frame_path
    from modules.agent.run import encode_jpeg

    plan_key = "0001200-0001400-4"
    replay_dir = job.root / "replay" / plan_key
    replay_dir.mkdir(parents=True, exist_ok=True)
    f0 = replay_dir / "00.jpg"
    f1 = replay_dir / "01.jpg"
    f0.write_bytes(b"\xff\xd8replay-frame-12\xff\xd9")
    f1.write_bytes(b"\xff\xd8replay-frame-14\xff\xd9")
    h0 = sha256(("data:image/jpeg;base64," + encode_jpeg(f0)).encode()).hexdigest()
    h1 = sha256(("data:image/jpeg;base64," + encode_jpeg(f1)).encode()).hexdigest()
    (job.root / VISION_CACHE_FILE).write_text(json.dumps({
        f"vl:{h0}": "绿色进度条",
        f"vl:{h1}": "红色警告弹窗",
    }), encoding="utf-8")

    # Containment and job-id checks
    outside = tmp_path / "outside.jpg"
    outside.write_bytes(b"secret")
    escape_link = replay_dir / "escape.jpg"
    escape_link.symlink_to(outside)
    assert _resolve_job_frame_path(job, f"/api/link-jobs/{job.id}/replay/{plan_key}/01.jpg") == f1.resolve()
    assert _resolve_job_frame_path(job, f"/api/link-jobs/{job.id}/replay/{plan_key}/escape.jpg") is None
    assert _resolve_job_frame_path(job, f"/api/link-jobs/{job.id}/replay/../outside.jpg") is None
    assert _resolve_job_frame_path(job, f"/api/link-jobs/other-job/replay/{plan_key}/01.jpg") is None

    async def events():
        yield {"type": "tool_call.started", "call_id": "r1", "tool_name": "player.rewind_slowmo"}
        yield {"type": "tool_call.output", "call_id": "r1", "exit_code": 0, "data": {
            "start": 12.0, "end": 14.0, "fps": 1.0, "times": [12.0, 14.0],
            "frames": [
                f"/api/link-jobs/{job.id}/replay/{plan_key}/00.jpg",
                f"/api/link-jobs/{job.id}/replay/{plan_key}/01.jpg",
            ],
        }}
        yield {"type": "assistant.message.delta",
               "delta": "红色警告弹窗 [画面 00:14]。红色警告弹窗 [画面 00:12]。"}
        yield {"type": "run.completed"}

    output = collect(evidence.with_evidence(events(), job))
    c_ok, c_wrong = output[-1]["claim_verification"]["claims"]
    assert c_ok["verdict"] == "supported"
    assert c_wrong["assessment"] == "contradicted"


def test_attributed_dialogue_accepts_explicit_screentext_citation_but_excludes_heatmap(job):
    job.transcript = Transcript("disabled")
    job.screentext = ScreenText("done", segments=[
        Caption(5.0, 6.0, "你好", "bottom"),
        Caption(7.0, 8.0, "明天可能下雨", "bottom"),
    ])

    ok_narrator = verify_answer_claims(job, "旁白「你好」 [画面文字 00:05]。")
    assert not ok_narrator["blocked"], ok_narrator
    assert ok_narrator["claims"][0]["verdict"] == "supported"

    ok_dialogue = verify_answer_claims(job, "台词「你好」 [画面文字 00:05]。")
    assert not ok_dialogue["blocked"], ok_dialogue
    assert ok_dialogue["claims"][0]["verdict"] == "supported"

    ok_modal = verify_answer_claims(job, "旁白「明天可能下雨」 [画面文字 00:07]。")
    assert not ok_modal["blocked"], ok_modal
    assert ok_modal["claims"][0]["perspective"] != "inference"

    # Must still reject misattributed [原声] when ASR is absent and reject heatmaps.
    wrong_channel = verify_answer_claims(job, "旁白「你好」 [原声 00:05]。")
    assert wrong_channel["blocked"]
    assert wrong_channel["claims"][0]["assessment"] == "insufficient"

    heat = Material("heatmap", 4.0, 6.0, "你好", "motion/trail.jpg")
    wrong_heat = verify_answer_claims(job, "旁白「你好」 [画面 00:05]。", materials=[heat])
    assert wrong_heat["blocked"]
    assert wrong_heat["claims"][0]["assessment"] == "insufficient"


def test_factual_clock_values_are_preserved_when_citations_are_removed(job):
    job.transcript.segments.extend([
        Segment(5.0, 7.0, "会议在10:00开始"),
        Segment(10.0, 12.0, "会议开始"),
    ])
    ok = verify_answer_claims(job, "会议在10:00开始 [原声 00:05]。")
    assert not ok["blocked"], ok
    assert ok["claims"][0]["verdict"] == "supported"

    wrong_time = verify_answer_claims(job, "会议在10:05开始 [原声 00:05]。")
    assert wrong_time["blocked"]

    unsupported_time = verify_answer_claims(job, "会议10:00开始 [原声 00:10]。")
    assert unsupported_time["blocked"]

    # Bare span fallback (no bracketed marker) still extracts the citation clock.
    bare = verify_answer_claims(job, "秦国统一六国 524:51。")
    assert not bare["blocked"], bare


def test_trailing_denials_block_affirmative_claims_without_false_positives(job):
    job.transcript.segments.extend([
        Segment(5.0, 7.0, "秦国统一六国的说法不实"),
        Segment(10.0, 12.0, "秦国统一六国是谣言"),
        Segment(15.0, 17.0, "秦国统一六国并不存在"),
        Segment(20.0, 22.0, "秦国统一六国被辟谣"),
        Segment(25.0, 27.0, "秦国统一六国，齐国没有统一"),
        Segment(30.0, 32.0, "秦国统一六国后不再分裂"),
    ])
    for stamp in ("00:05", "00:10", "00:15", "00:20"):
        res = verify_answer_claims(job, f"秦国统一六国 [原声 {stamp}]。")
        assert res["blocked"], (stamp, res)
        assert res["claims"][0]["assessment"] == "contradicted", (stamp, res)
        assert res["claims"][0]["reason"] == "negated_in_material", (stamp, res)

    assert not verify_answer_claims(job, "秦国统一六国的说法不实 [原声 00:05]。")["blocked"]
    assert not verify_answer_claims(job, "秦国统一六国是谣言 [原声 00:10]。")["blocked"]
    assert not verify_answer_claims(job, "秦国统一六国 [原声 00:25]。")["blocked"]
    assert not verify_answer_claims(job, "秦国统一六国 [原声 00:30]。")["blocked"]


def test_forward_playback_tools_collect_extra_frames_with_returned_secs_only(job):
    from modules.agent.run import encode_jpeg

    extra_dir = job.root / "extra"
    extra_dir.mkdir(parents=True, exist_ok=True)
    step_img = extra_dir / "step_4.jpg"
    ff_img = extra_dir / "ff_29.jpg"
    step_img.write_bytes(b"\xff\xd8step-frame-4\xff\xd9")
    ff_img.write_bytes(b"\xff\xd8ff-frame-29\xff\xd9")
    h_step = sha256(("data:image/jpeg;base64," + encode_jpeg(step_img)).encode()).hexdigest()
    h_ff = sha256(("data:image/jpeg;base64," + encode_jpeg(ff_img)).encode()).hexdigest()
    (job.root / VISION_CACHE_FILE).write_text(json.dumps({
        f"vl:{h_step}": "白色菜单展开",
        f"vl:{h_ff}": "蓝色完成图标",
    }), encoding="utf-8")

    async def events():
        yield {"type": "tool_call.started", "call_id": "s1", "tool_name": "player.step_forward"}
        yield {"type": "tool_call.output", "call_id": "s1", "exit_code": 0, "data": {
            "start": 0.0, "end": 10.0, "secs": [4.0],
            "frames": [f"/api/link-jobs/{job.id}/extra/step_4.jpg"],
        }}
        yield {"type": "tool_call.started", "call_id": "f1", "tool_name": "player.fast_forward"}
        yield {"type": "tool_call.output", "call_id": "f1", "exit_code": 0, "data": {
            "start": 10.0, "end": 30.0, "secs": [29.0],
            "frames": [f"/api/link-jobs/{job.id}/extra/ff_29.jpg"],
        }}
        yield {"type": "assistant.message.delta",
               "delta": "白色菜单展开 [画面 00:04]。蓝色完成图标 [画面 00:29]。蓝色完成图标 [画面 00:10]。"}
        yield {"type": "run.completed"}

    output = collect(evidence.with_evidence(events(), job))
    c_step, c_ff, c_skipped = output[-1]["claim_verification"]["claims"]
    assert c_step["verdict"] == "supported"
    assert c_ff["verdict"] == "supported"
    assert c_skipped["assessment"] == "insufficient"


def test_active_tool_ocr_preserves_screentext_provenance_for_pause_and_calibrate(job):
    job.screentext = ScreenText("disabled")

    async def events():
        yield {"type": "tool_call.started", "call_id": "p1", "tool_name": "player.pause_at"}
        yield {"type": "tool_call.output", "call_id": "p1", "exit_code": 0, "data": {
            "timestamp": 5.0, "start": 5.0, "end": 5.0,
            "frames": [f"/api/link-jobs/{job.id}/extra/p5.jpg"],
            "ocr_lines": ["「导出按钮」（置信度 0.98，bbox=[0,0,1,1]）"],
        }}
        yield {"type": "tool_call.started", "call_id": "c1", "tool_name": "perception.calibrate"}
        yield {"type": "tool_call.output", "call_id": "c1", "exit_code": 0, "data": {
            "mode": "screen_ocr", "start": 7.0, "end": 9.0,
            "images": [f"/api/link-jobs/{job.id}/extra/c8.jpg"],
            "ocr_lines": ["[00:08] 「确认提交」（置信度 0.95）"],
        }}
        yield {"type": "assistant.message.delta",
               "delta": "导出按钮 [画面文字 00:05]。确认提交 [画面文字 00:08]。"}
        yield {"type": "run.completed"}

    output = collect(evidence.with_evidence(events(), job))
    report = output[-1]["claim_verification"]
    assert not report["blocked"], report
    assert [c["verdict"] for c in report["claims"]] == ["supported", "supported"]
    checked = next(e for e in output if e["type"] == "evidence.checked")
    assert all(item["ok"] for item in checked["items"]), checked


def test_first_whole_video_uncited_answer_is_verified_and_marked_unverified(job, monkeypatch):
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")
    job.transcript.segments.append(Segment(5.0, 8.0, "蓝色汽车"))

    class Client:
        config = SimpleNamespace(model="offline", tools_supported=False)

        async def stream(self, messages, usage, **kwargs):
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 10, 10, "stop"
            yield "红色汽车。"

    stream = run_agent(job, Client(), "视频里出现了什么车？", web=False, papers=False)
    events = collect(evidence.with_evidence(stream, job))
    done = events[-1]
    assert done["type"] == "run.completed"
    assert done.get("is_followup") is False
    assert done["claim_verification"]["blocked"] is True
    assert "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta") == "红色汽车（未证实）。"


def test_conjoined_subjects_preserve_shared_predicate_across_citations(job):
    job.transcript.segments.extend([
        Segment(5.0, 7.0, "秦国没有统一六国"),
        Segment(10.0, 12.0, "齐国统一六国"),
    ])
    res = verify_answer_claims(job, "秦国和齐国统一六国 [原声 00:05] [原声 00:10]。")
    assert res["blocked"], res
    assert res["claims"][0]["assessment"] == "contradicted"

    # Independent balanced assertions still split cleanly across two citations.
    assert not verify_answer_claims(job, FIXED)["blocked"]

