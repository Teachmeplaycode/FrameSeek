"""Synthetic PDFs, written and reopened by the same reader used for local imports."""
import pytest

from modules.study.recall.bank_source import extract_pdf, extract_text
from modules.study.recall.pdf_text import extract_pdf_page_text, extract_pdf_text_lines, is_good_text_layer

pdf = pytest.importorskip("pymupdf")


def _page(doc):
    return doc.new_page(width=600, height=800)


@pytest.mark.parametrize("spacing", [20, 45])
def test_column_reading_order_shared_by_import_and_ocr_editor(spacing):
    with pdf.open() as doc:
        page = _page(doc)
        page.insert_text((257, 40), "Sample exam heading")
        for i in range(3):
            y = 90 + spacing * i
            page.insert_text((48, y), f"{i + 1}. 左栏第{i + 1}题的题干是什么？", fontname="china-s")
            page.insert_text((330, y), f"{i + 4}. 右栏第{i + 4}题的题干是什么？", fontname="china-s")
        page.insert_text((48, 730), "End of page")
        content = doc.tobytes()
    result = extract_pdf(content)
    assert result.column_pages == [1]
    assert not result.warnings
    lines = result.text.splitlines()
    assert [line[0] for line in lines[1:-1]] == list("123456")
    assert lines[0] == "Sample exam heading" and lines[-1] == "End of page"
    assert result.text == extract_text(content, ".pdf")
    with pdf.open(stream=content, filetype="pdf") as src:
        editor = extract_pdf_text_lines(src[0], 3)
        assert is_good_text_layer(editor)
        assert [row.text for row in editor] == lines
        assert [row.id for row in editor] == [f"p3_l{i}" for i in range(1, 9)]
        assert editor[3].box.x < editor[4].box.x and editor[3].box.y > editor[4].box.y


def test_single_column_preserves_native_order_and_ocr_boxes_keep_geometric_order():
    with pdf.open() as doc:
        page = _page(doc)
        page.insert_text((48, 120), "Written first")
        page.insert_text((48, 70), "Written second")
        content = doc.tobytes()
    with pdf.open(stream=content, filetype="pdf") as src:
        assert extract_pdf_page_text(src[0]) == "Written first\nWritten second"
        assert [row.text for row in extract_pdf_text_lines(src[0], 1)] == ["Written second", "Written first"]
    assert extract_pdf(content).column_pages == []
    with pytest.raises(ValueError, match="文字层"):
        extract_text(content, ".pdf")  # Keep the original minimum for the AI import path.


def test_spanning_heading_separates_two_reading_bands_and_numeric_cells_are_not_prose():
    with pdf.open() as doc:
        p = _page(doc)
        for i in range(3):
            p.insert_text((45, 60 + i * 20), f"Paragraph on the left {i}")
            p.insert_text((320, 60 + i * 20), f"Paragraph on the right {i}")
        p.insert_text((265, 120), "A spanning heading")
        for i in range(3):
            p.insert_text((45, 140 + i * 20), str(i) + "111111111111")
            p.insert_text((320, 140 + i * 20), str(i) + "222222222222")
        p.insert_text((45, 280), "Unrelated body")
        p.insert_text((45, 260), "Unrelated marginal note")
        result = extract_pdf(doc.tobytes())
    assert result.column_pages == [1]
    assert result.text.splitlines() == [
        *(f"Paragraph on the {side} {i}" for side in ("left", "right") for i in range(3)),
        "A spanning heading",
        *(str(i) + digit * 12 for i in range(3) for digit in ("1", "2")),
        "Unrelated body", "Unrelated marginal note",
    ]


@pytest.mark.parametrize("labels", ["ABCDEF", "123456", "112233"])
def test_aligned_option_rows_and_repeated_question_numbers_are_not_reordered(labels):
    with pdf.open() as doc:
        page = _page(doc)
        rows = [f"{label}. Long option text {i}" for i, label in enumerate(labels)]
        for i, row in enumerate(rows):
            page.insert_text((330 if i % 2 else 45, 75 + 20 * (i // 2)), row)
        result = extract_pdf(doc.tobytes())
    assert not result.column_pages and not result.tables
    assert result.text.splitlines() == rows
    if labels == "112233":
        assert result.warnings[0]["kind"] == "ambiguous_layout"


def test_real_separate_text_runs_and_trailing_rule_have_blanks_without_guessing_from_whitespace():
    with pdf.open() as doc:
        page = _page(doc)
        page.insert_text((48, 90), "Fill in")
        page.draw_line((80, 92), (130, 92))
        page.insert_text((133, 90), "please")
        page.draw_rect(pdf.Rect(170, 91, 240, 93), fill=(0, 0, 0))
        page.insert_text((244, 90), "now.")
        page.insert_text((48, 140), "End:")
        page.draw_line((76, 142), (140, 142))
        page.insert_text((48, 190), "underlined")
        page.draw_line((48, 192), (100, 192))
        page.insert_text((148, 190), "not a blank")
        page.draw_line((40, 220), (560, 220))
        result = extract_pdf(doc.tobytes())
    assert result.text.startswith("Fill in ______ please ______ now.\nEnd: ______")
    assert result.vector_blanks == result.text.count("______") == 3
    assert "underlined" in result.text and "not a blank" in result.text
    assert not result.tables and not result.warnings


def test_literal_space_run_only_becomes_a_blank_if_the_vector_line_covers_it():
    with pdf.open() as doc:
        p = _page(doc)
        for y in (90, 125):
            p.insert_text((48, y), "Start               End")
        p.draw_line((72, 92), (116, 92))
        p.insert_text((48, 165), r"Original $x^2 + y^2 = z^2$ and ______")
        result = extract_pdf(doc.tobytes())
    assert result.text.splitlines() == [
        "Start ______ End", "Start               End", r"Original $x^2 + y^2 = z^2$ and ______",
    ]
    assert result.vector_blanks == 1 and not result.warnings


def _grid(page, *, merged=False):
    for x in (50, 210, 390, 540):
        page.draw_line((x, 340 if merged and x == 210 else 300), (x, 380))
    for y in (300, 340, 380):
        page.draw_line((50, y), (540, y))
    for i, x in enumerate((60, 225, 405)):
        for j, y in enumerate((320, 360)):
            if not (merged and i == 1 and j == 0):
                page.insert_text((x, y), (("Job", "Time", "Value"), ("A|B", "4", "7"))[j][i])


def test_ruled_grid_replaces_cell_fragments_once_and_does_not_pollute_cli_stdout(capfd):
    with pdf.open() as doc:
        page = _page(doc)
        page.insert_text((48, 260), "Question")
        _grid(page)
        page.insert_text((48, 430), "Answer")
        content = doc.tobytes()
    result = extract_pdf(content)
    assert result.text.splitlines() == [
        "Question", "| Job | Time | Value |", "| --- | --- | --- |", "| A\\|B | 4 | 7 |", "Answer",
    ]
    assert result.tables == 1 and result.vector_blanks == 0 and not result.warnings
    assert result == extract_pdf(content)
    assert capfd.readouterr().out == ""


def test_merged_header_keeps_a_vacant_column_without_inventing_values():
    with pdf.open() as doc:
        _grid(_page(doc), merged=True)
        result = extract_pdf(doc.tobytes())
    assert result.tables == 1 and not result.vector_blanks and not result.warnings
    assert result.text.splitlines() == ["| Job |  | Value |", "| --- | --- | --- |", r"| A\|B | 4 | 7 |"]


def test_both_merge_directions_route_text_to_the_origin_even_if_written_in_the_covered_slot():
    with pdf.open() as doc:
        page = _page(doc)
        for x in (50, 210, 390, 540):
            page.draw_line((x, 340 if x == 210 else 300), (x, 420))
        for y in (300, 340, 380, 420):
            page.draw_line((210 if y == 380 else 50, y), (540, y))
        for x, y, value in [(225, 320, "Merged"), (405, 320, "Value"), (60, 391, "A"),
                            (225, 360, "1"), (225, 400, "2"), (405, 360, "3"), (405, 400, "4")]:
            page.insert_text((x, y), value)
        result = extract_pdf(doc.tobytes())
    assert result.tables == 1 and not result.warnings
    assert result.text.splitlines() == [
        "| Merged |  | Value |", "| --- | --- | --- |", "| A | 1 | 3 |", "|  | 2 | 4 |",
    ]


def _three_rules(page, rows, *, strokes=(100, 128, 186), offset=0):
    for y in strokes:
        page.draw_line((45, y), (550, y))
    for j, row in enumerate(rows):
        for i, text in enumerate(row):
            x = (65, 245, 435)[i] + (offset if j == 2 and i == 1 else 0)
            page.insert_text((x, 119 + 27*j + i*.5), text, fontname="china-s")


def test_three_horizontal_rules_preserve_chinese_data_and_editor_box_without_math_warnings():
    with pdf.open() as doc:
        page = _page(doc)
        page.insert_text((45, 70), "1. Compare the values.")
        _three_rules(page, [("组别", "时间", "结果"), ("甲", "12", "16"), ("乙", "10", "18")])
        page.insert_text((45, 218), "Answer: 4")
        content = doc.tobytes()
    result = extract_pdf(content)
    assert result.tables == 1 and not result.warnings and not result.vector_blanks
    table = "| 组别 | 时间 | 结果 |\n| --- | --- | --- |\n| 甲 | 12 | 16 |\n| 乙 | 10 | 18 |"
    assert result.text == f"1. Compare the values.\n{table}\nAnswer: 4"
    with pdf.open(stream=content, filetype="pdf") as doc:
        _, line, _ = extract_pdf_text_lines(doc[0], 1)
    assert line.text == table
    assert line.box.y == pytest.approx(100 / 800)
    assert line.box.height == pytest.approx(86 / 800)


@pytest.mark.parametrize("rows,strokes,offset", [
    ([("A. 选项", "B. 选项"), ("C. 选项", "D. 选项"), ("E. 选项", "F. 选项")], (100, 128, 186), 0),
    ([("A．1", "B．2"), ("C．3", "D．4")], (100, 128, 186), 0),
    ([("This is the first paragraph", "This is the second paragraph")] * 3, (100, 128, 186), 0),
    ([("左栏正文。", "右栏正文。")] * 3, (100, 128, 186), 0),
    ([("甲", "乙")] * 3, (100, 186), 0),
    ([("甲", "乙")] * 3, (100, 128, 186), 60),
    ([("甲", "乙"), ("普通段落",), ("甲", "乙")], (100, 128, 186), 0),
])
def test_rules_require_aligned_non_prose_cells(rows, strokes, offset):
    with pdf.open() as doc:
        _three_rules(_page(doc), rows, strokes=strokes, offset=offset)
        result = extract_pdf(doc.tobytes())
    assert not result.tables and "| ---" not in result.text
    assert all(value in result.text for row in rows for value in row)


def test_filled_rules_centered_labels_and_right_aligned_values_do_not_use_native_write_order():
    with pdf.open() as doc:
        page = _page(doc)
        for y in (100, 130, 200):
            page.draw_rect((50, y, 420, y + 1), color=None, fill=(0, 0, 0))
        for y, label, value in [(184, "B", "1000"), (119, "Category", "Count"), (152, "Alpha", "7")]:
            page.insert_text((380 - pdf.get_text_length(value), y), value)
            page.insert_text((120 - pdf.get_text_length(label) / 2, y), label)
        result = extract_pdf(doc.tobytes())
    assert result.tables == 1 and not result.vector_blanks and not result.warnings
    assert result.text.splitlines() == ["| Category | Count |", "| --- | --- |", "| Alpha | 7 |", "| B | 1000 |"]


def _scan(page):
    image = pdf.Pixmap(pdf.csRGB, pdf.IRect(0, 0, 60, 80), False)
    image.clear_with(190)
    page.insert_image(page.rect, stream=image.tobytes())


def test_scans_and_stacked_formulae_point_to_exact_pages_without_fabricated_latex():
    with pdf.open() as doc:
        p = _page(doc)
        p.insert_text((48, 90), "f(x) =")
        p.draw_line((80, 90), (145, 90))
        p.insert_text((88, 85), "1 + x")
        p.insert_text((88, 103), "1 - x")
        _scan(_page(doc))
        p = _page(doc)
        _scan(p)
        p.insert_text((48, 50), "Page 3")
        p = _page(doc)
        p.insert_text((60, 210), "x")
        p.insert_text((66, 205), "2", fontsize=7)
        p.insert_text((70, 210), " = 4")
        result = extract_pdf(doc.tobytes())
    assert result.pages == 4
    assert result.page_starts == [1, 5, 7, 9]
    assert result.text.splitlines()[result.page_starts[2] - 1] == "Page 3"
    assert not result.vector_blanks and "______" not in result.text and "\\frac" not in result.text
    assert "1 + x" in result.text and "1 - x" in result.text
    assert [(w["page"], w["kind"]) for w in result.warnings] == [
        (1, "formula"), (2, "missing_text"), (3, "partial_scan"), (4, "formula"),
    ]


@pytest.mark.parametrize("footer", ["", "1"])
def test_no_text_layer_in_scan_or_scan_with_only_page_number(footer):
    with pdf.open() as doc:
        p = _page(doc)
        _scan(p)
        if footer:
            p.insert_text((290, 740), footer)
        with pytest.raises(ValueError, match="没有可读取的文字层.*扫描件"):
            extract_pdf(doc.tobytes())
