"""A text-searchable raster page still owns pixels outside its text rectangles."""
import base64
import io
import json

import pytest

from modules.study.recall import public_documents as docs
from modules.study.recall.visual_document import read_visual_document

fitz = pytest.importorskip("pymupdf")
Image = pytest.importorskip("PIL.Image")


def _paper(rotation=0, *, raster=True, inline=False, answer_tops=(360, 360)):
    # The left diagram is below the last option. The right diagram is beside
    # the question. A blue patch belongs only to the printed solution.
    with fitz.open() as book, fitz.open() as scan:
        page = book.new_page(width=600, height=800)
        image = scan.new_page(width=600, height=800)
        text = []
        for i, x in enumerate((30, 330), 1):
            text.extend([
                (x, 74, f"{i}. Which color is shown in figure {i}?"),
                (x, 110, "Use the diagram."),
                (x, 235, "A. Red   B. Green" + (" Answer: A" if inline else "")),
                (x, 390, "Explanation: See chart." if inline else "Answer: " + ("A" if i == 1 else "B")),
                (x, 515, "Explanation: See the blue marker."),
            ])
            # The printed answer starts below the top of its adjacent marker.
            image.draw_rect((x + 110, answer_tops[i - 1], x + 160, 450), color=None, fill=(0, 0, 1))
        if raster:
            image.draw_rect((60, 260, 174, 355), color=None, fill=(1, 0, 0))
            image.draw_rect((488, 84, 572, 155), color=None, fill=(0, 1, 0))
            for x, y, line in text:
                image.insert_text((x, y), line)
            page.insert_image(page.rect, stream=image.get_pixmap().tobytes("png"))
        for x, y, line in text:
            page.insert_text((x, y), line, render_mode=3 if raster else 0)
        page.set_rotation(rotation)
        return book.tobytes()


def _pixels(asset, box=None):
    with Image.open(io.BytesIO(base64.b64decode(asset["dataUrl"].split(",")[1]))) as image:
        rgb = image.convert("RGB")
        if box:
            x, y, w, h = (box[k] for k in ("x", "y", "width", "height"))
            rgb = rgb.crop((round(x * image.width), round(y * image.height),
                            round((x + w) * image.width), round((y + h) * image.height)))
        return {color for count, color in rgb.getcolors(maxcolors=100000) if count > 100}


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_searchable_scan_keeps_both_diagrams_away_from_answers_and_neighbors(rotation):
    content = _paper(rotation)
    result = json.loads(docs._render(content, ".pdf", queue_scans=True))
    page, = result["ocr"]["pages"]
    original, = result["ocr"]["assets"]
    assert "_scan" not in page and page["engine"] == "pdf_text"
    assert [q["answer"] for q in page["candidates"]] == ["A", "B"]
    doc = read_visual_document(content)
    assert doc.column_pages == [1] and not doc.scans
    red, green, blue = (255, 0, 0), (0, 255, 0), (0, 0, 255)
    colors = {red, green, blue}
    for q, local, expected in zip(page["candidates"], doc.candidates, [red, green], strict=True):
        assert q["hasPromptFigure"] and q["reviewState"] == "needs_review"
        assert _pixels(original, q["visual"]["box"]) & colors == {expected}
        # A narrow white gap still preserves the entire bottom edge of the diagram.
        if expected == red:
            box = q["visual"]["box"]
            edge = [box["y"] + box["height"], 1 - box["x"], 1 - box["y"], box["x"] + box["width"]]
            assert 355 / 800 <= edge[rotation // 90] < 360 / 800
        ref, = local["figureAssetIds"]
        assert _pixels(next(a for a in doc.assets if a["id"] == ref)) & colors == {expected}
    assert len(doc.assets) == 2 and not doc.missing
    assert any(w["kind"] == "figures" for w in doc.warnings)


def test_regular_text_pdf_does_not_gain_scan_crops_or_review_flags():
    content = _paper(raster=False)
    doc = read_visual_document(content)
    assert not doc.assets and not doc.scans and not doc.warnings
    page, = json.loads(docs._render(content, ".pdf"))["ocr"]["pages"]
    for q in page["candidates"]:
        assert not q["hasPromptFigure"] and q["reviewState"] == "confirmed"
        assert q["visual"]["box"]["width"] < .4


def test_searchable_scan_inline_answer_is_never_exported_as_prompt():
    content = _paper(inline=True)
    doc = read_visual_document(content)
    assert not doc.assets
    page, = json.loads(docs._render(content, ".pdf"))["ocr"]["pages"]
    for q in page["candidates"]:
        assert q["reviewState"] == "needs_review"
        box = q["visual"]["box"]
        assert box["y"] + box["height"] < 235 / 800


def test_no_safe_gap_keeps_editable_original_without_exporting_an_answer():
    content = _paper(answer_tops=(315, 315))
    result = json.loads(docs._render(content, ".pdf"))
    page, = result["ocr"]["pages"]
    assert result["ocr"]["assets"]
    assert all(q.get("hidePreview") and q["reviewState"] == "needs_review" for q in page["candidates"])
    doc = read_visual_document(content)
    assert not doc.assets and doc.missing == 1


def test_unsafe_column_does_not_block_a_valid_crop_or_silence_the_page_warning():
    content = _paper(rotation=90, answer_tops=(315, 360))
    doc = read_visual_document(content)
    left, right = doc.candidates
    assert left["hidePreview"] and not left.get("figureAssetIds")
    asset, = doc.assets
    assert right["figureAssetIds"] == [asset["id"]]
    assert (0, 255, 0) in _pixels(asset) and (0, 0, 255) not in _pixels(asset)
    assert doc.missing == 1 and any(w["kind"] == "missing_figure" for w in doc.warnings)
