"""More realistic sources: headings, repeated names, omissions and locally grounded loanwords."""
import pytest

from modules.screentext.merge import Caption
from modules.transcript import Segment, entity_review
from tests.recognition.test_entity_review import act, api  # noqa: F401


@pytest.mark.parametrize(("raw", "label", "wanted"), [
    ("等待资源时系统可能陷入死所。", "并发 · 关于死锁的说明", "等待资源时系统可能陷入死锁。"),
    ("这次我们参观的是里冰的故乡。", "古代治水者李冰生平", "这次我们参观的是李冰的故乡。"),
    ("光波的香味差随距离改变。", "讨论相位差与频率", "光波的相位差随距离改变。"),
    ("展示的是李世明的画像。", "秦王李世民生平", "展示的是李世民的画像。"),
    ("此处选用欧拉格朗日方程。", "欧拉拉格朗日方程", "此处选用欧拉拉格朗日方程。"),
    ("直接输入派森命令。", "当前环境 Python 3.12", "直接输入Python命令。"),
])
def test_slide_heading_only_proposes_and_always_links_its_local_evidence(raw, label, wanted):
    row = Segment(10, 14, raw)
    near = Caption(10, 12, label, "top")
    far = Caption(35, 36, label, "top")
    items = entity_review.inspect_entities([row], [near, far])
    hit = next((i for i in items if i["preview"] == wanted), None)
    assert hit is not None and hit["status"] == "pending"
    assert [e["start"] for e in hit["evidence"] if e["source"] == "screen"] == [10]
    assert not entity_review.inspect_entities([row], [far])


@pytest.mark.parametrize(("raw", "term", "wanted"), [
    ("诗人陶渊名常写田园。", "陶渊明", "诗人陶渊明常写田园。"),
    ("我们来画一条抛物县。", "抛物线", "我们来画一条抛物线。"),
    ("程序用壁包保留信息。", "闭包", "程序用闭包保留信息。"),
])
def test_repeated_technical_term_does_not_require_an_introduction_phrase(raw, term, wanted):
    rows = [Segment(0, 3, raw), Segment(10, 13, term + "是重点。"), Segment(20, 24, "最后复习" + term + "。")]
    assert not entity_review.inspect_entities(rows[:2], [])
    items = entity_review.inspect_entities(rows, [])
    assert any(i["preview"] == wanted and i["status"] == "pending" and
               [e["start"] for e in i["evidence"]] == [10, 20] for i in items)


def test_software_lexicon_is_local_and_a_context_word_is_not_a_license_to_invent():
    row = Segment(2, 5, "用杰森保存。")
    assert not entity_review.inspect_entities([row], [], ["Java"])
    assert not entity_review.inspect_entities([row], [Caption(2, 5, "JSONLoader", "top")])
    assert not entity_review.inspect_entities([Segment(0, 2, "电流用毫安")], [], ["毫安时"])
    assert not entity_review.inspect_entities([Segment(0, 2, "上次周一关门")], [Caption(0, 2, "新编周易导读", "top")])


def test_english_evidence_is_reviewed_saved_and_undone_with_the_original_unchanged(api):
    app, client, job = api
    raw = "先跑一下多客命令，再检查日志。"
    job.transcript.segments = [Segment(7, 10, raw)]
    job.screentext.segments.clear()
    first = act(client, 0, terms=["Docker", "VS Code", "C++", "Node.js", "Docker"])["entity_review"]
    assert first["terms"] == ["Docker", "VS Code", "C++", "Node.js"]
    item, = first["items"]
    assert item["status"] == "pending" and item["to"] == "Docker"
    assert job.transcript.segments[0].text == raw
    second = act(client, first["revision"], "accept", item)
    assert second["segments"][0]["text"] == raw.replace("多客", "Docker")
    restored = app.store.restore(job.id, None, job.root)
    assert restored.transcript.entity_review == second["entity_review"]
    assert restored.transcript.segments[0].original_text == raw
    app.jobs[job.id] = restored
    last = act(client, second["entity_review"]["revision"], "undo", item)
    assert last["segments"][0]["text"] == raw
    assert "Docker" not in restored.context_terms.asr_terms()
    for bad in ("a", "X" * 33, "http://private", "a\nb", "word<test>"):
        act(client, last["entity_review"]["revision"], terms=[bad], expected=422)


@pytest.mark.parametrize(("spoken", "fragment", "line1", "line2"), [
    ("我听到一声长叹。", "长碳", "这种超长碳链非常稳定。", "只看超长碳链左端。"),
    ("地图上涂满了橙色。", "成色", "程序合成色块的步骤。", "正在合成色块。"),
    ("明天大家约在海边。", "海编", "上海编辑部报道。", "欢迎上海编辑部投稿。"),
    ("看南山旁边的花。", "南杉", "来自江南杉林。", "我们走过江南杉林。"),
])
def test_repetition_inside_a_longer_phrase_is_not_evidence_for_a_new_label(spoken, fragment, line1, line2):
    rows = [Segment(0, 3, spoken), Segment(8, 11, line1), Segment(16, 19, line2)]
    assert not any(i["to"] == fragment for i in entity_review.inspect_entities(rows, []))


def test_ocr_evidence_keeps_the_hit_when_the_heading_was_long():
    for term, spoken in [("死锁", "陷入死所。"), ("python", "运行派森。")]:
        cap = Caption(10, 12, "填充 " * 50 + term + " 简介" + " 第八讲" * 30, "top")
        hits = entity_review.inspect_entities([Segment(10, 13, spoken)], [cap])
        hit = next(i for i in hits if i["to"].casefold() == term)
        snippet = hit["evidence"][0]["text"]
        assert term in snippet and len(snippet) <= 120


def test_distinct_terms_near_long_repetitive_ocr_labels_are_still_considered():
    caption = "成" * 205 + " · 李冰生平"
    row = Segment(1, 4, "成" * 350 + "，里冰修建水利工程。")
    items = entity_review.inspect_entities([row], [Caption(2, 3, caption, "top")])
    assert any(item["to"] == "李冰" and item["offset"] == 351 for item in items)


def test_screen_limit_preserves_both_aligned_subtitle_and_independent_sources():
    rows = [Segment(10, 14, "这位将领推行胡夫奇舍。"), Segment(20, 21, "胡服骑射"),
            Segment(30, 33, "继续讲胡服骑射。")]
    caps = [Caption(i / 10 + 10, 12, "胡服骑射", "top") for i in range(10)]
    caps.append(Caption(11, 14, "这位将领推行胡服骑射。", "bottom"))
    hit = next(i for i in entity_review.inspect_entities(rows, caps) if i["start"] == 10)
    assert hit["status"] == "auto"
    assert len(hit["evidence"]) <= 8
    assert any(e.get("aligned") for e in hit["evidence"])
    assert [e["start"] for e in hit["evidence"] if e["source"] == "repeat"] == [20, 30]


def test_date_matching_never_invents_a_normalized_spelling_in_repetition_evidence():
    rows = [Segment(0, 3, "介绍易心。"), Segment(10, 11, "壹心出版"), Segment(20, 21, "这里由壹心签名")]
    assert not any(i["to"] == "一心" for i in entity_review.inspect_entities(rows, []))


@pytest.mark.parametrize(("old", "new"), [("张三峰", "张三丰"), ("胡夫奇舍", "胡服骑射")])
def test_two_substrings_of_a_different_longer_name_do_not_authorize_auto_edits(old, new):
    rows = [Segment(0, 3, f"有人提到{old}。"), Segment(10, 14, f"是{new}路口。"),
            Segment(20, 23, f"这一带是{new}路口。")]
    label = f"有人提到{new}。"
    hits = entity_review.inspect_entities(rows, [Caption(0, 3, label, "bottom")])
    assert any(i["preview"] == label for i in hits)
    assert all(i["status"] == "pending" for i in hits)
