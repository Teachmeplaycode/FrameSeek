"""Step marks: the quoted control of a step, boxed on its picture with the OCR's lines (stand-ins here)."""
import asyncio

import pytest

from modules.tutorials import step_marks, steps
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.screentext.ocr import Line
from modules.transcript import Transcript
from tests.frames.test_replay import job_for
from tests.tutorials.test_steps import Seg


def line(text, x=0.1, y=0.2, w=0.2, h=0.05, confidence=1.0):
    return Line(text, confidence, x, y, w, h)


def test_labels_are_the_quoted_names_in_order():
    assert step_marks.labels("点「数据」选项卡里的『数据验证』，再选“序列”") == ["数据", "数据验证", "序列"]
    assert step_marks.labels("保存文件") == []
    assert step_marks.labels("") == []


def test_an_equal_line_beats_a_containing_one():
    lines = [line("数据验证工具", x=0.5), line("数据 验证", x=0.1, w=0.1)]
    assert step_marks.locate(lines, "数据验证") == {"x": 0.1, "y": 0.2, "w": 0.1, "h": 0.05}


def test_a_containing_line_is_cut_to_the_name_by_width_share():
    # "Ctrl+数据验证": 5 Latin characters (1 each) then 4 Chinese (2 each) = 13 units over w=0.26
    box = step_marks.locate([line("Ctrl+数据验证", x=0.0, w=0.26)], "数据验证")
    assert box["x"] == pytest.approx(0.10) and box["w"] == pytest.approx(0.16)
    # in the middle: "点击 Save 按钮" → Save starts after 点击 + space (5 of 14 units: 2+2+1, 4, 1+2+2)
    box = step_marks.locate([line("点击 Save 按钮", x=0.0, w=0.28)], "save")
    assert box["x"] == pytest.approx(0.1) and box["w"] == pytest.approx(0.08)


def test_low_confidence_and_crowded_names_are_not_marked():
    assert step_marks.locate([line("数据验证", confidence=0.2)], "数据验证") is None
    three = [line("数据", x=0.1), line("数据", x=0.4), line("数据", x=0.7)]
    assert step_marks.locate(three, "数据") is None
    two = [line("数据", x=0.1, confidence=0.5), line("数据", x=0.4)]
    assert step_marks.locate(two, "数据")["x"] == 0.4  # two places: the surer one
    sentences = [line("选择数据", x=0.1), line("数据来源", x=0.4), line("数据区域", x=0.7)]
    assert step_marks.locate(sentences, "数据") is None


def test_a_button_beats_sentences_that_mention_it():
    # EX01's WPS dialog (real Vision OCR, 2026-11-30): the 数据透视表 button read at 0.3 among three sentences
    lines = [line("数据透视表", x=0.004, confidence=0.3), line("使用另一个数据透视表（P）：", x=0.108),
             line("［新建 XLSX 工作表xlsx］Sheet4l数据透视表4", x=0.094, confidence=0.5),
             line("请选择放置数据透视表的位置", x=0.08)]
    assert step_marks.locate(lines, "数据透视表")["x"] == 0.004


def test_a_containing_line_counts_only_where_the_name_is_a_word_of_its_own():
    # all read by Vision off EX01 / WD02 (2026-11-30)
    assert step_marks.locate([line("设计 方方格子 DIY工具箱！＞")], "设计") is not None  # a ribbon read as one line
    assert step_marks.locate([line("分类汇总、总计、报表布局、空行")], "报表布局") is not None
    assert step_marks.locate([line("编号之后（M）：")], "编号之后") is not None  # a label with its shortcut
    assert step_marks.locate([line("員1这里有“标题 37样式")], "标题3") is None  # a burned-in subtitle
    assert step_marks.locate([line("把“没置所有级别”点开")], "所有级别") is None
    assert step_marks.locate([line("手动多级编号怎么转为自动多级列表.docx-兼容性模式")], "多级列表") is None
    assert step_marks.locate([line("多级列表.docx•兼容饪模式、")], "多级列表") is None  # a file's name
    assert step_marks.locate([line("插入页面布局 公式")], "插入") is None  # run together: can't tell
    assert step_marks.locate([line("页面布局 插入页面布局 插入")], "插入") is not None  # a later place stands alone


def test_a_burned_in_subtitle_is_not_a_control():
    # WD02 step 12 (2026-11-30): the subtitle named the menu item, low on the picture in big letters
    subtitle = line("然后点这个下面 定义新的多级列表", x=0.3, y=0.94, w=0.5, h=0.06)
    menu = line("定义新的多级列表（D）...", x=0.5, y=0.7, w=0.1, h=0.02, confidence=0.5)
    assert step_marks.locate([subtitle], "定义新的多级列表") is None
    assert step_marks.locate([subtitle, menu], "定义新的多级列表")["y"] == 0.7
    assert step_marks.locate([line("确定", y=0.85, h=0.02)], "确定") is not None  # a dialog's button down there


def test_a_single_character_only_matches_a_line_of_its_own():
    assert step_marks.locate([line("插入图片")], "图") is None
    assert step_marks.locate([line("图")], "图") is not None


def _picture(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"jpg")
    return path


def test_mark_tries_the_last_name_first_then_falls_back(tmp_path):
    job = job_for(tmp_path)
    _picture(steps.shot_path(job.root, 1))
    _picture(job.frame_path(0))
    step = {"n": 1, "action": "点「数据」选项卡里的「数据验证」", "shot": True, "frame": 0}
    read = {"01.jpg": [line("数据", x=0.3)], "000.jpg": [line("数据验证", x=0.6)]}
    found = step_marks.mark(job, step, lambda p: read[p.rsplit("/", 1)[-1]])
    # 数据验证 isn't on the step's own shot but is on its keyframe; that beats 数据 on the shot
    assert found == {"label": "数据验证", "on": "frame", "x": 0.6, "y": 0.2, "w": 0.2, "h": 0.05}
    read["000.jpg"] = []
    assert step_marks.mark(job, step, lambda p: read[p.rsplit("/", 1)[-1]])["label"] == "数据"


def test_apply_skips_steps_without_names_or_pictures_and_survives_ocr_errors(tmp_path):
    job = job_for(tmp_path)
    _picture(steps.shot_path(job.root, 1))
    _picture(steps.shot_path(job.root, 3))
    cards = [{"n": 1, "action": "点「保存」", "shot": True, "frame": None},
             {"n": 2, "action": "点「保存」", "shot": False, "frame": None},  # no picture on disk
             {"n": 3, "action": "保存文件", "shot": True, "frame": None, "mark": {"label": "旧"}}]

    def recognize(path):
        if path.endswith("03.jpg"):
            raise RuntimeError("unreadable")
        return [line("保存")]

    assert step_marks.apply(job, cards, recognize) == 1
    assert cards[0]["mark"]["label"] == "保存" and "mark" not in cards[1] and "mark" not in cards[2]


def test_without_ocr_nothing_is_marked(tmp_path, monkeypatch):
    monkeypatch.setattr(step_marks.ocr, "available", lambda: False)
    job = job_for(tmp_path)
    _picture(steps.shot_path(job.root, 1))
    cards = [{"n": 1, "action": "点「保存」", "shot": True, "frame": None}]
    assert step_marks.apply(job, cards) == 0 and "mark" not in cards[0]


def test_build_marks_the_steps_and_still_finishes_without_ocr(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    job.transcript = Transcript("done", "", [Seg(10, "先点数据选项卡")])
    job.screentext = ScreenText("done", "", [Caption(12, 14, "数据验证", "top")])
    for slot, t in zip(job.slots, (0, 45)):
        slot.time, slot.status = t, "ok"
    _picture(job.frame_path(0))

    async def complete(_):
        return "类型|操作\n00:12|点「数据」选项卡里的「数据验证」|\n00:40|把「允许」改成「序列」|"

    record = asyncio.run(steps.build(job, complete, recognize=lambda p: [line("数据验证", x=0.4)]))
    assert record["steps"][0]["mark"] == {"label": "数据验证", "on": "frame", "x": 0.4, "y": 0.2, "w": 0.2, "h": 0.05}
    assert "mark" not in record["steps"][1]  # its keyframe (45 s) isn't on disk
    assert steps.load(job.root)["steps"][0]["mark"]["label"] == "数据验证"

    monkeypatch.setattr(step_marks.ocr, "available", lambda: False)
    record = asyncio.run(steps.build(job, complete))
    assert record["status"] == "done" and all("mark" not in s for s in record["steps"])
