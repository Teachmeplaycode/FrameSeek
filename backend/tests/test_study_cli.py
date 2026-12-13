import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

from modules.study.cli import inspect_file
from modules.study.recall.bank_source import MAX_FILE_BYTES


def run_cli(path, *args):
    # Audit the actual module entry point, including imports, under a clean runtime root.
    root = path.parent
    (root / "sitecustomize.py").write_text(
        "import os, sys\n"
        "def guard(event, args):\n"
        "    if event in ('socket.connect', 'socket.getaddrinfo', 'sqlite3.connect'):\n"
        "        os._exit(77)\n"
        "sys.addaudithook(guard)\n", encoding="utf-8",
    )
    env = dict(os.environ, PYTHONPATH=str(root), PYTHONDONTWRITEBYTECODE="1",
               GONGJING_DATA_DIR=str(root / "data"), REVIEW_RUNTIME_ROOT=str(root / "review"))
    run = subprocess.run(
        [sys.executable, "-m", "modules.study.cli", "inspect", str(path), *args],
        cwd=Path(__file__).parents[1], capture_output=True, text=True, env=env, timeout=15,
    )
    assert not (root / "data").exists() and not (root / "review").exists()
    return run


def test_inspect_offline_preserves_source_reports_original_lines_and_no_answer_text(tmp_path):
    path = tmp_path / "题库.MD"
    original = (
        "一、选择题\r\n1.\r\n\r\n选一个字\r\n(1) 甲 (2) 乙\r\n答案：(2)\r\n"
        "二、填空题\r\n2. 栈是____，队列是____。\r\n答案：后进先出\r\n"
        "3. 读____写____。\r\n答案：读 / 读取；写\r\n"
    ).encode("utf-8-sig")
    path.write_bytes(original)
    result = run_cli(path, "--json")
    assert result.returncode == 0, result.stderr
    assert result.stdout == run_cli(path, "--json").stdout
    assert path.read_bytes() == original
    report = json.loads(result.stdout)
    decoded = json.dumps(report, ensure_ascii=False)
    assert "后进先出" not in decoded and "选一个字" not in decoded
    assert report["lines"] == 11 and report["sections"] == 2
    assert report["estimatedBatches"] == 1 and "questionCount" not in report
    assert report["repairCandidates"] == [
        {"tool": "join_detached_stems", "startLine": 2, "endLine": 4},
        {"tool": "normalize_numbered_options", "startLine": 5, "endLine": 6},
    ]
    [error] = report["blankWarnings"]
    assert (error["stemLine"], error["answerLine"], error["slots"], error["answerGroups"]) == (8, 9, 2, 1)
    assert "第 8 行题干，第 9 行标答" in run_cli(path).stdout


def test_blank_warnings_only_for_explicit_keys_and_recognized_blank_sections(tmp_path):
    path = tmp_path / "source.markdown"
    path.write_text("""~~~text
选择题
1.
此处是示例代码
填空题
1. ____和____
答案：甲
~~~
选择题
1. ____和____
答案：甲
填空题
1. （ ）和（ ）和（ ）
答案：甲；乙
2. ____和____
答案：
3. ____和____
答案：甲
乙
4. ____和____
答案：甲 / 乙
参考答案
5. ____和____
答案：甲
""", encoding="utf-8")
    report = inspect_file(path)
    assert report["repairCandidates"] == []
    assert [(x["question"], x["slots"], x["answerGroups"]) for x in report["blankWarnings"]] == [
        ("1", 3, 2), ("4", 2, 1),
    ]


def test_candidate_edits_are_not_question_counts(tmp_path):
    path = tmp_path / "bank.txt"
    text = "选择题\n1. 甲?\nA. 是 B. 否\n2. 乙?\nA. 是 B. 否\n参考答案\n1.A 2.B"
    path.write_text(text, encoding="utf-8")
    assert [item["tool"] for item in inspect_file(path)["repairCandidates"]] == ["link_answer_table"] * 3
    path.write_text(text.replace("2. 乙", "1. 乙"), encoding="utf-8")
    assert inspect_file(path)["repairCandidates"] == []
    path.write_text("选择题\n1. 甲?\n答案：\nA\n", encoding="utf-8")
    assert inspect_file(path)["repairCandidates"] == [{"tool": "join_detached_keys", "startLine": 3, "endLine": 4}]


def test_batch_estimate_preserves_long_english_passages(tmp_path):
    path = tmp_path / "long.txt"
    path.write_text("阅读理解\nPassage A\n" + "a" * 6600 + "\n1. A?\n2. B?\nPassage B\n3. C?", encoding="utf-8")
    report = inspect_file(path)
    assert report["estimatedBatches"] == 2 and report["batchCharacters"][0] > 6600


def test_docx_underlines_and_embedded_figures_stay_local(tmp_path):
    image = pytest.importorskip("PIL.Image")
    data = io.BytesIO()
    image.new("RGB", (5, 4), "white").save(data, "PNG")
    path = tmp_path / "source.docx"
    underline = '<w:r><w:rPr><w:u/></w:rPr><w:t>   </w:t></w:r>'
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("word/document.xml", f"""
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>填空题</w:t></w:r></w:p>
          <w:p><w:r><w:t>1. 甲</w:t></w:r>{underline}<w:r><w:t>乙</w:t></w:r>{underline}</w:p>
          <w:p><w:r><w:t>答案：甲</w:t></w:r></w:p>
          <w:p><w:r><w:t>2. 见图____</w:t><a:blip r:embed="a"/><a:blip r:embed="missing"/></w:r></w:p>
          <w:p><w:r><w:t>答案：见参考图</w:t><a:blip r:embed="a"/></w:r></w:p>
        </w:body></w:document>""")
        archive.writestr("word/_rels/document.xml.rels", """
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img.png"/>
        </Relationships>""")
        archive.writestr("word/media/img.png", data.getvalue())
    first = run_cli(path, "--json")
    assert first.returncode == 0, first.stderr
    assert first.stdout == run_cli(path, "--json").stdout
    assert "base64" not in first.stdout and "docx_" not in first.stdout
    report = json.loads(first.stdout)
    assert report["docx"] == {"questionFigures": 1, "referenceFigures": 1, "missingFigures": 1,
                              "annotatedLayoutEligible": True}
    assert report["blankWarnings"][0]["slots"] == 2


def test_pdf_text_layer_only(tmp_path):
    pdf = pytest.importorskip("pymupdf")
    path = tmp_path / "bank.pdf"
    with pdf.open() as document:
        page = document.new_page()
        path.write_bytes(document.tobytes())
        with pytest.raises(ValueError, match="文字层"):
            inspect_file(path)
        page.insert_text((30, 30), "Sample question. " * 5)
        path.write_bytes(document.tobytes())
    result = run_cli(path, "--json")
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["characters"] >= 80


@pytest.mark.parametrize(("name", "content"), [
    ("bad.txt", b"\xff"), ("blank.md", b" \n"), ("invalid.pptx", b"hello"),
    ("broken.docx", b"broken"), ("broken.pdf", b"broken"),
    # pytest exports the case ID to subprocesses. Keep the large input out of PYTEST_CURRENT_TEST.
    pytest.param("long.txt", b"A" * 400001, id="over-400k-text"),
    ("missing.md", None), ("oversize.txt", None),
])
def test_inspect_failure_has_nonzero_status_and_clear_stderr(tmp_path, name, content):
    path = tmp_path / name
    if content is not None:
        path.write_bytes(content)
    if name == "oversize.txt":
        with path.open("wb") as stream:
            stream.truncate(MAX_FILE_BYTES + 1)
    result = run_cli(path, "--json")
    assert result.returncode == 1 and result.stdout == ""
    assert "Traceback" not in result.stderr
    assert json.loads(result.stderr)["error"]
