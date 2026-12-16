"""Synthetic visual references exercise both the real importer and scoring failures."""
import base64
from hashlib import sha256
import io
import json
from pathlib import Path
import shutil
import zipfile

import pytest

from modules.study import bank_eval


def write_manifest(directory, questions, **counts):
    data = [{"file": "PRIVATE.docx", "questions": questions, **counts}]
    (directory / "manifest.json").write_text(json.dumps(data), encoding="utf8")


def test_word_eval_keeps_role_order_and_bytes_despite_random_asset_ids(tmp_path):
    if not shutil.which("node") or not (Path(__file__).resolve().parents[3] / "front/study/node_modules/katex").is_dir():
        pytest.skip("需要 Node.js 和 front/study 依赖")
    image = pytest.importorskip("PIL.Image")
    hashes, rels = [], []
    with zipfile.ZipFile(tmp_path / "PRIVATE.docx", "w") as archive:
        archive.writestr("word/document.xml", """
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <w:body><w:p><w:r><w:t>简答题</w:t></w:r></w:p>
          <w:p><w:r><w:t>1. 说明两种颜色。</w:t><a:blip r:embed="left"/><a:blip r:embed="right"/></w:r></w:p>
          <w:p><w:r><w:t>答案：红、蓝。</w:t><a:blip r:embed="solution"/></w:r></w:p>
          <w:p><w:r><w:t>2. 根据下图判断颜色。</w:t><a:blip r:embed="missing"/></w:r></w:p>
          <w:p><w:r><w:t>答案：蓝。</w:t></w:r></w:p>
        </w:body></w:document>""")
        for name, color in [("left", "red"), ("right", "blue"), ("solution", "green")]:
            buf = io.BytesIO()
            image.new("RGB", (24, 16), color).save(buf, "PNG")
            hashes.append(sha256(buf.getvalue()).hexdigest())
            archive.writestr(f"word/media/{name}.png", buf.getvalue())
            rels.append(f'<Relationship Id="{name}" Type="word/image" Target="media/{name}.png"/>')
        archive.writestr("word/_rels/document.xml.rels", "<Relationships>" + "".join(rels) + "</Relationships>")

    refs = [{"type": "short", "review": False, "figures": hashes[:2], "explanationFigures": hashes[2:]},
            {"type": "short", "review": True}]
    write_manifest(tmp_path, refs, missingFigures=1)
    result = bank_eval.evaluate(tmp_path)
    assert result["passed"] and bank_eval.evaluate(tmp_path) == result
    assert result["metrics"]["practiceEligibility"] == {"correct": 2, "total": 2, "rate": 1}
    assert result["metrics"]["figureAttribution"]["correct"] == 2
    assert result["metrics"]["figureCompleteness"]["correct"] == 1

    # Reversing the prompt diagrams and moving the solution into the next prompt
    # preserves the same bytes but breaks both questions.
    refs[0]["figures"].reverse()
    refs[1]["figures"] = refs[0].pop("explanationFigures")
    write_manifest(tmp_path, refs, missingFigures=1)
    wrong = bank_eval.evaluate(tmp_path)
    assert not wrong["passed"]
    assert wrong["metrics"]["figureCompleteness"]["rate"] == 1
    assert wrong["metrics"]["figureAttribution"]["rate"] == 0
    assert wrong["failures"] == [{"case": 1, "index": 1, "fields": ["figures", "explanationFigures"]},
                                 {"case": 1, "index": 2, "fields": ["figures"]}]
    assert all(token not in json.dumps(wrong, ensure_ascii=False) for token in [*hashes, "PRIVATE", "颜色"])


def mock_compile(monkeypatch, questions, assets=(), missing=0, unassigned=0):
    def compile_bank(path, *, repair):
        assert repair
        return {}, assets, {"missingFigures": missing, "unassignedFigures": unassigned}, [
            {"question": {"type": "short", "enabled": True, **q}} for q in questions
        ]
    monkeypatch.setattr(bank_eval, "compile_bank", compile_bank)


@pytest.mark.parametrize("content", ["", "invalid", "data:image/png;base64,%%%%",
                                     "data:image/png;base64," + base64.b64encode(b"different").decode()])
def test_missing_unreadable_or_substituted_asset_fails_both_visual_metrics(tmp_path, monkeypatch, content):
    assets = [{"id": "a", "dataUrl": content}] if content else []
    mock_compile(monkeypatch, [{"figureAssetIds": ["a"]}], assets)
    write_manifest(tmp_path, [{"type": "short", "review": False, "figures": [sha256(b"original").hexdigest()]}])
    result = bank_eval.evaluate(tmp_path)
    assert not result["passed"]
    assert result["metrics"]["figureAttribution"]["correct"] == 0
    assert result["metrics"]["figureCompleteness"]["correct"] == 0


def test_count_only_annotations_do_not_silently_pass_unexpected_orphans(tmp_path, monkeypatch):
    mock_compile(monkeypatch, [{}], missing=1, unassigned=2)
    write_manifest(tmp_path, [{"type": "short", "review": False}], missingFigures=1, unassignedFigures=0)
    result = bank_eval.evaluate(tmp_path)
    assert not result["passed"] and "figureAttribution" not in result["metrics"]
    assert result["failures"] == [{"case": 1, "index": 0, "fields": ["unassignedFigures"]}]


def test_bytes_used_by_multiple_questions_must_survive_each_occurrence(tmp_path, monkeypatch):
    payload = b"same"
    assets = [{"id": "a", "dataUrl": "data:image/png;base64," + base64.b64encode(payload).decode()}]
    mock_compile(monkeypatch, [{"figureAssetIds": ["a"]}, {}], assets)
    write_manifest(tmp_path, [{"type": "short", "review": False, "figures": [sha256(payload).hexdigest()]}] * 2)
    result = bank_eval.evaluate(tmp_path)
    assert result["metrics"]["figureAttribution"]["rate"] == 0.5
    assert result["metrics"]["figureCompleteness"]["rate"] == 0


@pytest.mark.parametrize(("parsed", "marked"), [(3, 2), (2, 3)])
def test_practice_and_image_scores_count_missing_and_extra_questions(tmp_path, monkeypatch, parsed, marked):
    mock_compile(monkeypatch, [{"ignored": True}, {}, {}][:parsed])
    write_manifest(tmp_path, [{"type": "short", "review": False, "figures": []}] * marked)
    result = bank_eval.evaluate(tmp_path)
    assert not result["passed"]
    assert result["metrics"]["practiceEligibility"] == {"correct": 1, "total": 3, "rate": 1 / 3}
    assert result["metrics"]["figureAttribution"] == {"correct": 2, "total": 3, "rate": 2 / 3}
    assert result["failures"][0]["fields"] == ["practiceEligibility"]


@pytest.mark.parametrize("value", ["a" * 64, [None], ["X" * 64], ["b" * 63], ["data:image/png;base64,AAAA"]])
def test_invalid_digest_lists_are_rejected_before_import(tmp_path, value):
    write_manifest(tmp_path, [{"type": "short", "review": False, "explanationFigures": value}])
    with pytest.raises(ValueError, match="manifest.json"):
        bank_eval.evaluate(tmp_path)


@pytest.mark.parametrize("value", [-1, "1", True])
def test_invalid_counts_are_rejected_before_import(tmp_path, value):
    write_manifest(tmp_path, [{"type": "short", "review": False}], missingFigures=value)
    with pytest.raises(ValueError, match="manifest.json"):
        bank_eval.evaluate(tmp_path)
