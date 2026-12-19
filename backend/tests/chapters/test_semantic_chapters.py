"""#316: sub-segments inside the parent chapters, and quotes that are about the chapter's title.

The two wrong pairs and their times come from the issue. The surrounding sentences are written for
these tests; they are not an export of the original transcript.
"""
import asyncio
import time
from types import SimpleNamespace

import pytest

from modules.agent.evidence import with_evidence
from modules.agent.run import IMPORT_OVERVIEW_PROMPT, run_agent
from modules.chapters import Chapter, load, run_chapters, save, semantic, split
from modules.chapters.router import ChapterService
from modules.chapters.task import write_record
from modules.chapters.semantic import CONSERVATIVE, PENDING, VERIFIED, align, evaluate, index_chapters, select_quote
from modules.frames import FrameJob, cuts
from modules.screentext import ScreenText
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo

DURATION = 31633.834
SPANS = split.segment(DURATION)
MALING, GAOJIANLI = 4, 14          # the parent chapters that contain 158:36 and 514:00
SHANGYANG_AT, JINGKE_AT = 9516.0, 30840.0
SHANGYANG = "商鞅变法的故事传遍秦国大道"
JINGKE = "荆轲刺秦王的时候图穷匕见"


def talk(start, *lines, step=4.0):
    """Consecutive speech with short pauses that do not count as silence."""
    return [(start + i * step, start + i * step + step - .5, line) for i, line in enumerate(lines)]


def chapter(start, end, title, summary=""):
    return {"start": start, "end": end, "title": title, "summary": summary}


def parents(**titles):
    return [chapter(a, b, titles.get(f"c{i}", f"第 {i + 1} 章")) for i, (a, b) in enumerate(SPANS)]


def rows_of(*groups):
    return semantic.timed_rows([row for group in groups for row in group])


# --- the two pairs from the issue ----------------------------------------------------------
@pytest.mark.parametrize("title, quote, expected", [
    ("马陵道故事", SHANGYANG, False),
    ("高渐离刺秦", JINGKE, False),
    # Naming the person is not enough when somebody else does the deed.
    ("高渐离刺秦", "荆轲刺秦王的时候高渐离在易水送行", False),
    ("高渐离刺秦", "高渐离的好友荆轲刺秦王", False),
    ("马陵道故事", "孙膑在马陵设下埋伏等着庞涓", True),
    ("高渐离刺秦", "高渐离举起灌了铅的筑砸向秦始皇", True),
    ("高渐离刺秦", "荆轲死后高渐离决定刺杀秦始皇", True),
    ("荆轲刺秦", JINGKE, True),
    ("商鞅变法", "卫鞅在秦国推行新法", True),
    ("Blender 导出设置", "点文件菜单选择导出", True),
])
def test_alignment_is_about_who_and_what_not_shared_characters(title, quote, expected):
    assert align(title, quote).ok is expected


@pytest.mark.parametrize("title, similar", [
    ("张仪连横", "张良献计"), ("李斯与韩非", "李牧守边"), ("公孙衍合纵", "公孙龙说白马非马"),
    ("孙膑减灶", "孙武练兵"), ("秦惠文王", "赵惠文王得到和氏璧"), ("长平之战", "赤壁之战曹操大败"),
    ("商鞅变法", "吴起在楚国变法"),
])
def test_similar_names_and_shared_event_words_do_not_match(title, similar):
    assert not align(title, similar).ok


def test_three_rates_are_reported_separately():
    transcript = [(SHANGYANG_AT, SHANGYANG_AT + 4, SHANGYANG), (JINGKE_AT, JINGKE_AT + 4, JINGKE),
                  *talk(9000, "孙膑在马陵设下埋伏"), *talk(30000, "高渐离举起灌了铅的筑砸向秦始皇"),
                  *talk(100, "今天先讲西周的分封制度")]
    maling, gao = SPANS[MALING], SPANS[GAOJIANLI]

    def sample(span, title, at, quote, same):
        return dict(start=span[0], end=span[1], title=title, quote=quote, quote_start=at, same_topic=same)

    wrong = [sample(maling, "马陵道故事", SHANGYANG_AT, SHANGYANG, False),
             sample(gao, "高渐离刺秦", JINGKE_AT, JINGKE, False)]
    right = [sample(maling, "马陵道故事", 9000, "孙膑在马陵设下埋伏", True),
             sample(gao, "高渐离刺秦", 30000, "高渐离举起灌了铅的筑砸向秦始皇", True),
             sample(SPANS[0], "西周分封", 100, "今天先讲西周的分封制度", True)]

    # Exactly what the issue reports: perfect location and wording, wrong subject.
    report = evaluate(wrong, transcript)
    assert report["time_localization_rate"] == report["verbatim_match_rate"] == 1.0
    assert report["title_semantic_alignment_rate"] == 0.0

    report = evaluate(wrong + right, transcript)
    assert (report["time_localization_rate"], report["verbatim_match_rate"]) == (1.0, 1.0)
    assert report["title_semantic_alignment_rate"] == 0.6
    assert report["checker_agreement_rate"] == 1.0

    # Each rate moves alone: right words at the wrong time, then reworded speech at the right time.
    late = evaluate([{**right[0], "quote_start": SHANGYANG_AT}], transcript)
    assert (late["time_localization_rate"], late["verbatim_match_rate"], late["title_semantic_alignment_rate"]) == (0, 1, 1)
    reworded = evaluate([{**right[0], "quote": "孙膑在马陵设下了埋伏"}], transcript)
    assert (reworded["time_localization_rate"], reworded["verbatim_match_rate"],
            reworded["title_semantic_alignment_rate"]) == (1, 0, 1)

    empty = evaluate([{**right[0], "quote": None, "quote_start": None}], transcript)
    assert empty["pending"] == 1 and empty["verbatim_match_rate"] is None


# --- choosing again inside the chapter -----------------------------------------------------
def test_reselects_inside_the_chapter():
    transcript = [(SHANGYANG_AT, SHANGYANG_AT + 4, SHANGYANG), *talk(9900, "庞涓带兵追进了马陵道", "孙膑的伏兵万箭齐发"),
                  *talk(29600, "高渐离把铅灌进筑里", "他举起筑砸向秦始皇"), (JINGKE_AT, JINGKE_AT + 4, JINGKE)]
    indexed = index_chapters(parents(c4="马陵道故事", c14="高渐离刺秦"), transcript)
    maling, gao = indexed[MALING], indexed[GAOJIANLI]
    assert maling["evidence_status"] == gao["evidence_status"] == VERIFIED
    assert "马陵道" in maling["quote"] and maling["quote_start"] == 9900
    assert gao["quote"].startswith("高渐离") and gao["quote_start"] == 29600
    report = evaluate([maling, gao], transcript)
    assert report["title_semantic_alignment_rate"] == report["verbatim_match_rate"] == report["time_localization_rate"] == 1


def test_no_material_means_a_conservative_title_and_nothing_borrowed_from_neighbours():
    a, b = SPANS[MALING]
    transcript = [*talk(a - 40, "孙膑在马陵道设下埋伏"), (a - 2, a + 3, "马陵道伏击庞涓"),
                  (SHANGYANG_AT, SHANGYANG_AT + 4, SHANGYANG), *talk(b + 1, "马陵道之后魏国衰落")]
    chosen = index_chapters(parents(c4="马陵道故事"), transcript)[MALING]
    assert chosen["title"] == "马陵道故事"           # the parent navigation is not rewritten
    assert chosen["evidence_status"] == CONSERVATIVE
    assert chosen["quote"] == SHANGYANG and chosen["conservative_title"] in SHANGYANG
    assert all("马陵" not in (s["quote"] or "") for s in chosen["subsegments"])
    assert all(a <= s["quote_start"] < b for s in chosen["subsegments"] if s["quote"])


def test_empty_chapter_is_pending_evidence():
    chosen = index_chapters(parents(c4="马陵道故事"), talk(SPANS[MALING][1] + 5, "孙膑在马陵道设下埋伏"))[MALING]
    assert chosen["evidence_status"] == PENDING and chosen["quote"] is None
    assert {s["evidence_status"] for s in chosen["subsegments"]} == {PENDING}


# --- ids, parents, versions, incremental updates -------------------------------------------
def corpus():
    return [row for i, (a, _) in enumerate(SPANS) for row in talk(a + 5, f"第{i}段开始讲述", *["诸侯之间互相征伐"] * 20)]


def test_subsegments_cover_their_parent_and_carry_every_field():
    indexed = index_chapters(parents(), corpus(), cuts=range(0, int(DURATION), 50))
    assert [(c["start"], c["end"]) for c in indexed] == SPANS
    ids = [c["id"] for c in indexed] + [s["id"] for c in indexed for s in c["subsegments"]]
    assert len(ids) == len(set(ids))
    for c in indexed:
        parts = c["subsegments"]
        assert (parts[0]["start_sec"], parts[-1]["end_sec"]) == (c["start"], pytest.approx(c["end"], abs=.01))
        assert all(x["end_sec"] == y["start_sec"] for x, y in zip(parts, parts[1:]))
        for part in parts:
            assert {"id", "parent_chapter_id", "start_sec", "end_sec", "title", "quote", "evidence_status",
                    "index_version"} <= part.keys()
            assert part["parent_chapter_id"] == c["id"] and part["index_version"] == c["index_version"]
            assert part["title"] and part["evidence_status"] in {VERIFIED, PENDING, CONSERVATIVE}
    assert index_chapters(parents(), corpus(), cuts=range(0, int(DURATION), 50)) == indexed


def test_late_chunk_only_touches_its_own_chapter():
    before = index_chapters(parents(), corpus())
    late = talk(SPANS[3][0] + 700, *["孙膑在马陵道设下埋伏"] * 8)
    after = index_chapters(parents(), corpus() + late, previous=before)
    assert [i for i in range(len(SPANS)) if after[i] != before[i]] == [3]
    assert after[3]["id"] == before[3]["id"] and after[3]["index_version"] != before[3]["index_version"]
    kept = {s["id"] for s in before[3]["subsegments"]} & {s["id"] for s in after[3]["subsegments"]}
    assert kept, "the part of the chapter that did not change keeps its jump target"
    # Without the previous record the other chapters still get the same ids.
    assert [c["id"] for c in index_chapters(parents(), corpus() + late)] == [c["id"] for c in before]


def test_moved_boundary_and_new_title_keep_ids():
    before = index_chapters(parents(), corpus())
    moved = parents(c7="诸侯征伐")
    moved[2]["end"] = moved[3]["start"] = SPANS[3][0] + 12
    after = index_chapters(moved, corpus(), previous=before)
    assert [c["id"] for c in after] == [c["id"] for c in before]
    assert [i for i in range(len(SPANS)) if after[i] != before[i]] == [2, 3, 7]
    assert [s["id"] for s in after[7]["subsegments"]] == [s["id"] for s in before[7]["subsegments"]]


def test_split_chapter_never_produces_duplicate_ids():
    before = index_chapters([chapter(0, 100, "甲"), chapter(100, 200, "乙")], [])
    after = index_chapters([chapter(0, 20, "新"), chapter(20, 100, "甲"), chapter(100, 200, "乙")], [], previous=before)
    assert [after[1]["id"], after[2]["id"]] == [c["id"] for c in before]
    assert len({c["id"] for c in after}) == 3


# --- where sub-segments begin --------------------------------------------------------------
def test_people_change_starts_a_subsegment():
    first = talk(0, *["商鞅推行新法奖励耕战", "商鞅徙木立信取信于民", "商鞅废除井田制度"] * 4)
    second = talk(48, *["孙膑减少军灶引诱追兵", "孙膑判断庞涓天黑赶到", "孙膑命弓弩手埋伏"] * 4)
    indexed = index_chapters([chapter(0, 96, "商鞅变法")], first + second)[0]
    assert 48 in [s["start_sec"] for s in indexed["subsegments"]]
    by_start = {s["start_sec"]: s for s in indexed["subsegments"]}
    assert by_start[0]["evidence_status"] == VERIFIED
    assert by_start[48]["evidence_status"] == CONSERVATIVE and "孙膑" in by_start[48]["title"]


def test_pause_and_shot_change_start_a_subsegment():
    speech = [*talk(0, "先看一下界面布局", "左边是工具栏", "右边是属性面板", "顶部有菜单", "鼠标中键旋转", "滚轮负责缩放"),
              *talk(30, "新建立方体", "按下快捷键挤出", "然后倒角", "检查法线方向", "最后平滑着色", "保存工程")]
    spans = semantic.subsegment_spans(0, 60, semantic.timed_rows(speech), [29.5])
    assert [a for a, _ in spans] == [0, 30]


def test_long_talk_without_signals_is_still_divided():
    speech = talk(0, *["诸侯之间互相征伐"] * 500)
    spans = semantic.subsegment_spans(0, 2000, semantic.timed_rows(speech))
    assert 2 <= len(spans) <= semantic.MAX_SUBSEGMENTS
    assert max(b - a for a, b in spans) <= semantic.LONG_SUBSEGMENT


# --- edge cases ----------------------------------------------------------------------------
def test_intro_recap_is_not_evidence_for_the_chapter():
    recap = talk(0, "上集我们讲到马陵道之战", "孙膑在马陵道大败庞涓")
    body = talk(8, "今天来看商鞅变法", "商鞅在秦国推行新法", "奖励耕战废除井田")
    rows = rows_of(recap, body)
    assert semantic.recap_mask(rows) == [True, True, False, False, False]
    wrong = select_quote("马陵道故事", rows)
    assert wrong.status == CONSERVATIVE and "马陵" not in wrong.excerpt.text
    right = select_quote("商鞅变法", rows)
    assert right.status == VERIFIED and right.excerpt.start >= 8
    assert "马陵" in select_quote("前情回顾：马陵道", rows).excerpt.text


def test_chapter_that_only_mentions_the_topic_in_a_recap_stays_unverified():
    assert select_quote("马陵道故事", rows_of(talk(0, "前面我们讲过马陵道的故事"))).status == CONSERVATIVE


def test_flashback_does_not_replace_the_main_story():
    rows = rows_of(talk(0, "当年荆轲刺秦王失败以后", "高渐离隐姓埋名给人做工"),
                   talk(20, "高渐离被召进宫中击筑", "高渐离突然举筑砸向秦始皇"),
                   talk(40, "想当年高渐离送荆轲去刺秦王"))
    chosen = select_quote("高渐离刺秦", rows)
    assert chosen.status == VERIFIED and "砸向秦始皇" in chosen.excerpt.text
    only_flashback = select_quote("高渐离刺秦", rows_of(talk(0, "当年荆轲刺秦王失败以后", "秦王追捕荆轲的同党")))
    assert only_flashback.status == CONSERVATIVE


def test_short_video_has_one_subsegment():
    indexed = index_chapters([chapter(0, 18, "导出模型")], talk(1, "点文件菜单", "选择导出模型"))[0]
    assert [(s["start_sec"], s["end_sec"]) for s in indexed["subsegments"]] == [(0, 18)]
    assert indexed["evidence_status"] == VERIFIED
    assert index_chapters([], []) == []


def test_visual_only_chapter_follows_shot_changes_without_inventing_text():
    indexed = index_chapters([chapter(0, 360, "雪山航拍")], [], [], [5, 118, 130, 244])[0]
    assert [s["start_sec"] for s in indexed["subsegments"]] == [0, 118, 244]
    assert all(s["quote"] is None and s["evidence_status"] == PENDING for s in indexed["subsegments"])
    assert indexed["evidence_status"] == PENDING


def test_screen_text_alone_can_be_the_evidence():
    indexed = index_chapters([chapter(0, 60, "马陵之战")], [], [(10, 14, "马陵之战 公元前341年")])[0]
    assert indexed["evidence_status"] == VERIFIED and indexed["quote_kind"] == "画面文字"


def test_long_silence_is_its_own_pending_subsegment():
    speech = talk(0, "先把模型摆好", "打开渲染设置") + talk(400, "渲染已经完成", "检查一下噪点") + [(500, 500, "完")]
    indexed = index_chapters([chapter(0, 600, "渲染设置")], speech)[0]
    silent = [s for s in indexed["subsegments"] if s["quote"] is None]
    assert [(s["start_sec"], s["end_sec"]) for s in silent] == [(7.5, 400), (407.5, 500), (501, 600)]
    assert all(s["evidence_status"] == PENDING for s in silent)
    assert "完" in [s["quote"] for s in indexed["subsegments"]]


# --- with, without and losing the vector service -------------------------------------------
def test_vectors_may_support_a_paraphrase_but_never_another_person():
    def certain(text, candidates):
        return [1.0] * len(candidates)

    rows = rows_of(talk(0, "把零件一个个拼到一起"))
    assert select_quote("组装机械臂", rows).status == CONSERVATIVE
    assert select_quote("组装机械臂", rows, similarity=certain).status == VERIFIED
    assert select_quote("高渐离刺秦", rows_of(talk(0, JINGKE)), similarity=certain).status == CONSERVATIVE


def test_failed_vector_service_gives_the_offline_result_after_one_attempt():
    calls = []

    def down(text, candidates):
        calls.append(text)
        raise ConnectionError("no vector service")

    record = {"status": "done", "chapters": parents(c4="组装机械臂", c5="旋转镜头")}
    offline = semantic.attach(record, corpus())
    degraded = semantic.attach(record, corpus(), similarity=down)
    assert len(calls) == 1
    assert degraded["semantic"]["vector"] == "degraded" and offline["semantic"]["vector"] == "off"
    strip = [{k: v for k, v in c.items() if k not in ("index_version", "subsegments")} for c in degraded["chapters"]]
    assert strip == [{k: v for k, v in c.items() if k not in ("index_version", "subsegments")}
                     for c in offline["chapters"]]
    assert [[(s["id"], s["quote"]) for s in c["subsegments"]] for c in degraded["chapters"]] == \
           [[(s["id"], s["quote"]) for s in c["subsegments"]] for c in offline["chapters"]]


def test_offline_index_of_a_nine_hour_transcript_is_fast_and_opens_no_connection(monkeypatch):
    import socket

    def refuse(*args, **kwargs):
        raise AssertionError("the offline path opened a connection")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    words = ["诸侯之间互相征伐", "商鞅推行新法", "孙膑设下埋伏", "荆轲带着地图入宫", "高渐离在易水边击筑", "百姓安居乐业"]
    transcript = [(t, t + 2.5, f"{words[t // 90 % 6]}{words[t // 3 % 6]}{t}") for t in range(0, int(DURATION) - 3, 3)]
    chapters = parents(c4="马陵道故事", c14="高渐离刺秦")
    started = time.perf_counter()
    indexed = index_chapters(chapters, transcript, [], range(0, int(DURATION), 6))
    full = time.perf_counter() - started
    started = time.perf_counter()
    assert index_chapters(chapters, transcript, [], range(0, int(DURATION), 6), previous=indexed) == indexed
    again = time.perf_counter() - started
    print(f"index {len(transcript)} rows: {full * 1000:.0f} ms, unchanged: {again * 1000:.0f} ms")
    assert full < 5 and again < full


def test_index_failure_keeps_the_parent_chapters(monkeypatch):
    def broken(*args, **kwargs):
        raise RuntimeError("bug")

    monkeypatch.setattr(semantic, "index_chapters", broken)
    record = {"status": "done", "chapters": [chapter(0, 60, "开头")]}
    assert semantic.attach(record, []) == record


# --- in the product ------------------------------------------------------------------------
@pytest.fixture
def job(tmp_path):
    job = FrameJob("long", ResolvedVideo("local", "fixture", "local://fixture", "历史", DURATION, []),
                   None, tmp_path, count=4)
    job.transcript, job.screentext = Transcript("done"), ScreenText("disabled")
    for slot in job.slots:
        slot.status = "missing"
    cuts.save(tmp_path, "done", [])
    return job


def test_run_chapters_stores_the_index_next_to_the_unchanged_navigation(tmp_path):
    transcript = talk(0, *["商鞅在秦国推行新法"] * 20)
    record = asyncio.run(run_chapters(tmp_path, transcript, [], None, 80))
    assert load(tmp_path) == record and record["semantic"]["schema"] == semantic.SCHEMA
    assert [(c["start"], c["end"]) for c in record["chapters"]] == split.segment(80, (), transcript)
    assert all({"title", "summary", "id", "subsegments"} <= c.keys() for c in record["chapters"])


def overview(job):
    client = SimpleNamespace(config=SimpleNamespace(model="unused", tools_supported=True))

    async def collect():
        stream = run_agent(job, client, IMPORT_OVERVIEW_PROMPT, swarm=True, web=False, papers=False, history=[])
        return [event async for event in with_evidence(stream, job, IMPORT_OVERVIEW_PROMPT)]

    events = asyncio.run(collect())
    assert all(e["summary"]["failed"] == 0 for e in events if e["type"] == "evidence.checked")
    return "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")


def test_overview_no_longer_presents_the_issue_quotes_as_support(job):
    speech = corpus() + [(SHANGYANG_AT, SHANGYANG_AT + 4, SHANGYANG), (JINGKE_AT, JINGKE_AT + 4, JINGKE)]
    titles = [Chapter(a, b, {MALING: "马陵道故事", GAOJIANLI: "高渐离刺秦"}.get(i, f"第 {i + 1} 章"), "")
              for i, (a, b) in enumerate(SPANS)]
    save(job.root, "done", titles)
    job.transcript.segments = [Segment(*row) for row in sorted(speech)]
    text = overview(job)
    assert "目录「马陵道故事」待补证据，本章原文 [原声 " in text
    assert "目录「高渐离刺秦」待补证据，本章原文 [原声 " in text

    speech += [*talk(9900, "孙膑在马陵道伏击庞涓"), *talk(31000, "高渐离举起筑砸向秦始皇")]
    job.transcript.segments = [Segment(*row) for row in sorted(speech)]
    text = overview(job)
    assert "目录「马陵道故事」 [原声 165:00] 「孙膑在马陵道伏击庞涓」" in text
    assert "目录「高渐离刺秦」 [原声 516:40] 「高渐离举起筑砸向秦始皇」" in text
    assert "待补证据" not in text


def test_late_text_refreshes_the_index_without_another_model_call(job):
    calls, pending = [], []

    class Client:
        async def stream(self, messages, usage, **kwargs):
            calls.append(messages)
            yield "\n".join(f"{'马陵道故事' if i == MALING else '诸侯征伐'}|摘要" for i in range(15))

    service = ChapterService(lambda _: job, pending.append, Client, set(), None)
    job.transcript.segments = [Segment(a + 5 + 4 * i, a + 8 + 4 * i, "诸侯之间互相征伐" * 4)
                               for a, _ in SPANS for i in range(10)]

    async def run():
        await service.build(job)
        first = (await service.get(job.id))["chapters"]
        assert first[MALING]["evidence_status"] == CONSERVATIVE
        # Beyond the 200 characters the model sees, so the titles need no new request.
        a, _ = SPANS[MALING]
        job.transcript.segments.append(Segment(a + 48, a + 52, "孙膑在马陵道设下埋伏"))
        response = await service.get(job.id)
        second = response["chapters"]
        assert not response["updating"] and len(calls) == 1 and pending == []
        assert second[MALING]["evidence_status"] == VERIFIED and second[MALING]["id"] == first[MALING]["id"]
        assert [i for i in range(len(first)) if first[i] != second[i]] == [MALING]
        assert load(job.root)["chapters"] == second

    asyncio.run(run())


def test_slow_index_refresh_does_not_restore_a_deleted_or_replaced_record(job, monkeypatch):
    service = ChapterService(lambda _: job, lambda coroutine: coroutine.close(), None, set(), None)
    record = save(job.root, "done", [Chapter(0, DURATION, "旧标题", "")])
    attach = semantic.attach

    def replaced_meanwhile(*args, **kwargs):
        save(job.root, "done", [Chapter(0, DURATION, "新标题", "")])
        service.builds[job.id] = service.builds.get(job.id, 0) + 1
        return attach(*args, **kwargs)

    monkeypatch.setattr(semantic, "attach", replaced_meanwhile)
    asyncio.run(service.refresh_index(job, record, service._written(job)))
    assert load(job.root)["chapters"][0]["title"] == "新标题"

    # A build that finishes between loading the record and indexing it wins as well.
    monkeypatch.setattr(semantic, "attach", attach)
    poll = service.poll_inputs

    async def built_during_poll(item):
        replaced_meanwhile(record, [])
        return (await poll(item))[0], ["transcript"]

    save(job.root, "done", [Chapter(0, DURATION, "旧标题", "")])
    write_record(job.root, {**load(job.root), "_generated_at": time.time()})
    monkeypatch.setattr(service, "poll_inputs", built_during_poll)
    asyncio.run(service.get(job.id))
    assert load(job.root)["chapters"][0]["title"] == "新标题"

    def deleted_meanwhile(*args, **kwargs):
        service.remove(job.id)
        (job.root / "chapters.json").unlink()
        return attach(*args, **kwargs)

    monkeypatch.setattr(semantic, "attach", deleted_meanwhile)
    asyncio.run(service.refresh_index(job, record, service._written(job)))
    assert load(job.root) is None


def test_named_event_must_be_present_before_verifying_person_event_title():
    shangyang = semantic.select_quote("商鞅变法", [semantic.Excerpt(10, 14, "商鞅被车裂")])
    assert shangyang.status == semantic.CONSERVATIVE
    assert shangyang.alignment.level != "aligned"

    gaojianli = semantic.select_quote("高渐离刺秦", [semantic.Excerpt(10, 14, "高渐离在秦国宫廷击筑")])
    assert gaojianli.status == semantic.CONSERVATIVE
    assert gaojianli.alignment.level != "aligned"

    # When the named event IS present for the named actor, it still verifies cleanly.
    verified = semantic.select_quote("高渐离刺秦", [semantic.Excerpt(10, 14, "高渐离举筑砸向秦王")])
    assert verified.status == semantic.VERIFIED

