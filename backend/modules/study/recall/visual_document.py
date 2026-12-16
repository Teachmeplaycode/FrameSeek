"""Local PDF/image reader shared by offline intake and desktop AI imports."""
from __future__ import annotations

import io
import re
import unicodedata
from collections import Counter
from dataclasses import dataclass, field

from .config import PDF_RENDER_SCALE
from .page_regions import Layout, NO_SCAN, SCAN_REVIEW, inspect_page, supplement, visual_page
from .pdf_text import PdfExtraction
from .question_candidates import build_question_candidates, strip_question_anchor

FIGURE_FIELDS = ("figureAssetIds", "explanationFigureAssetIds")
MAX_PAGE_PIXELS = 12_000_000
MAX_ASSET_BYTES = 40 << 20


def _key(stem):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", strip_question_anchor(stem)))


@dataclass
class VisualDocument(PdfExtraction):
    scans: list[dict] = field(default_factory=list)
    assets: list[dict] = field(default_factory=list)
    candidates: list[dict] = field(default_factory=list)
    missing: int = 0

    def bind(self, questions):
        """Only exact one-to-one source stems can receive images. Never use model order."""
        counts = Counter(_key(q["stem"]) for q in questions)
        sources = {}
        for item in self.candidates:
            key = _key(item["stem"])
            sources[key] = item if key not in sources else None
        for q in questions:
            key = _key(q["stem"])
            item = sources.get(key)
            if not key or not item or counts[key] != 1:
                continue
            for name in FIGURE_FIELDS:
                if refs := item.get(name):
                    q[name] = list(refs)

    def review_import(self, questions):
        self.bind(questions)
        risky = {w["page"] for w in self.warnings}
        by_stem = {_key(c["stem"]) for c in self.candidates if c["pageNumber"] in risky}
        known = {_key(c["stem"]) for c in self.candidates}
        for q in questions:
            key = _key(q["stem"])
            if risky and (key in by_stem or key not in known):
                warning = "PDF 扫描、图形或公式需要核对原页。"
                q["answerNeedsReview"] = True
                q["warnings"] = list(dict.fromkeys([warning, *q.get("warnings", [])]))
                q["verification"] = {"status": "needs_review", "issues": [warning]}

    def _add_page(self, layout, png, width, height):
        number = self.pages
        if layout.needs_scan and png:
            supplement(layout, png, number, self)
            scanned = [line for line in layout.lines if line.id.startswith(f"p{number}_scan")]
            self.scans.append({"page": number, "engine": layout.engine if scanned else "manual",
                               "lines": len(scanned),
                               "minConfidence": round(min((l.confidence for l in scanned), default=0), 3)})
            if scanned:
                self.warnings[:] = [w for w in self.warnings if w["page"] != number or
                                    w["kind"] not in {"missing_text", "partial_scan"}]
                self.warn("ocr", SCAN_REVIEW)
                if any("_scan_repair" in line.id for line in scanned):
                    self.warn("ocr_option", "已局部重读跳号选项，请核对内容。")
            elif not layout.warnings:
                self.warn("missing_text", NO_SCAN)
        illustrated = bool(layout.graphics) or (layout.raster_backed and layout.engine == "pdf_text")
        if illustrated or layout.engine not in {"manual", "pdf_text"}:
            rendered = {"pageNumber": number, "width": width, "height": height}
            page, assets = visual_page(rendered, "", layout, png, export_prompts=True)
            self.candidates.extend(page["candidates"])
            self.assets.extend(assets)
            if illustrated:
                if not assets or page.get("unresolvedGraphics"):
                    self.missing += 1
                    if not any(w["kind"] == "missing_figure" for w in layout.warnings):
                        self.warn("missing_figure", "本页有图形未能确定归属，请核对题图和解析。")
                else:
                    self.warnings[:] = [w for w in self.warnings if w["page"] != number or
                                        w["kind"] != "missing_figure"]
                    self.warn("figures", "已按原页裁出图形，请核对题图和解析图的归属。")
        else:
            self.candidates.extend(build_question_candidates(layout.lines, number, "", width, height, layout.engine))
        return "\n".join(line.text for line in layout.lines)


def read_visual_document(content: bytes, extension=".pdf") -> VisualDocument:
    report = VisualDocument()
    if extension == ".pdf":
        _read_pdf(report, content)
    else:
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(content), formats=["PNG", "JPEG", "WEBP", "BMP", "TIFF"]) as source:
            if source.width * source.height > MAX_PAGE_PIXELS or getattr(source, "is_animated", False):
                raise ValueError("请将图片缩小到 1200 万像素以内并按单页导入。")
            image = ImageOps.exif_transpose(source).convert("RGB")
            out = io.BytesIO()
            image.save(out, "PNG")
            report.pages = 1
            report.page_starts = [1]
            report.text = report._add_page(Layout(), out.getvalue(), *image.size)
    if not report.text.strip():
        raise ValueError("没有可读取的文字层，本机也未能识别扫描内容，请检查原页或离线 OCR 组件。")
    return report


def _read_pdf(report, content):
    try:
        import pymupdf
    except ModuleNotFoundError:
        import fitz as pymupdf

    texts, next_line, size, chars = [], 1, 0, 0
    with pymupdf.open(stream=content, filetype="pdf") as doc:
        if doc.needs_pass:
            raise ValueError("此 PDF 需要密码，请使用有权读取且无需密码的副本。")
        for number, page in enumerate(doc, 1):
            layout = inspect_page(page, number, report)
            report.page_starts.append(next_line)
            png = b""
            width, height = int(page.rect.width), int(page.rect.height)
            if layout.graphics or layout.raster_backed or layout.needs_scan:
                scale = min(PDF_RENDER_SCALE, (MAX_PAGE_PIXELS / max(1, page.rect.get_area())) ** .5,
                            8192 / max(1, page.rect.width, page.rect.height))
                pixmap = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
                width, height, png = pixmap.width, pixmap.height, pixmap.tobytes("png")
                del pixmap
            previous = len(report.assets)
            text = report._add_page(layout, png, width, height)
            chars += len(text)
            size += sum(len(asset["dataUrl"]) for asset in report.assets[previous:])
            if size > MAX_ASSET_BYTES or chars > 400_000:
                raise ValueError("文档文字或图片容量超限，请拆分后导入。")
            texts.append(text)
            next_line += text.count("\n") + 2
    report.text = "\n\n".join(texts)
