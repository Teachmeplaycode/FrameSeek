"""Wording changes must still point to the same dated primary material (#308, #315)."""
import pytest

from modules.agent.claim_verifier import Material, verify_answer_claims
from modules.frames import FrameJob
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.transcript import Segment, Transcript
from modules.video_source import ResolvedVideo


@pytest.fixture
def video(tmp_path):
    job = FrameJob("wording", ResolvedVideo("local", "demo", "local://demo", "短片", 120, []),
                   None, tmp_path, count=2)
    job.transcript = Transcript("done", segments=[])
    job.screentext = ScreenText("done", segments=[])
    return job


@pytest.mark.parametrize("prefix,clock,start", [("片头", "00:02", 2), ("片尾", "01:55", 115)])
def test_timed_caption_keeps_its_literal_body_and_source(video, prefix, clock, start):
    video.screentext.segments = [Caption(start, start + 3, "致每一份不变的坚持", "bottom")]
    answer = f"{prefix}字幕写着致每一份不变的坚持 [画面文字 {clock}]"
    report = verify_answer_claims(video, answer)
    assert not report["blocked"] and report["answer"] == answer
    claim, = report["claims"]
    assert claim["material_refs"] == ["wording/screentext/0"]
    assert claim["time_windows"] == [[start, start]]
    assert claim["perspective"] == "video_order"


@pytest.mark.parametrize("prefix,clock,start,end", [
    ("片尾", "00:02", 2, 4), ("片头", "01:55", 115, 118),
    ("片尾", "01:00", 60, 62), ("片头", "00:20", 20, 22),
    ("片尾", "00:00-02:00", 115, 118), ("片尾", "01:55", 40, 118),
])
def test_both_marker_and_caption_must_be_at_the_named_end(video, prefix, clock, start, end):
    video.screentext.segments = [Caption(start, end, "本期结束", "bottom")]
    assert verify_answer_claims(video, f"{prefix}字幕写着本期结束 [画面文字 {clock}]")["blocked"]


@pytest.mark.parametrize("raw,body", [
    ("温度为-1.5度", "温度为1.5度"), ("温度为1.5度", "温度为15度"),
    ("未经证明", "经过证明"), ("请先关机再断电", "请先断电再关机"),
    ("甲方可能签字", "甲方签字"), ("甲方决定签字", "乙方决定签字"),
])
def test_caption_attribution_does_not_relax_the_words_or_channel(video, raw, body):
    video.screentext.segments = [Caption(116, 118, raw, "bottom")]
    video.transcript.segments = [Segment(116, 118, body)]
    assert verify_answer_claims(video, f"片尾字幕写着「{body}」 [画面文字 01:56]")["blocked"]
    assert verify_answer_claims(video, f"片尾字幕写着{body} [原声 01:56]")["blocked"]


def test_attributed_caption_is_not_a_verbatim_excerpt(video):
    video.screentext.segments = [Caption(116, 118, "谢谢观看", "bottom")]
    assert not verify_answer_claims(video, "片尾字幕写着：「谢谢观看」 [画面文字 01:56]")["blocked"]
    excerpt = "[画面文字 01:56] 「片尾字幕写着谢谢观看」"
    assert verify_answer_claims(video, excerpt, extractive=True)["blocked"]


def test_spoken_completed_action_can_omit_discourse_particles(video):
    video.transcript.segments = [Segment(42, 45, "所以管理员就把备用钥匙交给小夏了")]
    answer = "管理员把备用钥匙交给小夏 [原声 00:42]"
    report = verify_answer_claims(video, answer)
    assert not report["blocked"] and report["answer"] == answer
    assert report["claims"][0]["material_refs"] == ["wording/auto_asr/0"]


@pytest.mark.parametrize("raw", [
    "所以管理员没有把备用钥匙交给小夏", "所以管理员就没把备用钥匙交给小夏",
    "所以管理员就把备用钥匙交给小夏了的说法不实", "所以管理员就把备用钥匙交给小夏了？",
    "所以管理员可能就把备用钥匙交给小夏了", "如果管理员就把备用钥匙交给小夏了",
    "所以管理员就打算把备用钥匙交给小夏了", "所以管理员计划把备用钥匙交给小夏",
    "所以副管理员就把备用钥匙交给小夏了", "所以管理员就把备用钥匙交给小吴了",
    "所以小夏就把备用钥匙交给管理员了", "所以管理员就把备用钥匙借给小夏了",
    "也许管理员把备用钥匙交给小夏了", "如果管理员把备用钥匙交给小夏了",
    "管理员把备用钥匙交给小夏了的说法不实", "管理员把备用钥匙交给小夏了？",
    "管理员把备用钥匙交给小夏了吗", "希望管理员把备用钥匙交给小夏",
    "副管理员把备用钥匙交给小夏了",
])
def test_spoken_shortening_cannot_change_an_action_or_its_certainty(video, raw):
    video.transcript.segments = [Segment(42, 45, raw)]
    assert verify_answer_claims(video, "管理员把备用钥匙交给小夏 [原声 00:42]")["blocked"]


def test_action_preserves_numbers_source_conflicts_time_and_verbatim_quotes(video):
    raw = "于是，工人就把温度调到-1.5度了。"
    video.transcript.segments = [Segment(42, 45, raw)]
    video.screentext.segments = [Caption(42, 45, raw, "bottom")]
    answer = "工人把温度调到-1.5度 [原声 00:42]"
    assert not verify_answer_claims(video, answer)["blocked"]
    for changed in ("1.5", "-15", "-1.6"):
        assert verify_answer_claims(video, answer.replace("-1.5", changed))["blocked"]
    assert verify_answer_claims(video, answer.replace("00:42", "00:41"))["blocked"]
    assert verify_answer_claims(video, answer.replace("原声", "画面文字"))["blocked"]
    assert verify_answer_claims(video, "[原声 00:42] 「工人把温度调到-1.5度」", extractive=True)["blocked"]
    denial = Material("manual_subtitle", 42, 45, "工人并未把温度调到-1.5度", "subtitle/7")
    assert verify_answer_claims(video, answer, materials=[denial])["blocked"]


@pytest.mark.parametrize("words", ["所以司机把钥匙交给同事了", "司机把钥匙交给同事", "于是司机就把车停好了"])
def test_unchanged_spoken_action_is_still_supported(video, words):
    video.transcript.segments = [Segment(42, 45, words)]
    assert not verify_answer_claims(video, f"{words} [原声 00:42]")["blocked"]
