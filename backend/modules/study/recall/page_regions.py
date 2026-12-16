"""Assign visible PDF graphics and crop prompts in unrotated reading coordinates."""
from __future__ import annotations

import base64
import io
import uuid
from dataclasses import dataclass, field, replace

from .ocr_core import OcrBox, OcrLine, box_to_dict, normalize_box, union_boxes
from .ocr_repair import recover_option_gaps
from .payloads import page_payload
from .pdf_text import PdfExtraction, extract_pdf_text_lines, order_ocr_lines
from .question_candidates import key_marker

SCAN_REVIEW = "扫描识别可能漏字或缺图，请对照原页核对。"
NO_SCAN = "未能识别扫描内容，已保留原页供核对。"


@dataclass
class Layout:
    lines: list[OcrLine] = field(default_factory=list)
    graphics: list[OcrBox] = field(default_factory=list)
    rotation: int = 0
    warnings: list[dict] = field(default_factory=list)
    engine: str = "manual"

    @property
    def needs_scan(self):
        return not self.lines or any(w["kind"] in {"partial_scan", "invalid_glyphs"} for w in self.warnings)


def _graphics(page, lines):
    """Ignore rules, repeated paints, table cells and full-page scan backgrounds."""
    width, height = page.rect.width, page.rect.height
    seen = set()
    tables = [line.box for line in lines if "|" in line.text and "---" in line.text]
    for kind, (x, y, right, bottom) in page.get_bboxlog():
        if kind not in {"fill-image", "stroke-path", "fill-path"}:
            continue
        if right - x < 12 or bottom - y < 12:
            continue
        box = normalize_box([(x, y), (right, bottom)], width, height)
        if min(box.width, box.height) < .025 or box.width * box.height > .48:
            continue
        if box.y < .065 and box.height < .075 or box in seen:
            continue
        if kind != "fill-image" and any(_inside(t, box, .015) for t in tables):
            continue
        seen.add(box)
        yield box
        if len(seen) >= 128:
            break


def inspect_page(page, number: int, report: PdfExtraction | None = None) -> Layout:
    report = report or PdfExtraction()
    start = len(report.warnings)
    rotation = page.rotation
    try:
        if rotation:
            page.set_rotation(0)
        lines = extract_pdf_text_lines(page, number, report)
        try:
            graphics = list(_graphics(page, lines))
        except (ValueError, RuntimeError):
            report.warn("ambiguous_layout", "未能读取图形位置，请核对原页。")
            graphics = []
    finally:
        if rotation:
            page.set_rotation(rotation)
    return Layout(lines, graphics, rotation, report.warnings[start:], "pdf_text" if lines else "manual")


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
    """Keep the original searchable layer wherever it overlaps scan detections."""
    from .ocr_engine import recognize_scan

    try:
        found, engine = recognize_scan(png, number)
    except (RuntimeError, ImportError, ValueError, OSError):
        return
    merge_detections(layout, found, engine, number, png, report)


def merge_detections(layout, found, engine, number, png, report=None):
    if not found or len(found) > 1000 or sum(len(line.text) for line in found) > 100_000:
        return
    native = layout.lines
    extra = []
    for index, line in enumerate(found):
        box = rotate(line.box, -layout.rotation)
        # A low-confidence line may be the next question or the key. Removing it
        # merges questions and can expose solutions. Review instead of dropping.
        if not line.text.strip() or any(_overlaps(box, t.box) for t in native):
            continue
        extra.append(replace(line, id=f"p{number}_scan{index}", box=box))
    if extra:
        layout.lines = order_ocr_lines([*native, *extra], report)
        if not layout.rotation:
            layout.lines = recover_option_gaps(layout.lines, png, number)
        layout.engine = engine


def _asset(image, box):
    width, height = image.size
    crop = image.crop((int(box.x * width), int(box.y * height),
                       min(width, round((box.x + box.width) * width)),
                       min(height, round((box.y + box.height) * height))))
    if min(crop.size) < 2:
        return None
    output = io.BytesIO()
    crop.save(output, "PNG")
    return {"id": "pdf_" + uuid.uuid4().hex, "mimeType": "image/png",
            "dataUrl": "data:image/png;base64," + base64.b64encode(output.getvalue()).decode("ascii"),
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


def _regions(page, layout, png, export_prompts):
    from PIL import Image

    lookup = {line.id: line for line in layout.lines}
    candidates = page["candidates"]
    blocks = [[lookup[k] for k in c["visual"]["lineIds"]] for c in candidates]
    anchors = [block[0].box for block in blocks]
    assets, used = [], set()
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
        candidate["hasPromptFigure"] = bool(above)
        regions = [line.box for line in prompt] + above
        box = union_boxes(regions) if regions else OcrBox(anchor.x, max(0., anchor.y - .01), .02, .005)
        if layout.engine != "pdf_text":
            # On a scan, a drawing may not have a separate image object.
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
            if _inside(crop, diagram) and not any(_overlaps(diagram, line.box) for line in prompt):
                visual["figureBox"] = box_to_dict(rotate(diagram, layout.rotation))
        if drawings or layout.rotation:
            _review(page, candidate, "请对照原页核对题图和答案的框选范围。")
        # A flattened scan has no embedded diagram objects. Export the visible
        # question region only if a separate printed key gives us a safe stop.
        if (export_prompts and layout.engine != "pdf_text" and not above and prompt and keys
                and not keys[0][1].start() and all(line.box.y < end for line in prompt)):
            above = [crop]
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
            if asset := _asset(image, rotate(region, layout.rotation)):
                assets.append(asset)
                candidate[field_name] = [asset["id"]]
    if len(used) < len(layout.graphics):
        page["unresolvedGraphics"] = len(set(layout.graphics) - used)
        for candidate in candidates:
            _review(page, candidate, "部分图形无法确定归属，请对照原页。")
    for line in page["lines"]:
        line["box"] = box_to_dict(rotate(OcrBox(**line["box"]), layout.rotation))
    return assets


def visual_page(rendered, asset_id, layout, png, *, export_prompts=False, image_file=False):
    page = page_payload(rendered, asset_id, layout.lines, engine=layout.engine)
    figures = _regions(page, layout, png, export_prompts)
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
