"""CLI integration uses the same source worker as the desktop app, not a mock parser."""
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile

import pytest

from modules.study import bank_offline as offline
from modules.study.bank_eval import evaluate
from modules.study.recall.bank_intake import SourceInspection

BACKEND = Path(__file__).resolve().parents[1]
requires_node = pytest.mark.skipif(
    not shutil.which("node") or not (BACKEND.parent / "front/study/node_modules/katex").is_dir(),
    reason="需要 Node.js 22.18+ 和 front/study 依赖，跨端回归在前端作业运行",
)


def cli(tmp_path, *args, desktop=False, code=0):
    (tmp_path / "sitecustomize.py").write_text(
        "import sys, os, socket\ndef guard(event, args):\n"
        # Windows asyncio uses a loopback socketpair to wake the event loop.
        "    if event == 'socket.connect' and sys._getframe(1).f_code is socket.socketpair.__code__:\n"
        "        return\n"
        "    if event in ('socket.connect','socket.getaddrinfo','sqlite3.connect'): os._exit(88)\n"
        "sys.addaudithook(guard)\n", encoding="utf8")
    launch = ["frameseek", "bank"] if desktop else ["-m", "modules.study.cli"]
    result = subprocess.run(
        [sys.executable, *launch, *map(str, args), "--json"], timeout=20, cwd=BACKEND,
        env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONPATH=str(tmp_path),
                 GONGJING_DATA_DIR=str(tmp_path / "data"), REVIEW_RUNTIME_ROOT=str(tmp_path / "review")),
        text=True, capture_output=True,
    )
    assert result.returncode == code, result.stderr
    assert not (tmp_path / "data").exists() and not (tmp_path / "review").exists()
    assert not (result.stdout if code else result.stderr)
    assert "PRIVATE" not in (result.stdout + result.stderr)
    return json.loads(result.stderr if code else result.stdout)


def test_inline_choice_edit_only_when_numbered_complete_keyed_and_outside_code():
    source = ("选择题\n1. 甲？ A. 一 Ｂ. 二 C. 三\n答：B\n"
              "2. 乙？ A. 一 C. 三\n答：A\n3. 丙？ A. 一 B. 二\n答：D\n"
              "~~~\n4. 丁？ A. 一 B. 二\n答：B\n~~~")
    report = SourceInspection(source, allow_annotated=True)
    fixed, changes, names = report.apply(report.tools)
    assert names == ["split_inline_options"] and len(changes) == 1
    assert fixed == source.replace("甲？ A. 一 Ｂ. 二 C. 三", "甲？\nA. 一\nB. 二\nC. 三")
    assert not SourceInspection(fixed).edits


@pytest.mark.parametrize("desktop", [False, True])
def test_json_pipe_with_legacy_codepage(tmp_path, monkeypatch, desktop):
    monkeypatch.setenv("PYTHONIOENCODING", "cp1252")
    path = tmp_path / "题库.txt"
    path.write_text("填空题\n1. ____ 和 ____\n答案：PRIVATE", encoding="utf8")
    inspected = cli(tmp_path, "inspect", path, desktop=desktop)
    report = inspected["data"] if desktop else inspected
    assert "填空答案待核对" in report["blankWarnings"][0]["message"]
    error = cli(tmp_path, "inspect", tmp_path / "不存在.txt", desktop=desktop, code=1)
    if desktop:
        assert error["error"] == "not_found" and "找不到" in error["message"]
    else:
        assert "存在的普通文件" in error["error"]


@requires_node
def test_two_pass_key_table_and_inline_options_without_leak_or_clobber(tmp_path):
    source = tmp_path / "PRIVATE.md"
    text = "选择题\n1. PRIVATE 应选？ A. 甲 Ｂ. 乙 C. 丙\n2. 第二题\nA. 否 B. 是\n参考答案\n1.B 2.A"
    source.write_text(text, encoding="utf8")
    plain, fixed, other = [tmp_path / f"{name}.frameseek.json" for name in ("plain", "fixed", "other")]
    report = cli(tmp_path, "import", source, "--out", plain)
    assert report["questionCount"] == 2 and report["ready"] == 0
    assert report["unlinkedAnswerTableLine"] == 5
    report = cli(tmp_path, "import", source, "--repair", "--out", fixed)
    assert report["questionCount"] == report["ready"] == 2
    assert not report["remainingCandidates"] and not report["unmatchedNumberedLines"]
    assert {c["tool"] for c in report["repairs"]} == {"link_answer_table", "split_inline_options"}
    assert cli(tmp_path, "repair", source, "--out", other, desktop=True)["data"] == report
    original = fixed.read_bytes()
    archive = json.loads(original)
    assert archive["format"] == "frameseek-study-bank" and archive["version"] == 1
    assert archive["studySet"] == json.loads(other.read_bytes())["studySet"]
    first, second = archive["studySet"]["questions"]
    assert first["stem"] == "PRIVATE 应选？"
    assert [o["label"] for o in first["options"]] == ["A", "B", "C"]
    assert [first["answer"], second["answer"]] == ["B", "A"]
    assert "已存在" in cli(tmp_path, "repair", source, "--out", fixed, code=1)["error"]
    assert fixed.read_bytes() == original and source.read_text("utf8") == text


@requires_node
def test_bad_answers_missing_condition_and_syntax_are_per_question(tmp_path):
    path = tmp_path / "source.md"
    path.write_text(r"""选择题
1. 缺项？
A. 甲 C. 丙
答：C
2. 冲突？
A. 甲 B. 乙
答：C
3. 见下图，求值。
A. 甲 B. 乙
答：A
简答题
4. $\notACommand{x}$
答：1
5. $ok$
答：2
6. \(x\]
答：3
7. 说明程序
~~~
$bad
1. example
~~~
答：4""", encoding="utf8")
    study, _, report, _ = offline.compile_bank(path, repair=True)
    assert [r["index"] for r in report["needsReview"]] == [1, 2, 3, 4, 6]
    assert report["ready"] == 2 and not report["unmatchedNumberedLines"]
    assert study["questions"][0]["optionNeedsReview"]
    assert all(study["questions"][i - 1]["verification"]["status"] == "needs_review" for i in (1, 2, 3, 4, 6))


@requires_node
def test_unmatched_numbered_line_and_ambiguous_answer_table_are_reported(tmp_path):
    path = tmp_path / "unkeyed.txt"
    path.write_text("1. 缺失答案？\n2. 有答案？\n答：有", encoding="utf8")
    _, _, report, _ = offline.compile_bank(path, repair=False)
    assert report["unmatchedNumberedLines"] == [1]
    study, _, report, _ = offline.compile_bank(path, repair=True)
    assert report["recoveredForReview"] == 1 and report["unmatchedNumberedLines"] == []
    assert report["questionCount"] == 2 and report["ready"] == 1
    assert study["questions"][0]["stem"] == "缺失答案？"
    assert study["questions"][0]["answerNeedsReview"] and study["questions"][1]["answer"] == "有"
    path.write_text("选择题\n1. 第一题\nA. 甲 B. 乙\n1. 第二题\nA. 丙 B. 丁\n参考答案\n1.A", encoding="utf8")
    study, _, report, _ = offline.compile_bank(path, repair=True)
    assert report["unlinkedAnswerTableLine"] == 6 and report["ready"] == 0
    assert [q["answer"] for q in study["questions"]] == ["", ""]


@requires_node
def test_word_number_only_figure_same_paragraph_roles_and_missing_link(tmp_path):
    image = pytest.importorskip("PIL.Image")
    path = tmp_path / "synthetic.docx"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("word/document.xml", """
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <w:body><w:p><w:r><w:t>应用题</w:t></w:r></w:p>
          <w:p><w:r><w:t>1</w:t></w:r></w:p>
          <w:p><w:r><a:blip r:embed="only"/></w:r></w:p>
          <w:p><w:r><w:t>2. 根据下图计算。</w:t></w:r></w:p>
          <w:p><w:r><a:blip r:embed="input"/><w:t>解：步骤</w:t><a:blip r:embed="solution"/></w:r></w:p>
          <w:p><w:r><w:t>3. 另一题</w:t><a:blip r:embed="gone"/></w:r></w:p>
          <w:p><w:r><w:t>答：一</w:t></w:r></w:p>
        </w:body></w:document>""")
        rels = []
        for i, name in enumerate(("only", "input", "solution")):
            buf = io.BytesIO()
            image.new("RGB", (4, 4), (i, 1, 1)).save(buf, "PNG")
            archive.writestr(f"word/media/{name}.png", buf.getvalue())
            rels.append(f'<Relationship Id="{name}" Type="word/image" Target="media/{name}.png"/>')
        archive.writestr("word/_rels/document.xml.rels", "<Relationships>" + "".join(rels) + "</Relationships>")
    study, assets, report, _ = offline.compile_bank(path, repair=True)
    assert report["ready"] == 1 and report["missingFigures"] == 1 and report["unassignedFigures"] == 0
    first, second, third = study["questions"]
    assert first["figureAssetIds"] == [assets[0]["id"]] and first["answerNeedsReview"]
    assert second["figureAssetIds"] == [assets[1]["id"]] and second["explanationFigureAssetIds"] == [assets[2]["id"]]
    assert second["answer"] == "步骤" and "步骤" not in second["stem"]
    assert third["answerNeedsReview"]


@requires_node
@pytest.mark.parametrize("options,visible", [
    ("A. 甲 B. 乙 C. 丙 D. 丁\n〔DOCX 题图 F001〕", ["甲", "乙", "丙", "丁"]),
    ("A. 甲 B. 乙〔DOCX 题图 F001〕", ["甲", "乙见题图 1"]),
    ("A. 甲 B. 〔DOCX 题图 F001〕", ["甲", "见题图 1"]),
    ("A. 甲\n〔DOCX 题图 F001〕\nB. 乙\n〔DOCX 题图 F002〕", ["甲见题图 1", "乙见题图 2"]),
])
def test_standalone_question_diagram_does_not_extend_the_last_text_option(options, visible):
    source = f"选择题\n1. 按下图选择。\n{options}\n答案：A"
    refs = {ref: f"image-{ref}" for ref in offline.FIGURE_MARKER.findall(source)}
    doc = offline.DocxFigures(source, [], refs, {}, 0)
    question = offline._parse(source)[0]["question"]
    offline._bind(question, doc)
    assert question["figureAssetIds"] == list(refs.values())
    assert [o["text"].replace("\n", "").replace(" ", "") for o in question["options"]] == [
        text.replace(" ", "") for text in visible
    ]


@requires_node
def test_pdf_warnings_stay_on_their_page_after_repairs(tmp_path):
    pdf = pytest.importorskip("pymupdf")
    path = tmp_path / "two.pdf"
    with pdf.open() as doc:
        p = doc.new_page()
        p.insert_text((25, 50), "1.")
        p.insert_text((25, 78), "Which language?")
        p.insert_text((25, 98), "Answer: Python")
        p = doc.new_page()
        p.insert_text((25, 50), "2. Find x")
        p.insert_text((76, 45), "2", fontsize=7)
        p.insert_text((25, 80), "Answer: 4")
        path.write_bytes(doc.tobytes())
    study, _, report, _ = offline.compile_bank(path, repair=True)
    assert report["pdf"]["pages"] == len(study["questions"]) == 2
    assert report["pdf"]["warnings"][0]["page"] == 2
    assert [w["index"] for w in report["needsReview"]] == [2]


@requires_node
def test_reference_metrics_count_omissions_and_fail_in_ci(tmp_path):
    suite = evaluate(BACKEND / "evals/bank")
    assert suite["passed"] and all(m["rate"] == 1 for m in suite["metrics"].values())
    (tmp_path / "case.txt").write_text("填空题\n1. PRIVATE____与____。\n答案：甲；乙", encoding="utf8")
    gold = [{"file": "case.txt", "questions": [
        {"type": "blank", "review": False, "blankAnswers": [["乙"], ["甲"]]},
        {"type": "choice", "review": False, "options": [["A", "甲"], ["B", "乙"]]},
    ]}]
    (tmp_path / "manifest.json").write_text(json.dumps(gold), encoding="utf8")
    failed = cli(tmp_path, "eval", tmp_path, code=1)
    assert failed["metrics"]["optionCompleteness"]["rate"] == 0
    assert failed["metrics"]["blankAlignment"]["rate"] == 0
    assert failed["metrics"]["formulaValidity"]["rate"] is None
    assert not failed["passed"] and "missing" in failed["failures"][1]["fields"]


@pytest.mark.parametrize("data", [[], [{}], [{"file": "../case.txt", "questions": [{"type": "short", "review": False}]}],
                                  [{"file": "case.txt", "questions": [{"type": "choice", "review": "yes"}]}]])
def test_invalid_manifest_never_reads_unlisted_files(tmp_path, data):
    (tmp_path / "manifest.json").write_text(json.dumps(data), encoding="utf8")
    with pytest.raises(ValueError, match="manifest.json"):
        evaluate(tmp_path)


def test_missing_runtime_is_explicit_and_never_creates_output(tmp_path, monkeypatch):
    monkeypatch.setattr(offline.shutil, "which", lambda _: None)
    source, dest = tmp_path / "q.md", tmp_path / "q.json"
    source.write_text("1. 有效题目？\n答：是", encoding="utf8")
    with pytest.raises(ValueError, match="Node.js"):
        offline.export_bank(source, dest, repair=True)
    assert not dest.exists()


@requires_node
def test_prompt_references_use_the_same_context_as_the_browser(tmp_path):
    source = tmp_path / "conditions.md"
    source.write_text("""简答题
1. 据图 2-1 计算。
答：4
2. 代码输出什么？
~~~
print('见下图')
~~~
答：一段文字
3. 根据下表计算。
a | b
--|--
1 | 2
答：3
4. 由此表和文件本身组成的文件是什么？
答：索引文件
5. 如表一所列，计算结果。
答：3
| a | b |
| --- | --- |
| 1 | 2 |
6. 判断速度大小。
对象 | 速度曲线
--- | ---
甲 | 如图1所示
乙 | 如图2所示
答：甲
选择题
7. 请选择正确的说法。
A. 见图1
B. 均不符合
答：A""", encoding="utf8")
    _, _, report, _ = offline.compile_bank(source, repair=True)
    assert [r['index'] for r in report["needsReview"]] == [1, 5, 6, 7]
    assert report["ready"] == 3
