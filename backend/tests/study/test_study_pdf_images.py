"""Synthetic PDF pages exercising missing image diagnostics without invoking OCR."""
import shutil
from pathlib import Path

import pytest

from modules.study.bank_offline import compile_bank
from modules.study.recall.bank_source import extract_pdf, extract_pdf_for_ai

pdf = pytest.importorskip("pymupdf")
KATEX = Path(__file__).resolve().parents[3] / "front/study/node_modules/katex"


def _book(boxes=(), *, rotation=0, heading=False, overlay=None):
    with pdf.open() as doc:
        image = pdf.Pixmap(pdf.csRGB, pdf.IRect(0, 0, 90, 120), False)
        image.clear_with(220)
        for number in range(1, 4):
            page = doc.new_page(width=600, height=800)
            if number == 2:
                for box in boxes:
                    page.insert_image(box, stream=image.tobytes(), keep_proportion=False)
                if heading:
                    page.insert_text((35, 25), "Use the facts on this page to answer the following question.")
                if overlay is not None:
                    for row in range(9):
                        page.insert_text((35, 130 + row * 60), f"Searchable text on line {row}.", render_mode=overlay)
                page.set_rotation(rotation)
            page.insert_text((35, 46), f"{number}. How many students are present?")
            page.insert_text((35, 66), "Answer: 9")
        return doc.tobytes()


@pytest.mark.parametrize("boxes,options,kind", [
    ([(0, 100, 600, 800)], {"heading": True}, "partial_scan"),
    ([(0, 100, 600, 450), (0, 450, 600, 800)], {}, "partial_scan"),
    ([(20, 135, 500, 750)], {"rotation": 90}, "partial_scan"),
    ([(90, 160, 390, 320)], {}, "missing_figure"),
    ([(90, 160, 390, 320)] * 8, {}, "missing_figure"),  # overlapping copies are not a full-page scan
])
def test_mixed_pdf_warns_on_the_affected_page_without_inventing_text(boxes, options, kind):
    content = _book(boxes, **options)
    result = extract_pdf(content)
    assert [(w["page"], w["kind"]) for w in result.warnings] == [(2, kind)]
    plain = extract_pdf(_book(**options))
    assert (result.text, result.page_starts) == (plain.text, plain.page_starts)
    assert extract_pdf_for_ai(content) == result


@pytest.mark.parametrize("boxes,overlay", [
    ([(510, 16, 570, 48)] * 100, None),  # repeated small logo
    ([(80, 5, 520, 55)], None),  # narrow header
    ([(600, 100, 1200, 700), (-588, 20, 12, 780)], None),  # outside the visible page
    ([(0, 0, 600, 800)], 0),  # text over a background
    ([(0, 0, 600, 800)], 3),  # searchable scan with an invisible text layer
])
def test_page_decorations_and_searchable_backgrounds_do_not_block_practice(boxes, overlay):
    assert not extract_pdf(_book(boxes, overlay=overlay)).warnings


@pytest.mark.parametrize("render_mode", [0, 3])
def test_sparse_labels_over_a_full_page_scan_still_warn(render_mode):
    labels = ["Quiz", "1. Choose A or B.", "Answer: A"]
    with pdf.open() as doc:
        page = doc.new_page(width=600, height=800)
        image = pdf.Pixmap(pdf.csRGB, pdf.IRect(0, 0, 90, 120), False)
        image.clear_with(220)
        page.insert_image(page.rect, stream=image.tobytes())
        for y, label in zip((40, 400, 760), labels, strict=True):
            page.insert_text((35, y), label, render_mode=render_mode)
        result = extract_pdf(doc.tobytes())
    assert result.text == "\n".join(labels)
    assert [(w["page"], w["kind"]) for w in result.warnings] == [(1, "partial_scan")]


def test_image_metadata_error_keeps_readable_text(monkeypatch):
    content = _book()
    original = extract_pdf(content)
    get_images = pdf.Page.get_image_info

    def read(page):
        if page.number == 1:
            raise RuntimeError("invalid placement")
        return get_images(page)

    monkeypatch.setattr(pdf.Page, "get_image_info", read)
    result = extract_pdf(content)
    assert result.text == original.text
    assert [(w["page"], w["kind"]) for w in result.warnings] == [(2, "ambiguous_layout")]


@pytest.mark.skipif(not shutil.which("node") or not KATEX.is_dir(), reason="needs study parser dependencies")
def test_missing_pdf_diagram_only_blocks_questions_on_its_page(tmp_path):
    path = tmp_path / "mixed.pdf"
    path.write_bytes(_book([(90, 160, 390, 320)]))
    study, assets, report, _ = compile_bank(path, repair=True)
    assert report["ready"] == 2 and not assets
    assert [row["index"] for row in report["needsReview"]] == [2]
    assert study["questions"][1]["answerNeedsReview"]


def test_pdf_requiring_a_password_fails_before_page_extraction():
    with pdf.open() as doc:
        doc.new_page()
        content = doc.tobytes(encryption=pdf.PDF_ENCRYPT_AES_256, owner_pw="owner", user_pw="reader")
    with pytest.raises(ValueError, match="密码"):
        extract_pdf(content)
