"""Reopen real PDFs and exercise ambiguity cases with the same OCR boxes as the editor."""
import pytest

from modules.study.recall import pdf_text
from modules.study.recall.bank_source import extract_pdf
from modules.study.recall.ocr_core import OcrBox, OcrLine

pdf = pytest.importorskip("pymupdf")


def _book(draw):
    with pdf.open() as doc:
        draw(doc.new_page(width=600, height=800))
        return doc.tobytes()


def _editor(content):
    with pdf.open(stream=content, filetype="pdf") as src:
        return pdf_text.extract_pdf_text_lines(src[0], 1)


def _columns(page, y, right, start):
    for i in range(3):
        page.insert_text((42, y + i * 23), f"{start + i}. Left column")
        page.insert_text((right, y + i * 23 + (i % 2) * 4), f"{start + 3 + i}. Right column")


@pytest.mark.parametrize("right", [210, 445])
def test_off_center_numbered_columns_preserve_question_lines(right):
    content = _book(lambda p: _columns(p, 72, right, 1))
    report = extract_pdf(content)
    assert report.column_pages == [1] and not report.warnings
    assert [line[0] for line in report.text.splitlines()] == list("123456")
    assert [line.text for line in _editor(content)] == report.text.splitlines()


def test_gutter_changes_across_section_titles_drawn_after_the_body():
    def draw(p):
        _columns(p, 72, 208, 1)
        _columns(p, 178, 438, 7)
        p.insert_text((255, 43), "Section I", fontsize=18)
        p.insert_text((265, 149), "Section II", fontsize=18)

    content = _book(draw)
    rows = extract_pdf(content).text.splitlines()
    assert rows[::7] == ["Section I", "Section II"]
    assert [int(line.split(".")[0]) for line in rows if line[0].isdigit()] == list(range(1, 13))
    assert [line.text for line in _editor(content)] == rows


def test_middle_of_long_left_stem_is_not_a_spanning_heading():
    def draw(p):
        for i in range(2):
            y = 70 + i * 62
            p.insert_text((40, y), f"{i+1}. This long question continues beyond the physical center of the page.")
            p.insert_text((40, y+18), "A. First option")
            p.insert_text((440, y), f"{i+3}. Short question")
            p.insert_text((440, y+18), "A. Second option")
    result = extract_pdf(_book(draw))
    assert result.column_pages == [1]
    assert [line[:2] for line in result.text.splitlines()] == ["1.", "A.", "2.", "A.", "3.", "A.", "4.", "A."]


@pytest.mark.parametrize("labels", ["ABCDEF", "123456", "112233"])
def test_asymmetric_aligned_answers_and_table_rows_are_not_columns(labels):
    rows = [f"{label}. Long answer choice {i}" for i, label in enumerate(labels)]

    def draw(p):
        for i, text in enumerate(rows):
            p.insert_text((220 if i % 2 else 32, 80 + 22 * (i // 2)), text)

    result = extract_pdf(_book(draw))
    assert not result.column_pages and result.text.splitlines() == rows
    if labels == "112233":
        assert [w["kind"] for w in result.warnings] == ["ambiguous_layout"]


@pytest.mark.parametrize("spacing,jitter", [(.05, 0), (.12, -.001), (.12, .003)])
def test_ocr_boxes_use_same_gutter_order_without_reassigning_identity_or_scores(spacing, jitter):
    rows = [OcrLine(f"cell-{i}", f"{label}. Test", .81 + i * .01, OcrBox(
        (.362 + (i % 3) * .003) if i % 2 else .04, .1 + spacing * (i // 2) + (i % 2) * jitter, .18, .025))
        for i, label in enumerate("142536")]
    report = pdf_text.PdfExtraction(pages=3)
    ordered = pdf_text.order_ocr_lines(reversed(rows), report)
    assert ordered == rows[::2] + rows[1::2]
    assert report.column_pages == [3] and not report.warnings
    assert pdf_text.order_ocr_lines([]) == []


@pytest.mark.parametrize("angle", [90, 180, 270])
def test_editor_boxes_match_rotated_raster(angle):
    def draw(p):
        p.insert_text((88, 113), "Question")
        p.set_rotation(angle)
    content = _book(draw)
    row, = _editor(content)
    with pdf.open(stream=content, filetype="pdf") as doc:
        p = doc[0]
        box = p.search_for(row.text)[0] * p.rotation_matrix
        assert row.box.x == pytest.approx(box.x0 / p.rect.width, abs=.001)
        assert row.box.y == pytest.approx(box.y0 / p.rect.height, abs=.001)
        assert row.box.width == pytest.approx(box.width / p.rect.width, abs=.001)


def test_adjacent_strokes_are_one_blank_but_separate_rules_and_text_underlines_are_not():
    def draw(p):
        p.insert_text((34, 90), "Left")
        for x0, x1 in [(62, 84), (84, 112), (149, 194)]:
            p.draw_line((x0, 92), (x1, 92))
        p.insert_text((116, 90), "Right")
        p.insert_text((34, 140), "Underlined")
        p.draw_line((34, 142), (50, 142))
        p.draw_line((50, 142), (90, 142))

    report = extract_pdf(_book(draw))
    assert report.text == "Left ______ Right ______\nUnderlined"
    assert report.vector_blanks == 2 and not report.warnings


def test_bordered_wrapped_cells_require_a_one_to_one_match_of_every_cell_line():
    def draw(p):
        for x in (50, 230, 400):
            p.draw_line((x, 400), (x, 500))
        for y in (400, 450, 500):
            p.draw_line((50, y), (400, y))
        for text, x, y in [("Time", 242, 420), ("Job", 60, 418), ("Schedule", 60, 434),
                           ("A|B", 60, 475), ("10", 242, 475)]:
            p.insert_text((x, y), text)

    report = extract_pdf(_book(draw))
    assert report.text == "| Job Schedule | Time |\n| --- | --- |\n| A\\|B | 10 |"
    assert report.tables == 1 and not report.vector_blanks and not report.warnings


@pytest.mark.parametrize("delta,mark", [(-5, "^"), (3.5, "_")])
def test_script_geometry_is_used_only_on_a_single_math_symbol(delta, mark):
    def draw(p):
        for y, text in [(80, "1. y = x"), (130, "Chapter")]:
            x = 48 + pdf.get_text_length(text)
            p.insert_text((48, y), text)
            p.insert_text((x + .4, y + delta), "2", fontsize=7)
        p.insert_text((48, 180), "x2 = 3")

    content = _book(draw)
    report = extract_pdf(content)
    assert report.text.splitlines() == [r"1. y = \(x" + mark + r"{2}\)", "Chapter2", "x2 = 3"]
    assert [line.text for line in _editor(content)] == report.text.splitlines()
    assert [w["kind"] for w in report.warnings] == ["formula"]


@pytest.mark.parametrize("numerator,denominator,width", [("x+1", "x-1", 26), ("1", "2", 10)])
def test_centered_fraction_with_equation_anchor_and_off_center_counterexample(numerator, denominator, width):
    def draw(p):
        for y, offset in [(285, 0), (345, 8)]:
            p.insert_text((48, y), "f(x) =")
            center = 93 + width / 2
            for expr, dy in [(numerator, -6), (denominator, 9)]:
                p.insert_text((center - pdf.get_text_length(expr, fontsize=9) / 2 + offset, y + dy),
                              expr, fontsize=9)
            p.draw_line((93, y - 3), (93 + width, y - 3))
    content = _book(draw)
    result = extract_pdf(content)
    assert result.text.splitlines() == [
        "f(x) = \\(\\frac{" + numerator + "}{" + denominator + "}\\)", "f(x) =", numerator, denominator,
    ]
    # The unresolved stack stays in native order for import and geometric order for OCR.
    assert [row.text for row in _editor(content)] == [result.text.splitlines()[0], numerator, "f(x) =", denominator]
    assert not result.vector_blanks and [w["kind"] for w in result.warnings] == ["formula"]


def test_three_simultaneous_labels_never_fold_into_two_columns():
    rows = [f"{label}. Item {label}" for label in "147258369"]

    def draw(p):
        for i, text in enumerate(rows):
            p.insert_text((42 + i % 3 * 189, 80 + i // 3 * 24), text)

    result = extract_pdf(_book(draw))
    assert not result.column_pages and result.text.splitlines() == rows


def test_crossing_a_cell_border_cannot_move_a_word_into_a_neighbor():
    def draw(p):
        for x in (50, 230, 400):
            p.draw_line((x, 400), (x, 500))
        for y in (400, 450, 500):
            p.draw_line((50, y), (400, y))
        for text, x, y in [("Heading", 60, 420), ("Time", 242, 420), ("Misaligned", 195, 475), ("10", 242, 475)]:
            p.insert_text((x, y), text)

    result = extract_pdf(_book(draw))
    assert not result.tables and not result.vector_blanks
    assert result.text.count("Misaligned") == 1
    assert [w["kind"] for w in result.warnings] == ["ambiguous_layout"]


def test_uncertain_shifted_fraction_must_not_become_an_answer_blank():
    def draw(p):
        p.insert_text((48, 285), "f(x) =")
        p.insert_text((96, 280), "10+1", fontsize=9)
        p.insert_text((96, 296), "10-1", fontsize=9)
        p.draw_line((82, 285), (105, 285))

    result = extract_pdf(_book(draw))
    assert not result.vector_blanks
    assert result.text == "f(x) =\n10+1\n10-1"
    assert [w["kind"] for w in result.warnings] == ["formula"]


def test_editor_report_preserves_page_number_formula_and_image_risks():
    def draw(p):
        p.insert_text((48, 60), "f(x) =")
        p.draw_line((80, 60), (145, 60))
        p.insert_text((88, 55), "1 + x")
        p.insert_text((88, 73), "1 - x")
        pix = pdf.Pixmap(pdf.csRGB, pdf.IRect(0, 0, 60, 80), False)
        pix.clear_with(200)
        p.insert_image(pdf.Rect(60, 120, 380, 460), stream=pix.tobytes())

    report = pdf_text.PdfExtraction()
    with pdf.open(stream=_book(draw), filetype="pdf") as src:
        assert pdf_text.extract_pdf_text_lines(src[0], 7, report)
    assert [(w["page"], w["kind"]) for w in report.warnings] == [(7, "formula"), (7, "missing_figure")]
