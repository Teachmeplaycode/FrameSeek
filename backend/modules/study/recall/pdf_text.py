"""Local PDF text-layer extraction. Keep uncertain content verbatim for review."""
from __future__ import annotations

import re
from bisect import bisect_right
from collections.abc import Iterable
from dataclasses import dataclass, field
from itertools import groupby
from typing import Any

from .docx_import import _table_rows_to_markdown
from .ocr_core import OcrLine, normalize_box
from .pdf_layout import Box, Line as _Line, reading_order
from .pdf_math import Rule, fraction_bar, restore_fraction, restore_indices

MIN_TEXT_LAYER_CHARS = 80
INVALID_GLYPH = re.compile(r"[\ufffd\ue000-\uf8ff]")
_MATH = re.compile(r"[∫∬∮∑∏√∛∂∇∞⎛⎝⎡⎣]|[\u2070-\u209f²³¹]")


@dataclass
class PdfExtraction:
    text: str = ""
    pages: int = 0
    page_starts: list[int] = field(default_factory=list)
    column_pages: list[int] = field(default_factory=list)
    tables: int = 0
    vector_blanks: int = 0
    warnings: list[dict] = field(default_factory=list)

    def warn(self, kind: str, message: str) -> None:
        self.warnings.append({"page": self.pages, "kind": kind, "message": message})


def _rules(page: Any, report: PdfExtraction) -> tuple[list[Rule], bool]:
    """Look for real horizontal strokes. Rectangular grids are handled separately."""
    try:
        drawings = page.get_drawings() or []
    except Exception:
        return [], False
    rules: set[Rule] = set()
    uprights = 0
    # A vector illustration can contain thousands of paths. Don't run the table
    # finder or match each stroke to each text line on such pages.
    if sum(len(d.get("items", ())) for d in drawings) > 2000:
        report.warn("ambiguous_layout", "矢量图形过多，已保留文字层，请核对表格、公式和空位。")
        return [], False
    for path in drawings:
        for item in path.get("items", ()):
            if item[0] == "l":
                (x0, y0), (x1, y1) = item[1:3]
            elif item[0] == "re":
                x0, y0, x1, y1 = item[1]
            else:
                continue
            if abs(y1 - y0) >= 10 and (item[0] == "re" or abs(x1 - x0) <= 2):
                uprights += 2 if item[0] == "re" else 1
            if abs(x1 - x0) >= 5 and abs(y1 - y0) <= (3.5 if item[0] == "re" else 1):
                rules.add((min(x0, x1), max(x0, x1), (y0 + y1) / 2))
    # PDF writers can split one continuous underline into adjacent strokes.
    merged: list[Rule] = []
    for x0, x1, y in sorted(rules, key=lambda r: (r[2], r[0])):
        if merged and y == merged[-1][2] and x0 <= merged[-1][1] + .5:
            merged[-1] = (merged[-1][0], max(x1, merged[-1][1]), y)
        else:
            merged.append((x0, x1, y))
    return sorted(merged), uprights >= 3


def _has_underline_in_gap(
    underlines: list[tuple[float, float, float]],
    gap_start: float,
    gap_end: float,
    line_y0: float,
    line_y1: float,
    font_size: float,
) -> bool:
    if not underlines or gap_end <= gap_start:
        return False
    y_min = line_y0 + font_size * 0.35
    y_max = line_y1 + max(4.0, font_size * 0.45)
    for ux0, ux1, uy in underlines:
        if not (y_min <= uy <= y_max):
            continue
        if ux0 < gap_start - 2 or ux1 > gap_end + 2:
            continue  # A rule running underneath actual glyphs isn't a blank.
        overlap = min(gap_end, ux1) - max(gap_start, ux0)
        if overlap >= max(10.0, (gap_end - gap_start) * 0.45):
            return True
    return False


def join_pdf_line_spans(spans: list[dict[str, Any]], underlines: list[tuple[float, float, float]] | None = None) -> str:
    """Join PDF text spans while preserving wide horizontal gaps and vector-drawn fill-in-the-blank underlines."""
    parts: list[str] = []
    prev_bbox: tuple[float, float, float, float] | None = None
    prev_size = 11.0
    for span in spans:
        raw_text = str(span.get("text", ""))
        if not raw_text:
            continue
        bbox = span.get("bbox")
        size = float(span.get("size") or prev_size or 11.0)
        if prev_bbox is not None and bbox and len(bbox) >= 4:
            gap = float(bbox[0]) - prev_bbox[2]
            if gap > max(size * 1.25, 12.0):
                line_y0 = min(prev_bbox[1], float(bbox[1]))
                line_y1 = max(prev_bbox[3], float(bbox[3]))
                if _has_underline_in_gap(underlines or [], prev_bbox[2], float(bbox[0]), line_y0, line_y1, size):
                    parts.append(" ______ ")
                else:
                    parts.append("    ")
        parts.append(raw_text)
        if bbox and len(bbox) >= 4:
            prev_bbox = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
        prev_size = size
    return "".join(parts).strip()


def _restore_span_text(span: dict, rules: list[Rule], report: PdfExtraction) -> None:
    """A vector blank may also overlap literal spaces *inside* a single span."""
    parts = []
    for spaces, run in groupby(span["chars"], key=lambda item: item["c"].isspace()):
        chars = list(run)
        first, last = chars[0]["bbox"], chars[-1]["bbox"]
        if spaces and _has_underline_in_gap(rules, first[0], last[2], first[1], last[3], span["size"]):
            parts.append(" ______ ")
            report.vector_blanks += 1
        else:
            parts.extend(item["c"] for item in chars)
    span["text"] = "".join(parts)


@dataclass
class _Table:
    box: Box
    rows: list[list[str | None]]
    cells: list[list[Box | None]]


def _table_regions(page: Any, report: PdfExtraction) -> list[_Table]:
    """Use physical borders only, never infer a table from aligned prose."""
    try:
        # PyMuPDF 1.28 otherwise prints an installation suggestion to CLI stdout.
        import pymupdf
        if hasattr(pymupdf, "no_recommend_layout"):
            pymupdf.no_recommend_layout()
        tables = page.find_tables(strategy="lines_strict").tables
        return [_Table(tuple(t.bbox), t.extract(), [row.cells for row in t.rows])
                for t in tables if t.row_count >= 2 and t.col_count >= 2]
    except (ImportError, AttributeError, RuntimeError, ValueError, IndexError, TypeError):
        report.warn("ambiguous_layout", "表格边界识别失败，已保留文字层，请核对行列。")
        return []


def _verified_rows(table: _Table, lines: list[_Line]) -> list[list[str]] | None:
    """Verify text per physical cell, allowing line wrapping but not merged cells."""
    if not table.cells or any(not row or any(not box for box in row) for row in table.cells):
        return None
    xs = [cell[0] for cell in table.cells[0]]
    ys = [row[0][1] for row in table.cells]
    if any(len(row) != len(xs) for row in table.cells) or len(table.rows) != len(ys):
        return None
    content = [[[] for _ in xs] for _ in ys]
    for line in lines:
        x0, y0, x1, y1 = line.box
        col = bisect_right(xs, (x0 + x1) / 2) - 1
        row = bisect_right(ys, (y0 + y1) / 2) - 1
        if row < 0 or col < 0:
            return None
        left, top, right, bottom = table.cells[row][col]
        if x0 < left - 1 or x1 > right + 1 or not top <= line.baseline <= bottom:
            return None
        content[row][col].append(line)
    verified = []
    for cells, row in zip(content, table.rows, strict=True):
        if len(row) != len(xs):
            return None
        values = []
        for parts, value in zip(cells, row, strict=True):
            if value is None:
                return None
            text = "".join(part.text for part in sorted(parts, key=lambda line: (line.box[1], line.box[0])))
            if "".join(text.split()) != "".join(value.split()):
                return None
            values.append(value)
        verified.append(values)
    return verified


def _insert_table(lines: list[_Line], table: _Table, report: PdfExtraction) -> None:
    x0, y0, x1, y1 = table.box
    inside = [i for i, line in enumerate(lines)
              if x0 <= (line.box[0] + line.box[2]) / 2 <= x1 and y0 <= (line.box[1] + line.box[3]) / 2 <= y1]
    if not inside:
        return
    rows = _verified_rows(table, [lines[i] for i in inside])
    if not rows:
        report.warn("ambiguous_layout", "表格含合并、跨界或无法核实的单元格，已保留文字层，请核对行列。")
        return
    lines[inside[0]] = _Line("\n".join(_table_rows_to_markdown(rows)), table.box, y1, 0)
    for i in reversed(inside[1:]):
        del lines[i]
    report.tables += 1


def _attach_blanks(lines: list[_Line], rules: list[Rule], width: float, report: PdfExtraction) -> None:
    # MuPDF often puts each side of a long blank into *separate* lines. Only
    # bridge an empty stroke adjacent to real text at the same baseline.
    for x0, x1, y in rules:
        if x1 - x0 > width * .45:
            continue
        nearby = [line for line in lines if line.size and -.15 * line.size <= y - line.baseline <= .45 * line.size]
        if any(line.box[0] < x1 - 2 and line.box[2] > x0 + 2 for line in nearby):
            continue
        left = [line for line in nearby if -2 <= x0 - line.box[2] <= 1.5 * line.size]
        right = [line for line in nearby if -2 <= line.box[0] - x1 <= 1.5 * line.size]
        if len(left) != 1 or len(right) > 1:
            continue
        start = left[0]
        if right and abs(start.baseline - right[0].baseline) > 2:
            continue
        start.text += " ______"
        start.box = (start.box[0], start.box[1], x1, max(y, start.box[3]))
        if right:
            end = right[0]
            start.text += " " + end.text
            start.box = (start.box[0], min(start.box[1], end.box[1]), end.box[2], max(start.box[3], end.box[3]))
            lines.remove(end)
        report.vector_blanks += 1


def _read_page(page: Any, report: PdfExtraction, *, geometric: bool = False) -> list[_Line]:
    rules, grid = _rules(page, report)
    tables = _table_regions(page, report) if grid else []
    rules = [(a, b, y) for a, b, y in rules if not any(
        t.box[1] - 2 <= y <= t.box[3] + 2 and a < t.box[2] and b > t.box[0] for t in tables)]
    try:
        import pymupdf
        # Avoid materializing the binary payload of every scan / illustration.
        flags = pymupdf.TEXTFLAGS_RAWDICT if rules else pymupdf.TEXTFLAGS_DICT
        payload = page.get_text("rawdict" if rules else "dict", flags=flags & ~pymupdf.TEXT_PRESERVE_IMAGES)
    except (ImportError, AttributeError, TypeError):
        payload = page.get_text("dict")
    width, height = float(payload.get("width", 0)), float(payload.get("height", 0))
    raw_lines = [line for block in payload.get("blocks", []) if block.get("type") == 0
                 for line in block.get("lines", [])]
    fractions = {rule for rule in rules if fraction_bar(rule, raw_lines)}
    rules = [rule for rule in rules if rule not in fractions and rule[1] - rule[0] >= 12]
    lines = []
    formula = bool(fractions)
    for line in raw_lines:
        spans = line.get("spans", [])
        for span in spans:
            if "chars" in span:
                _restore_span_text(span, rules, report)
        if line.get("dir", (1, 0)) == (1, 0) and restore_indices(spans):
            formula = True
        text = join_pdf_line_spans(spans, rules)
        if not text:
            continue
        box = tuple(line.get("bbox") or (0, 0, width, height))
        base = max(spans, key=lambda span: span.get("size", 0))
        size = float(base.get("size") or 11)
        baseline = (base.get("origin") or (0, box[3] - size * .25))[1]
        lines.append(_Line(text, box, baseline, size))
        if rules:
            source = "".join(span.get("text", "") for span in spans)
            report.vector_blanks += max(0, text.count("______") - source.count("______"))
        if _MATH.search(text) or any(
            span.get("flags", 0) & 1 or re.search(r"math|cmmi|cmsy|cmex", span.get("font", ""), re.I)
            for span in spans
        ):
            formula = True
    # MuPDF sometimes emits a superscript as its own line without the span flag.
    # Flag only a short, smaller index close to a preceding baseline, never splice it in.
    for base, index in zip(lines, lines[1:]):
        if (index.size <= base.size * .8 and re.fullmatch(r"[+-]?[0-9a-zA-Z]{1,3}", index.text)
                and 0 <= index.box[0] - base.box[2] <= base.size
                and base.size * .25 <= abs(base.baseline - index.baseline) <= base.size * .8):
            formula = True
            # Keep a detached index after its base when sorting by y. Otherwise
            # a raised glyph can become the previous page's answer continuation.
            x, y, right, bottom = base.box
            base.box = (x, min(y, index.box[1]), right, bottom)
    if formula:
        report.warn("formula", "含上下标或复杂公式，文字层可能丢失二维结构，请对照原页核对。")
    for table in tables:
        _insert_table(lines, table, report)
    for rule in sorted(fractions):
        restore_fraction(lines, rule)
    _attach_blanks(lines, rules, width, report)
    return reading_order(lines, width, report, geometric=geometric)


def _page_text(page: Any, report: PdfExtraction) -> tuple[str, list[_Line]]:
    try:
        lines = _read_page(page, report)
    except (AttributeError, ValueError, RuntimeError, TypeError):
        report.warn("ambiguous_layout", "版面分析失败，已保留原始文字顺序，请核对。")
        lines = []
    return ("\n".join(line.text for line in lines) if lines else page.get_text()), lines


def extract_pdf_page_text(page: Any) -> str:
    return _page_text(page, PdfExtraction(pages=1))[0]


def _image_risk(page: Any, lines: list[_Line]) -> str | None:
    """Classify visible raster placements, without decoding image payloads or guessing their content."""
    images = page.get_image_info()
    if not images:
        return None
    # Image and text boxes are unrotated, even on a page displayed in landscape.
    visible = page.rect * page.derotation_matrix
    width, height = visible.width, visible.height
    # A fixed-size occupancy grid counts overlapping tiles once. A scan need not
    # be a single image, and a long text header says nothing about its contents.
    grid = 32
    rows = [0] * grid
    scan = figure = False
    for image in images:
        x0, y0, x1, y1 = image["bbox"]
        x0, x1 = max(0, x0 / width), min(1, x1 / width)
        y0, y1 = max(0, y0 / height), min(1, y1 / height)
        if x1 <= x0 or y1 <= y0:
            continue
        w, h = x1 - x0, y1 - y0
        scan |= w >= .65 and h >= .65
        # Ignore logos and narrow running headers, but flag a standalone diagram.
        figure |= min(w, h) >= .1 and w * h >= .04
        mask = (1 << round(x1 * grid)) - (1 << round(x0 * grid))
        for row in range(round(y0 * grid), round(y1 * grid)):
            rows[row] |= mask
    scan |= sum(row.bit_count() for row in rows) >= grid * grid // 2
    if not scan and not figure:
        return None
    # A background or searchable scan can already have text across the image.
    # Sparse labels can span three bands. Check the quality of the text over
    # the image itself so a long heading outside it cannot hide a scan.
    bands = set()
    overlay = []
    for line in lines:
        x0, y0, x1, y1 = line.box
        x = int((x0 + x1) * grid / (2 * width))
        y = int((y0 + y1) * grid / (2 * height))
        if 0 <= x < grid and 0 <= y < grid and rows[y] & (1 << x) and len(line.text) >= 4:
            bands.add(y // 4)
            overlay.append(line)
    if len(bands) >= 3 and is_good_text_layer(overlay):
        return None
    return "partial_scan" if scan else "missing_figure"


def _inspect_page(page: Any, text: str, lines: list[_Line], report: PdfExtraction) -> bool:
    """Record page-local risks for both offline extraction and the OCR editor."""
    if not text.strip():
        report.warn("missing_text", "本页没有可读取的文字层，可能是扫描页、插图或空白页。")
        return False
    if INVALID_GLYPH.search(text):
        report.warn("invalid_glyphs", "文字层包含缺字或自定义字符，请对照原页核对。")
    try:
        risk = _image_risk(page, lines)
    except (AttributeError, KeyError, RuntimeError, TypeError, ValueError, ZeroDivisionError):
        report.warn("ambiguous_layout", "无法核对图片位置，已保留文字层，请对照原页。")
        risk = None
    if risk == "partial_scan":
        report.warn(risk, "本页含大面积图片，扫描内容可能缺失，请对照原页。")
        if len(text.strip()) < 10:
            return False
    elif risk == "missing_figure":
        report.warn(risk, "本页有图片未包含在文字层中，请核对题图、选项和解析。")
    return True


def extract_pdf_document(document: Any) -> PdfExtraction:
    report = PdfExtraction()
    texts = []
    next_line = 1
    readable = False
    for page in document:
        report.pages += 1
        report.page_starts.append(next_line)
        text, lines = _page_text(page, report)
        texts.append(text)
        next_line += len((text + "\n\n").splitlines())
        if _inspect_page(page, text, lines, report):
            readable = True
    if not readable:
        raise ValueError("这个 PDF 没有可读取的文字层，扫描件请改用 DeepSeek 解析版面")
    report.text = "\n\n".join(texts)
    return report


def extract_pdf_text_lines(page: Any, page_number: int, report: PdfExtraction | None = None) -> list[OcrLine]:
    target = report or PdfExtraction()
    target.pages = page_number
    try:
        lines = _read_page(page, target, geometric=True)
    except (AttributeError, ValueError, RuntimeError, TypeError):
        target.warn("ambiguous_layout", "版面分析失败，请对照原页核对。")
        return []
    if report is not None:
        _inspect_page(page, "\n".join(line.text for line in lines), lines, report)
    result = []
    for index, line in enumerate(lines, start=1):
        x0, y0, x1, y1 = line.box
        if getattr(page, "rotation", 0):
            # get_text() is unrotated, whereas the OCR editor displays get_pixmap().
            x0, y0, x1, y1 = type(page.rect)(line.box) * page.rotation_matrix
        box = normalize_box([[x0, y0], [x1, y1]], int(page.rect.width), int(page.rect.height))
        result.append(OcrLine(id=f"p{page_number}_l{index}", text=line.text, confidence=1.0, box=box))
    return result


def order_ocr_lines(lines: Iterable[OcrLine], report: PdfExtraction | None = None) -> list[OcrLine]:
    """Sort normalized OCR detections without changing their IDs, scores, or source rectangles."""
    # Project normalized coordinates onto a nominal portrait page for gap
    # tolerances. Keep the original rectangles, including sub-pixel precision.
    rows: dict[_Line, OcrLine] = {}
    for line in lines:
        b = line.box
        box = (600 * b.x, 800 * b.y, 600 * (b.x + b.width), 800 * (b.y + b.height))
        rows[_Line(line.text, box, box[3], 600 * b.height)] = line
    ordered = reading_order(list(rows), 600, report or PdfExtraction(pages=1), geometric=True)
    return [rows[row] for row in ordered]


def is_good_text_layer(lines: Iterable[OcrLine | _Line]) -> bool:
    text = "\n".join(line.text for line in lines)
    if len(text) < MIN_TEXT_LAYER_CHARS:
        return False
    replacement_count = text.count("\ufffd") + text.count("?")
    meaningful_count = sum(1 for char in text if char.isalnum() or "\u4e00" <= char <= "\u9fff")
    if meaningful_count < MIN_TEXT_LAYER_CHARS * 0.45:
        return False
    if replacement_count / max(1, len(text)) > 0.08:
        return False
    return True
