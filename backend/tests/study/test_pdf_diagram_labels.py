"""External PDF labels must stay at their original locations around each diagram."""
import base64
import io
import json

import pytest

from modules.study.recall import public_documents as docs
from modules.study.recall.visual_document import read_visual_document

fitz = pytest.importorskip("pymupdf")
Image = pytest.importorskip("PIL.Image")


def _charts(rotation=0, *, labels=True):
    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        for n, x in enumerate((30, 330), 1):
            page.insert_text((x, 52), f"{n}. Which side is longer?")
            page.insert_text((x, 82), "Look at the chart.")
            ink = (1, 0, 0) if n == 1 else (0, 1, 0)
            page.draw_polyline([(x + 75, 110), (x + 75, 190), (x + 185, 190)],
                               color=None, fill=ink, closePath=True)
            if labels:
                for dx, y, text in [(70, 103, "A"), (30, 143, "25 cm"), (193, 188, "B"),
                                    (105, 210, "Time (s)")]:
                    page.insert_text((x + dx, y), text, color=ink)
            page.insert_text((x, 227), "A. AB   B. AC")
            page.insert_text((x, 250), "Answer: A")
            page.insert_text((x, 273), "Explanation: Compare.")
            page.draw_rect((x + 75, 288, x + 185, 368), fill=(0, 0, 1), color=None)
            if labels:
                page.insert_text((x + 105, 387), "42", color=(0, 0, 1))
        page.set_rotation(rotation)
        return pdf.tobytes()


def _image(asset, box=None):
    with Image.open(io.BytesIO(base64.b64decode(asset["dataUrl"].split(",")[1]))) as src:
        if not box:
            return src.convert("RGB")
        x, y, w, h = (box[k] for k in ("x", "y", "width", "height"))
        return src.crop((round(x * src.width), round(y * src.height),
                         round((x + w) * src.width), round((y + h) * src.height))).convert("RGB")


def _edges(image, rotation, color):
    im = image.rotate(rotation, expand=True)
    palette = {rgb for _, rgb in im.getcolors(100000)}
    assert (0, 0, 0) not in palette  # stem, option and printed answer
    assert palette & {(255, 0, 0), (0, 255, 0), (0, 0, 255)} == {color}
    w, h = im.size
    if color == (0, 0, 255):
        assert any(rgb == color for _, rgb in im.crop((0, .88*h, w, h)).getcolors(100000))
        return
    # The four text objects extend past the four edges of the solid triangle.
    assert w / h == pytest.approx(170 / 122, abs=.02)
    for box in [(0, 0, .2*w, h), (.94*w, 0, w, h), (0, 0, w, .14*h), (0, .88*h, w, h)]:
        assert any(rgb == color for _, rgb in im.crop(box).getcolors(100000))


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_prompt_and_solution_keep_vector_labels_and_exclude_text(rotation):
    data = _charts(rotation)
    result = json.loads(docs._render(data, ".pdf"))
    original, = result["ocr"]["assets"]
    page, = result["ocr"]["pages"]
    doc = read_visual_document(data)
    assert doc.column_pages == [1] and len(doc.assets) == 4
    assets = {a["id"]: a for a in [*result["figureAssets"], *doc.assets]}
    for q, local, color in zip(page["candidates"], doc.candidates, [(255, 0, 0), (0, 255, 0)], strict=True):
        assert q["answer"] == "A" and [o["text"] for o in q["options"]] == ["AB", "AC"]
        _edges(_image(original, q["visual"]["figureBox"]), rotation, color)
        _edges(_image(assets[local["figureAssetIds"][0]]), rotation, color)
        for candidate in (q, local):
            _edges(_image(assets[candidate["explanationFigureAssetIds"][0]]), rotation, (0, 0, 255))


def test_unlabeled_image_does_not_expand_to_an_adjacent_sentence_or_options():
    data = _charts(labels=False)
    page, = json.loads(docs._render(data, ".pdf"))["ocr"]["pages"]
    for q in page["candidates"]:
        box = q["visual"]["figureBox"]
        assert box["width"] * 600 / (box["height"] * 800) == pytest.approx(110 / 80, abs=.001)


def test_axis_ticks_keep_their_positions_without_the_adjacent_prompt_or_options():
    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        page.insert_text((48, 85), "1. How long does the motion last?")
        page.insert_text((48, 113), "Read the axis")
        page.draw_rect((110, 123, 290, 230), fill=(1, 0, 0), color=None)
        for x, t in [(106, "0"), (196, "5"), (284, "10")]:
            page.insert_text((x, 248), t)
        page.insert_text((160, 266), "Time (s)")
        page.insert_text((48, 284), "A. 5 seconds    B. 10 seconds")
        page.insert_text((48, 302), "Answer: B")
        data = pdf.tobytes()
    result = json.loads(docs._render(data, ".pdf"))
    q, = result["ocr"]["pages"][0]["candidates"]
    box = q["visual"]["figureBox"]
    assert 105 < box["x"] * 600 < 107 and (box["x"] + box["width"]) * 600 > 295
    assert box["y"] * 800 == pytest.approx(123)
    assert 266 < (box["y"] + box["height"]) * 800 < 272
    asset, = read_visual_document(data).assets
    im = _image(asset)
    for x in (.025, .49, .97):
        tick = im.crop(((x - .024)*im.width, .78*im.height, (x + .024)*im.width, .9*im.height))
        assert tick.convert("L").getextrema()[0] < 40


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_table_and_connected_thin_strokes_stay_in_prompt_without_solution_or_underline(rotation):
    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        page.insert_text((48, 65), "1. Compare the graph and table.")
        page.draw_line((50, 80), (220, 80))
        for y in (100, 130, 165):
            page.draw_line((50, y), (410, y))
        for x, y, text in [(70, 120, "Time"), (270, 120, "Speed"), (70, 150, "2"), (270, 150, "8")]:
            page.insert_text((x, y), text)
        for start, stop in [((90, 205), (90, 300)), ((90, 300), (305, 300)), ((185, 300), (185, 245))]:
            page.draw_line(start, stop, color=(1, 0, 0), width=2)
        page.insert_text((48, 340), "Answer: 4")
        page.insert_text((48, 365), "Explanation: see below.")
        page.draw_rect((80, 395, 160, 440), fill=(0, 0, 1), color=None)
        page.set_rotation(rotation)
        data = pdf.tobytes()
    result = json.loads(docs._render(data, ".pdf"))
    original, = result["ocr"]["assets"]
    question, = result["ocr"]["pages"][0]["candidates"]
    assert "| Time | Speed |" in question["stem"] and question["answer"] == "4"
    prompt = _image(original, question["visual"]["box"]).rotate(rotation, expand=True)
    assert prompt.height / prompt.width > .6
    assert question["hasPromptFigure"]
    diagram = _image(original, question["visual"]["figureBox"]).rotate(rotation, expand=True)
    assert diagram.width / diagram.height == pytest.approx(217 / 97, abs=.035)
    doc = read_visual_document(data)
    assert doc.tables == 1 and len(doc.assets) == 2
    for image in [diagram, _image(doc.assets[0])]:
        palette = {rgb for _, rgb in image.getcolors(100000)}
        assert (255, 0, 0) in palette and (0, 0, 255) not in palette and (0, 0, 0) not in palette


def test_bordered_table_is_not_a_figure_but_a_vector_picture_in_a_cell_is():
    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        page.insert_text((48, 65), "1. Identify the colored object.")
        for x in (50, 220, 400):
            page.draw_line((x, 100), (x, 225))
        for y in (100, 145, 225):
            page.draw_line((50, y), (400, y))
        for x, y, text in [(70, 120, "Name"), (240, 120, "Icon"), (70, 175, "First")]:
            page.insert_text((x, y), text)
        page.insert_text((48, 260), "Answer: circle")
        plain = pdf.tobytes()
        page.draw_circle((280, 185), 25, color=None, fill=(1, 0, 0))
        data = pdf.tobytes()
    doc = read_visual_document(plain)
    assert doc.tables == 1 and not doc.assets and not doc.missing
    doc = read_visual_document(data)
    assert doc.tables == 1 and not doc.missing
    image, = doc.assets
    assert _image(image).getpixel((image["width"] // 2, image["height"] // 2)) == (255, 0, 0)
    assert image["width"] == pytest.approx(image["height"], abs=1)
    q, = doc.candidates
    assert q["figureAssetIds"] == [image["id"]]
    assert q["visual"]["figureBox"]["width"] == pytest.approx(50 / 600, abs=1e-6)
    assert (q["visual"]["box"]["y"] + q["visual"]["box"]["height"]) * 800 >= 225


def test_individually_drawn_cells_do_not_export_the_middle_of_a_grid_as_a_picture():
    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        page.insert_text((45, 50), "1. Compare table entries.")
        for x in (50, 180, 310):
            for y in (90, 140, 190):
                page.draw_rect((x, y, x + 130, y + 50))
                page.insert_text((x + 10, y + 25), str(x*y))
        doc = read_visual_document(pdf.tobytes())
    assert doc.tables == 1 and not doc.assets and not doc.missing
