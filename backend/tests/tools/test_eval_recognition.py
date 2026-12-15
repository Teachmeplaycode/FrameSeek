"""Synthetic response fixtures only. No downloads, media or recognizers."""
import json

import pytest

from scripts.evaluation import eval_recognition as ev


def segment(text, start=0, end=1):
    return {"start": start, "end": end, "text": text}


def clip(key, segments, terms=(), frames=()):
    return {"id": key, "segments": segments, "terms": list(terms), "frames": list(frames)}


def save(root, key, data, name="transcript"):
    target = root / key
    target.mkdir(exist_ok=True)
    (target / f"{name}.json").write_text(json.dumps(data), encoding="utf-8")


def test_cer_uses_total_reference_length_and_counts_full_terms(tmp_path):
    gold = {"vocabulary": ["CAD", "Maya"], "clips": [
        clip("A", [segment("ＡｕｔｏＣＡＤ 菜单")], ["AutoCAD", "菜单"]),
        clip("B", [segment("打开")], ["打开"]),
    ]}
    save(tmp_path, "A", {"segments": [segment("AutoCAD菜"), segment("单，", 1, 2)]})
    save(tmp_path, "B", {"segments": [{**segment("Maya Maya"), "original_text": "打开"}]})
    report = ev.evaluate(gold, tmp_path)
    s = report["summary"]
    assert (s["edits"], s["chars"], s["cer"]) == (8, 11, 0.727273)
    assert s["term_recall"] == 0.666667
    assert s["false_positives"] == 1
    assert report["clips"][1]["false_positives"] == ["maya"]
    assert report["clips"][1]["missed"] == ["打开"]
    assert s["matched_sentences"] == 0 and s["timestamp_mae_s"] is None
    assert s["hallucinated_chars"] is None and s["ocr_accuracy"] is None


def test_timing_does_not_shift_after_deletion_and_ocr_uses_half_open_intervals(tmp_path):
    frames = [{"time": 1, "text": "工具箱"}, {"time": 2, "text": "撤销"}]
    gold = {"clips": [clip("A", [segment("上一句"), segment("打开！", 1, 3)], frames=frames)]}
    save(tmp_path, "A", {"segments": [segment("打 开", 1.25, 3.75)]})
    save(tmp_path, "A", {"segments": [segment("过期"), segment("工具", 1, 2),
                                      segment("箱", 1, 2), segment("撤消", 2, 3)]}, "screentext")
    s = ev.evaluate(gold, tmp_path)["summary"]
    assert (s["matched_sentences"], s["sentences"], s["timestamp_mae_s"]) == (1, 2, 0.5)
    assert (s["ocr_edits"], s["ocr_chars"], s["ocr_accuracy"]) == (1, 5, 0.8)


def test_silence_and_completed_empty_predictions_are_distinct(tmp_path):
    gold = {"clips": [clip("A", []), clip("B", []), clip("C", [segment("保存")], ["保存"])]}
    save(tmp_path, "A", {"segments": [segment("幻觉。")]})
    for key in ("B", "C"):
        save(tmp_path, key, {"status": "empty", "segments": []})
    s = ev.evaluate(gold, tmp_path)["summary"]
    assert s["silent_clips"] == 2 and s["hallucinated_chars"] == 2
    assert s["chars"] == 2 and s["cer"] == 1
    assert s["term_recall"] == 0 and s["incomplete"] == 0


@pytest.mark.parametrize("payload", [
    {}, {"status": "failed", "segments": []}, {"status": "running", "segments": [segment("保存")]},
    {"count": 1, "segments": []}, {"segments": [segment("保存", 1, 0)]},
])
def test_unavailable_or_malformed_channel_does_not_improve_totals(tmp_path, payload):
    gold = {"clips": [clip(key, [segment("保存")], ["保存"]) for key in ("A", "B")]}
    save(tmp_path, "A", {"segments": [segment("保存")]})
    save(tmp_path, "B", payload)
    s = ev.evaluate(gold, tmp_path)["summary"]
    assert (s["chars"], s["terms"], s["matched_sentences"], s["sentences"]) == (4, 2, 1, 2)
    assert s["incomplete"] == 1
    assert s["cer"] is s["term_recall"] is s["false_positives"] is None


def test_cli_missing_files_reported_then_complete(tmp_path):
    gold = tmp_path / "gold.json"
    gold.write_text(json.dumps({"clips": [clip("A", [], frames=[{"time": 0, "text": "保存"}])]}), encoding="utf-8")
    out = tmp_path / "report"
    args = ["--gold", str(gold), "--predictions", str(tmp_path), "--out", str(out)]
    assert ev.main(args) == 1
    md = (out / "recognition.md").read_text(encoding="utf-8")
    assert "transcript.json" in md and "screentext.json" in md
    s = json.loads((out / "recognition.json").read_text(encoding="utf-8"))["summary"]
    assert s["ocr_chars"] == 2 and s["ocr_accuracy"] is s["hallucinated_chars"] is None
    save(tmp_path, "A", {"status": "empty", "segments": []})
    save(tmp_path, "A", {"status": "empty", "segments": []}, "screentext")
    assert ev.main(args) == 0
    s = json.loads((out / "recognition.json").read_text(encoding="utf-8"))["summary"]
    assert s["ocr_accuracy"] == s["hallucinated_chars"] == 0
    assert s["cer"] is None


@pytest.mark.parametrize("clips", [[], [clip("A", []), clip("A", [])], [{"id": "A", "terms": [], "frames": []}],
                                    [clip("A", [segment("单击")], ["未标注"])], [clip("A", [segment("。")])]])
def test_invalid_or_missing_gold_is_never_treated_as_silence(tmp_path, clips):
    with pytest.raises(ValueError):
        ev.evaluate({"clips": clips}, tmp_path)


@pytest.mark.parametrize("missing", [None, "", " "])
def test_corrected_sentence_without_original_keeps_ocr_only_in_original_mode(tmp_path, missing):
    gold = {"clips": [clip("A", [segment("保存")], ["保存"], frames=[{"time": 0, "text": "保存"}])]}
    corrected = {**segment("保存"), "corrections": [{"from": "保村", "to": "保存"}]}
    if missing is not None:
        corrected["original_text"] = missing
    save(tmp_path, "A", {"segments": [corrected]})
    save(tmp_path, "A", {"segments": [segment("保存")]}, "screentext")
    assert ev.evaluate(gold, tmp_path)["summary"]["cer"] == 0
    report = ev.evaluate(gold, tmp_path, "original")
    assert "original_text" in report["clips"][0]["errors"][0]
    s = report["summary"]
    assert s["cer"] is s["term_recall"] is None
    assert s["incomplete"] == 1 and s["ocr_accuracy"] == 1
