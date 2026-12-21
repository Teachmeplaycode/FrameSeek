import io
import zipfile

import pytest

from modules.study.cli import inspect_file
from modules.study.recall.bank_intake import SourceInspection
from modules.study.recall.docx_import import bind_docx_figures, extract_docx_figures


def test_inline_images_at_start_and_after_solution_have_different_roles(tmp_path):
    image = pytest.importorskip("PIL.Image")
    path = tmp_path / "figures.docx"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("word/document.xml", """
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <w:body><w:p><w:r><w:t>三、应用题</w:t></w:r></w:p>
          <w:p><w:r><w:t>5. 依据表格计算。</w:t></w:r></w:p>
          <w:p><w:r><w:t>  </w:t><a:blip r:embed="input"/><w:t>解：步骤见表</w:t><a:blip r:embed="solution"/></w:r></w:p>
          <w:p><w:r><a:blip r:embed="extra"/></w:r></w:p>
        </w:body></w:document>""")
        rels = []
        for i, name in enumerate(("input", "solution", "extra")):
            data = io.BytesIO()
            image.new("RGB", (3, 3), (i, 1, 1)).save(data, "PNG")
            archive.writestr(f"word/media/{name}.png", data.getvalue())
            rels.append(f'<Relationship Id="{name}" Type="word/image" Target="media/{name}.png"/>')
        archive.writestr("word/_rels/document.xml.rels", "<Relationships>" + "".join(rels) + "</Relationships>")
    doc = extract_docx_figures(path.read_bytes())
    assert list(doc.question_refs) == ["F001"]
    assert list(doc.explanation_refs) == ["F002", "F003"]
    rows = [{"stem": "依据表格计算。", "raw": "依据表格计算。", "options": []}]
    bind_docx_figures(rows, doc.text, doc.question_refs, doc.explanation_refs)
    assert rows[0]["figureAssetIds"] == [doc.assets[0]["id"]]
    assert rows[0]["explanationFigureAssetIds"] == [doc.assets[1]["id"], doc.assets[2]["id"]]
    assert inspect_file(path)["figureDiagnostics"] == [{"line": 3, "questionFigures": 1, "referenceFigures": 1}]


def test_option_diagnostics_keep_line_numbers_and_respect_code_examples(tmp_path):
    path = tmp_path / "choices.md"
    text = ("一、选择题\n1. 选出结果。\nA．甲 B．乙\nＣ．原文 D．丁\n答：D\n"
            "2. 样例。\n~~~\nＡ. 示例 D. 示例\n~~~\nA. 甲 B. 乙 D. 丁\n答：A\n"
            "3. 只有三项。\nA. 甲 B. 乙 C. 丙\n答：A\n4. 粘连项。\nA. 甲 B. 乙   C丙   D. 丁\n答：B")
    path.write_text(text, encoding="utf-8")
    report = inspect_file(path)
    assert report["optionDiagnostics"] == [
        {"stemLine": 2, "labels": "ABCD", "status": "normalized"},
        {"stemLine": 6, "labels": "ABD", "status": "needs_review"},
    ]
    assert "原文" not in str(report["optionDiagnostics"])
    for labels, expected in (("Ｃ．丙 D．丁", True), ("D．丁", False)):
        original = f"选择题\n1. 选出结果。\nA．甲 B．乙 {labels}\n参考答案\n1.D"
        check = SourceInspection(original)
        assert ("link_answer_table" in check.tools) is expected


def test_source_inspection_recognizes_analysis_and_design_sections():
    text = (
        "一、判断题\n1. 进程拥有独立地址空间。\n答：√\n"
        "二、分析题\n1. 分析死锁四个必要条件。\n答：互斥、占有且等待、不可抢占、循环等待。\n"
        "三、设计题\n1. 设计读者写者同步方案。\n答：使用信号量互斥。\n"
        "四、名词解释题\n1. 虚拟内存。\n答：逻辑地址与物理地址分离。\n"
    )
    check = SourceInspection(text)
    assert check.sections == ["一、判断题", "二、分析题", "三、设计题", "四、名词解释题"]
