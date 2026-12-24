"""Assign visible PDF graphics and crop prompts in unrotated reading coordinates."""
from __future__ import annotations

import base64
import io
import uuid
from dataclasses import dataclass, field, replace

from .ocr_core import OcrBox, OcrLine, box_to_dict, normalize_box, union_boxes
from .ocr_repair import recover_option_gaps
from .payloads import page_payload
from .pdf_text import INVALID_GLYPH, PdfExtraction, extract_pdf_text_lines, order_ocr_lines
from .question_candidates import OPTION_RE, QUESTION_ANCHOR_RE, key_marker

SCAN_REVIEW = "扫描识别可能漏字或缺图，请对照原页核对。"
NO_SCAN = "未能识别扫描内容，已保留原页供核对。"


@dataclass
class Layout:
    lines: list[OcrLine] = field(default_factory=list)
    graphics: list[OcrBox] = field(default_factory=list)
    rotation: int = 0
    warnings: list[dict] = field(default_factory=list)
    engine: str = "manual"
    raster_backed: bool = False

    @property
    def needs_scan(self):
        return not self.lines or any(w["kind"] in {"partial_scan", "invalid_glyphs"} for w in self.warnings)


def _is_table(line):
    return line.text.startswith("|") and "\n| --- |" in line.text


def _graphic_bounds(page):
    """Collect connected thin strokes before applying the illustration size cutoff."""
    strokes = []
    for kind, bounds in page.get_bboxlog():
        if kind not in {"fill-image", "stroke-path", "fill-path"}:
            continue
        x, y, right, bottom = bounds
        if min(right - x, bottom - y) >= 12:
            yield kind, bounds
        elif kind != "fill-image" and max(right - x, bottom - y) >= 12:
            strokes.append({"rect": type(page.rect)(bounds)})
    # A single underline cannot form a two-dimensional object. Bound the
    # clustering cost on pages containing thousands of drawing operations.
    if 2 <= len(strokes) <= 512 and hasattr(page, "cluster_drawings"):
        for rect in page.cluster_drawings(drawings=strokes, x_tolerance=1, y_tolerance=1):
            if min(rect.width, rect.height) >= 12:
                yield "stroke-path", rect


def _graphics(page, lines, table_cells=()):
    """Keep page-sized scans separate from individually assignable illustrations."""
    width, height = page.rect.width, page.rect.height
    seen = set()
    graphics = []
    raster_backed = False
    tables = [line.box for line in lines if _is_table(line)]
    cells = [normalize_box([(x, y), (r, b)], width, height) for x, y, r, b in table_cells]
    # A three-line table has no physical vertical cell edges. Use its own
    # outer boundary even when there is another, fully ruled table nearby.
    cells.extend(t for t in tables if not any(_inside(t, cell, .001) for cell in cells))
    for kind, (x, y, right, bottom) in _graphic_bounds(page):
        box = normalize_box([(x, y), (right, bottom)], width, height)
        if box.width * box.height > .48:
            raster_backed |= kind == "fill-image"
            continue
        if min(box.width, box.height) < .025 or len(graphics) >= 128:
            continue
        if box.y < .065 and box.height < .075 or box in seen:
            continue
        # Grid strokes can extend half a pen width outside the table. A
        # picture inset within a cell must remain independently assignable.
        if kind != "fill-image" and any(_inside(t, box, .015) for t in tables):
            if not any(_inside(cell, box, -.003) for cell in cells):
                continue
        seen.add(box)
        graphics.append(box)
    return graphics, raster_backed


def inspect_page(page, number: int, report: PdfExtraction | None = None) -> Layout:
    report = report or PdfExtraction()
    start = len(report.warnings)
    rotation = page.rotation
    try:
        if rotation:
            page.set_rotation(0)
        table_cells = []
        lines = extract_pdf_text_lines(page, number, report, table_cells=table_cells)
        try:
            graphics, raster_backed = _graphics(page, lines, table_cells)
        except (ValueError, RuntimeError):
            report.warn("ambiguous_layout", "未能读取图形位置，请核对原页。")
            graphics, raster_backed = [], False
    finally:
        if rotation:
            page.set_rotation(rotation)
    return Layout(lines, graphics, rotation, report.warnings[start:], "pdf_text" if lines else "manual", raster_backed)


def rotate(box, rotation):
    for _ in range(rotation % 360 // 90):
        box = OcrBox(max(0, 1 - box.y - box.height), box.x, box.height, box.width)
    return box


def _inside(outer, inner, pad=0):
    return (outer.x - pad <= inner.x and outer.y - pad <= inner.y and
            inner.x + inner.width <= outer.x + outer.width + pad and
            inner.y + inner.height <= outer.y + outer.height + pad)


def _overlaps(a, b):
    w = min(a.x + a.width, b.x + b.width) - max(a.x, b.x)
    h = min(a.y + a.height, b.y + b.height) - max(a.y, b.y)
    return w > .35 * min(a.width, b.width) and h > .45 * min(a.height, b.height)


def supplement(layout: Layout, png: bytes, number: int, report: PdfExtraction | None = None):
    """Keep usable native text. A damaged line may have a legible raster copy."""
    from .ocr_engine import recognize_scan

    try:
        found, engine = recognize_scan(png, number)
    except (RuntimeError, ImportError, ValueError, OSError):
        return
    merge_detections(layout, found, engine, number, png, report)


def _can_restore(source, reading):
    """Never trade a damaged line for a fragment that loses its printed boundary."""
    if reading.confidence < .25 or INVALID_GLYPH.search(reading.text):
        return False
    a, b = source.box, reading.box
    if min(a.x + a.width, b.x + b.width) - max(a.x, b.x) < .55 * a.width:
        return False

    def label(match):
        return match[1].strip(")）、．。.（(").casefold()

    for pattern in (QUESTION_ANCHOR_RE, OPTION_RE):
        if original := pattern.match(source.text):
            parsed = pattern.match(reading.text)
            if not parsed or label(original) != label(parsed):
                return False
    if marker := key_marker(source.text):
        recovered = key_marker(reading.text)
        if not recovered or marker.lastgroup != recovered.lastgroup:
            return False
    return True


def merge_detections(layout, found, engine, number, png, report=None):
    if not found or len(found) > 1000 or sum(len(line.text) for line in found) > 100_000:
        return
    native = layout.lines
    damaged = {i: [] for i, line in enumerate(native) if INVALID_GLYPH.search(line.text)}
    extra = []
    for index, line in enumerate(found):
        box = rotate(line.box, -layout.rotation)
        # A low-confidence line may be the next question or the key. Removing it
        # merges questions and can expose solutions. Review instead of dropping.
        if not line.text.strip():
            continue
        hits = (i for i, t in enumerate(native) if _overlaps(box, t.box))
        first = next(hits, None)
        reading = replace(line, id=f"p{number}_scan{index}", box=box)
        if first is None:
            extra.append(reading)
        elif first in damaged and next(hits, None) is None:
            damaged[first].append(reading)
    # Only trust unambiguous one-to-one pairs. Retain the page warning for review.
    restored = {i: rows[0] for i, rows in damaged.items()
                if len(rows) == 1 and _can_restore(native[i], rows[0])}
    if extra or restored:
        rows = [restored.get(i, line) for i, line in enumerate(native)]
        layout.lines = order_ocr_lines([*rows, *extra], report)
        if not layout.rotation:
            layout.lines = recover_option_gaps(layout.lines, png, number)
        layout.engine = engine


def _crop(image, box):
    width, height = image.size
    return image.crop((int(box.x * width), int(box.y * height),
                       min(width, round((box.x + box.width) * width)),
                       min(height, round((box.y + box.height) * height))))


def _raster_separator(image, rotation, left, right, prompt_bottom, key):
    """Find a short band of paper above a printed answer, within its column."""
    from PIL import Image

    # A diagram beside a key can start above the key's text rectangle. Limit
    # the search to two line heights so we can't jump over a tall illustration.
    start = max(prompt_bottom, key.y - 2 * key.height)
    if start >= key.y or left >= right:
        return None
    band = OcrBox(left, start, right - left, key.y - start)
    strip = _crop(image, rotate(band, rotation))
    if rotation:
        strip = strip.rotate(rotation, expand=True)
    if min(strip.size) < 2:
        return None
    ink = strip.convert("L").point(lambda value: 255 if value < 242 else 0)
    rows = ink.resize((1, strip.height), Image.Resampling.BOX).tobytes()
    required = max(2, round(.12 * key.height * strip.height / band.height))
    run = 0
    for distance, density in enumerate(reversed(rows), 1):
        run = run + 1 if density <= 1 else 0  # tolerate isolated specks
        if run >= required:
            return key.y - (distance - required / 2) * band.height / strip.height
    return None


def webp_bytes(image, limit=300 << 10):
    """Lossless keeps print and thin lines sharp, and is small for them. A photograph is neither."""
    for options in ({"lossless": True}, {"quality": 84}):
        output = io.BytesIO()
        image.save(output, "WEBP", method=3, **options)
        if output.tell() <= limit:
            break
    return output.getvalue()


def _asset(image, box, webp=False):
    crop = _crop(image, box)
    if min(crop.size) < 2:
        return None
    if webp:
        data = webp_bytes(crop, 200 << 10)
    else:
        output = io.BytesIO()
        crop.save(output, "PNG")
        data = output.getvalue()
    mime = "image/webp" if webp else "image/png"
    return {"id": "pdf_" + uuid.uuid4().hex, "mimeType": mime,
            "dataUrl": f"data:{mime};base64," + base64.b64encode(data).decode("ascii"),
            "width": crop.width, "height": crop.height}


def _bounds(anchor, anchors):
    # A lower question in the same column ends this block. An adjacent column
    # starts a new horizontal region, even when its first question is higher.
    left, right, bottom = 0., 1., 1.
    for other in anchors:
        if other is anchor:
            continue
        if abs(other.x - anchor.x) < .24:
            if other.y > anchor.y:
                bottom = min(bottom, other.y)
        elif other.x > anchor.x:
            right = min(right, other.x - .012)
        else:
            left = max(left, anchor.x - .02)
    return left, right, bottom


def _review(page, candidate, warning):
    if not candidate["ignored"]:
        page["pageReviewState"] = candidate["reviewState"] = "needs_review"
        if warning not in candidate["warnings"]:
            candidate["warnings"].append(warning)


def _diagram_labels(drawings, lines, left, right, top, bottom):
    """Find detached vertex names, dimensions and ticks within the same role."""
    labels = set()
    if not drawings:
        return labels
    for line in lines:
        text, box = line.text.strip(), line.box
        if (box.x < left or box.x + box.width > right or box.y < top or box.y + box.height > bottom
                or not text or _is_table(line) or key_marker(text) or OPTION_RE.match(text)
                or text.endswith((".", "。", "?", "？", "!", "！", ":", "："))
                or len(text) > 32 or (len(text.split()) > 4 and any(c.isalpha() for c in text))):
            continue
        # Measure against the original shapes, never a growing label union:
        # a row of ticks must not reach out to the next paragraph or column.
        margin = min(.04, 1.8 * box.height)
        for shape in drawings:
            dx = max(box.x - shape.x - shape.width, shape.x - box.x - box.width, 0)
            dy = max(box.y - shape.y - shape.height, shape.y - box.y - box.height, 0)
            # Above/below the chart, an unrelated sentence can brush a
            # corner. Require the label's midpoint to align with the chart.
            if dy and not shape.x - margin <= box.x + box.width / 2 <= shape.x + shape.width + margin:
                continue
            if dx + dy <= margin:
                labels.add(box)
                break
    return labels


def _leading_diagram(layout, anchor, anchors, left, right, stem):
    """An illustration above the first numbered prompt can belong to that column."""
    if any(a.y < anchor.y and abs(a.x - anchor.x) < .24 for a in anchors):
        return [], set()
    leading = [b for b in layout.graphics if left <= b.x and b.x + b.width <= right
               and b.y + b.height <= anchor.y]
    if not leading:
        return [], set()
    prefix = [row for row in layout.lines if row.box.y < anchor.y
              and row.box.x < right and row.box.x + row.box.width > left]
    if any(key_marker(row.text) for row in prefix):
        return [], set()  # A previous solution can continue at the top of a page.
    if not any(word in stem.casefold() for word in ("above", "上图", "上方", "如图", "图示")):
        leading = [b for b in leading if anchor.y - b.y - b.height < .12]
    return leading, _diagram_labels(leading, prefix, left, right, 0., anchor.y)


def _regions(page, layout, png, export_prompts, webp):
    from PIL import Image

    lookup = {line.id: line for line in layout.lines}
    candidates = page["candidates"]
    blocks = [[lookup[k] for k in c["visual"]["lineIds"]] for c in candidates]
    anchors = [block[0].box for block in blocks]
    assets, used = [], set()
    unresolved = 0
    image = None
    for candidate, block, anchor in zip(candidates, blocks, anchors, strict=True):
        visual = candidate["visual"]
        if any("_scan_repair" in line.id for line in block):
            _review(page, candidate, "已从原页局部重读跳号选项，请核对内容。")
        left, right, bottom = _bounds(anchor, anchors)
        keys = [(line, marker) for line in block if (marker := key_marker(line.text))]
        end = min(bottom, keys[0][0].box.y) if keys else bottom
        solution = next((line.box.y + line.box.height for line, m in keys if m["explanation"]), bottom)
        prompt = block[:block.index(keys[0][0])] if keys else block
        visual["lineIds"] = [line.id for line in prompt]
        if not prompt:
            # Text and solution share one line. A rectangular crop cannot hide the key.
            candidate["hidePreview"] = True
            _review(page, candidate, "标答和题干同行，请按文字核对。")
        drawings = [b for b in layout.graphics if left <= b.x and b.x + b.width <= right
                    and b.y >= anchor.y and b.y + b.height <= bottom]
        above = [b for b in drawings if b.y + b.height <= end]
        below = [b for b in drawings if b.y >= solution]
        labels = _diagram_labels(above, prompt[1:], left, right, anchor.y, end)
        if prompt and layout.engine == "pdf_text":
            leading, caption = _leading_diagram(layout, anchor, anchors, left, right, candidate["stem"])
            drawings.extend(leading)
            above.extend(leading)
            labels.update(caption)
        above.extend(labels)
        below.extend(_diagram_labels(below, block, left, right, solution, bottom))
        # A searchable text overlay removes the need for OCR, not the diagram
        # pixels. Keep the same per-column limits as on a flattened scan.
        raster_prompt = layout.raster_backed and layout.engine == "pdf_text" and bool(prompt) and not above
        if raster_prompt and keys and end == keys[0][0].box.y and not keys[0][1].start():
            if image is None:
                image = Image.open(io.BytesIO(png))
            gap = _raster_separator(image, layout.rotation, left, right,
                                    max(line.box.y + line.box.height for line in prompt), keys[0][0].box)
            if gap is None:
                candidate["hidePreview"] = True
                _review(page, candidate, "题图与答案之间无清晰分隔，请对照原页重新框选。")
            else:
                end = gap
        candidate["hasPromptFigure"] = bool(above) or raster_prompt
        regions = [line.box for line in prompt] + above
        box = union_boxes(regions) if regions else OcrBox(anchor.x, max(0., anchor.y - .01), .02, .005)
        if layout.engine != "pdf_text" or raster_prompt:
            box = OcrBox(left, box.y, right-left, max(.002, end-box.y))
        x, top = max(left, box.x), box.y
        if (end < 1 and any(line.box.y + line.box.height >= end for line in prompt)
                or keys and keys[0][1].start() or box.x + box.width > right or top >= end):
            _review(page, candidate, "题框与答案或相邻题目接近，请确认题目范围。")
        crop = OcrBox(x, top, max(.002, min(right, box.x + box.width)-x),
                      max(.002, min(end, box.y + box.height)-top))
        visual["box"] = box_to_dict(rotate(crop, layout.rotation))
        if above and layout.engine == "pdf_text" and candidate["stem"] and prompt:
            # Keep the entire source box editable. When the illustration stands
            # alone, the answer screen only needs that illustration beside the text.
            diagram = union_boxes(above, padding=0)
            if _inside(crop, diagram) and not any(
                    _overlaps(diagram, line.box) and line.box not in labels
                    and not (_is_table(line) and _inside(line.box, diagram)) for line in prompt):
                visual["figureBox"] = box_to_dict(rotate(diagram, layout.rotation))
        if drawings or layout.rotation or raster_prompt:
            _review(page, candidate, "请对照原页核对题图和答案的框选范围。")
        # A flattened scan has no embedded diagram objects. Export the visible
        # question region only if a separate printed key gives us a safe stop.
        if export_prompts and (layout.engine != "pdf_text" or raster_prompt) and not above:
            if (prompt and keys and not keys[0][1].start() and not candidate.get("hidePreview")
                    and all(line.box.y < end for line in prompt)):
                above = [crop]
            elif raster_prompt:
                unresolved += 1
        for field_name, boxes in (("figureAssetIds", above), ("explanationFigureAssetIds", below)):
            if not boxes:
                continue
            used.update(box for box in boxes if box in drawings)
            if not export_prompts and field_name == "figureAssetIds":
                continue
            if image is None:
                image = Image.open(io.BytesIO(png))
            # Combine the strokes of a vector chart; never include the key line between roles.
            region = union_boxes(boxes, padding=0)
            if asset := _asset(image, rotate(region, layout.rotation), webp):
                assets.append(asset)
                candidate[field_name] = [asset["id"]]
    if unresolved or len(used) < len(layout.graphics):
        page["unresolvedGraphics"] = unresolved + len(set(layout.graphics) - used)
        for candidate in candidates:
            _review(page, candidate, "部分图形无法确定归属，请对照原页。")
    for line in page["lines"]:
        line["box"] = box_to_dict(rotate(OcrBox(**line["box"]), layout.rotation))
    return assets


def visual_page(rendered, asset_id, layout, png, *, export_prompts=False, image_file=False, webp=False):
    page = page_payload(rendered, asset_id, layout.lines, engine=layout.engine)
    figures = _regions(page, layout, png, export_prompts, webp)
    for item in layout.warnings:
        if item["kind"] not in {"missing_text", "partial_scan", "missing_figure"}:
            for candidate in page["candidates"]:
                _review(page, candidate, item["message"])
    if layout.needs_scan and layout.engine in {"manual", "pdf_text"}:
        for candidate in page["candidates"]:
            _review(page, candidate, NO_SCAN)
    if not page["candidateCount"]:
        if image_file and not layout.lines:
            page.update(pageReviewState="confirmed", candidateCount=1)
        else:
            number = page["pageNumber"]
            page.update(pageReviewState="needs_review", candidateCount=1, candidates=[{
                "id": f"p{number}_image", "pageNumber": number, "type": "short", "engine": "manual",
                "stem": "", "options": [], "answer": "", "raw": "", "confidence": 1, "hasPromptFigure": False,
                "ignored": False, "warnings": ["请对照原页确认题目范围。"], "reviewState": "needs_review",
                "visual": {"source": "ocr", "assetId": asset_id, "pageNumber": number, "engine": "manual",
                           "pageWidth": rendered["width"], "pageHeight": rendered["height"],
                           "lineIds": [], "confidence": 1, "box": {"x": 0, "y": 0, "width": 1, "height": 1}},
            }])
    return page, figures
