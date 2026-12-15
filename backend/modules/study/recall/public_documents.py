"""Stateless public imports. Only the requesting browser keeps the rendered pages."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import math
import os
import re
import sys
import uuid
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path

from fastapi import HTTPException, UploadFile

from modules.accounts import visitors
from modules.runtime.subproc import no_window_kwargs
from .config import IMAGE_EXTENSIONS, PDF_EXTENSIONS, PDF_RENDER_SCALE
from .ocr_core import box_to_dict, union_boxes
from .payloads import page_payload, text_from_pages
from .pdf_text import extract_pdf_text_lines

MAX_FILE_BYTES = 8 << 20
MAX_PAGES = 20
MAX_PAGE_PIXELS = 12_000_000
MAX_TOTAL_PIXELS = 32_000_000
MAX_RESPONSE_BYTES = 20 << 20
MAX_CONCURRENT = 2
TIMEOUT_SECONDS = 20
EXIT_TOO_LARGE, EXIT_INVALID, EXIT_UNAVAILABLE = 13, 22, 53


class PublicDocumentService:
    """Admission and cleanup run on the application's event loop, without a work queue."""

    def __init__(self) -> None:
        self._active: dict[str, asyncio.Task] = {}
        self._closed = False

    async def import_file(self, file: UploadFile, charge: Callable[[], None] | None = None) -> dict:
        owner = visitors.owner()
        if not owner:
            raise HTTPException(403, "请先登录。")
        filename = (file.filename or "").replace("\\", "/").split("/")[-1].strip()
        if len(filename) > 255 or not filename.isprintable():
            raise HTTPException(422, "请缩短文件名并移除特殊字符。")
        extension = Path(filename).suffix.lower()
        if extension not in PDF_EXTENSIONS | IMAGE_EXTENSIONS:
            raise HTTPException(415, "请上传 PDF 或图片。")
        if self._closed:
            raise HTTPException(503, "文档服务正在关闭。")
        if owner in self._active or len(self._active) >= MAX_CONCURRENT:
            raise HTTPException(429, "已有文档正在导入，请稍后重试。")

        task = asyncio.create_task(_convert(file, extension, charge))
        self._active[owner] = task
        try:
            result = await task
            return {"title": Path(filename).stem, "sourceFile": filename, **result}
        finally:
            self._active.pop(owner, None)

    def get_payload(self, job_id: str, after_page: int = 0) -> dict:
        # The initial response is complete. Never look up a local or another user's job.
        raise HTTPException(404, "未找到导入任务。")

    async def shutdown(self) -> None:
        self._closed = True
        tasks = list(self._active.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def _has_header(content: bytes, extension: str) -> bool:
    # Reject obvious mismatches before charging. Only the worker decodes the file.
    if extension in PDF_EXTENSIONS:
        return content[:1024].lstrip().startswith(b"%PDF-")
    if extension == ".webp":
        return content.startswith(b"RIFF") and content[8:12] == b"WEBP"
    if extension in {".tif", ".tiff"}:
        return content.startswith((b"II*\0", b"MM\0*", b"II+\0", b"MM\0+"))
    if extension in {".jpeg", ".jpg"}:
        return content.startswith(b"\xff\xd8\xff")
    return content.startswith(b"BM" if extension == ".bmp" else b"\x89PNG\r\n\x1a\n")


async def _convert(file: UploadFile, extension: str, charge: Callable[[], None] | None) -> dict:
    content = await file.read(MAX_FILE_BYTES + 1)
    if not content:
        raise HTTPException(422, "文件为空。")
    if len(content) > MAX_FILE_BYTES:
        raise HTTPException(413, "单个文件不能超过 8 MiB。")
    if not _has_header(content, extension):
        raise HTTPException(422, "文件内容与扩展名不符。")
    if charge:
        charge()

    # No user path, application configuration or credentials in the worker's inputs.
    try:
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-s", "-m", "modules.study.recall.public_documents", extension,
            cwd=Path(__file__).resolve().parents[3],
            env={"SystemRoot": os.environ["SYSTEMROOT"]} if sys.platform == "win32" else {},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            **no_window_kwargs(),
        )
    except OSError:
        raise HTTPException(503, "文档服务暂不可用。") from None
    try:
        output, _ = await asyncio.wait_for(process.communicate(content), TIMEOUT_SECONDS)
    except TimeoutError:
        raise HTTPException(413, "文档处理超时，请拆分后重试。") from None
    finally:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                process.kill()
            await process.communicate()

    if process.returncode == EXIT_TOO_LARGE or len(output) > MAX_RESPONSE_BYTES:
        raise HTTPException(413, "文档超过页数、像素或渲染容量限制，请缩小或拆分文件。")
    if process.returncode == EXIT_UNAVAILABLE:
        raise HTTPException(503, "文档解析组件不可用。")
    if not process.returncode:
        with suppress(ValueError):
            return json.loads(output)
    raise HTTPException(422, "文件无法读取，请检查格式、密码或文件是否损坏。")


class _TooLarge(Exception):
    pass


def _pixels(width: int, height: int) -> int:
    if min(width, height) <= 0 or max(width, height) > 8192 or width * height > MAX_PAGE_PIXELS:
        raise _TooLarge
    return width * height


def _image(content: bytes):
    from PIL import Image, ImageOps

    with Image.open(io.BytesIO(content), formats=["PNG", "JPEG", "WEBP", "BMP", "TIFF"]) as original:
        _pixels(*original.size)
        if getattr(original, "is_animated", False):
            raise ValueError("Multiple frames")
        image = ImageOps.exif_transpose(original).convert("RGBA")
        image.info.clear()
        output = io.BytesIO()
        image.save(output, format="PNG")
        yield image.width, image.height, output.getvalue(), [], 0, False


def _pdf(content: bytes):
    import pymupdf

    with pymupdf.open(stream=content, filetype="pdf") as document:
        if not document.is_pdf or document.needs_pass or not document.page_count:
            raise ValueError("Unreadable PDF")
        if document.page_count > MAX_PAGES:
            raise _TooLarge
        total = 0
        matrix = pymupdf.Matrix(PDF_RENDER_SCALE, PDF_RENDER_SCALE)
        for number, page in enumerate(document, 1):
            rect = page.rect * matrix
            pixels = _pixels(math.ceil(rect.width), math.ceil(rect.height))
            embedded = sum(_pixels(image["width"], image["height"]) for image in page.get_image_info())
            total += max(embedded, pixels)
            if embedded > MAX_PAGE_PIXELS or total > MAX_TOTAL_PIXELS:
                raise _TooLarge
            # Text coordinates are unrotated. Build question groups in that space
            # before mapping the final boxes onto the original displayed page.
            rotation = page.rotation
            if rotation:
                page.set_rotation(0)
            lines = extract_pdf_text_lines(page, number)
            illustrated = bool(embedded) or any(
                kind in {"fill-path", "stroke-path"} and x1 - x0 > 12 and y1 - y0 > 12
                for kind, (x0, y0, x1, y1) in page.get_bboxlog()
            )
            if rotation:
                page.set_rotation(rotation)
            pixmap = page.get_pixmap(matrix=matrix, alpha=False)
            yield pixmap.width, pixmap.height, pixmap.tobytes("png"), lines, rotation, illustrated


_KEY_LINE = re.compile(r"^\s*[【\[]?\s*(?:(?:参考|正确|标准)?答案|解析|解答|答\s*[:：]|answer\b|solution\b|explanation\b)", re.I)


def _public_crops(page, lines, rotation, illustrated):
    """Keep the complete page asset for editing, but don't show an answer line in a quiz."""
    by_id = {line.id: line for line in lines}
    candidates = page["candidates"]
    for index, candidate in enumerate(candidates):
        visual = candidate["visual"]
        block = [by_id[key] for key in visual["lineIds"]] or lines
        if not block:
            continue
        split = next((i for i, line in enumerate(block) if i and _KEY_LINE.match(line.text)), len(block))
        prompt = block[:split]
        visual["lineIds"] = [line.id for line in prompt]
        box = box_to_dict(union_boxes(line.box for line in prompt))
        end = block[split].box.y if split < len(block) else 1
        if index + 1 < len(candidates):
            next_id = candidates[index + 1]["visual"]["lineIds"][0]
            end = min(end, by_id[next_id].box.y)
        uncertain = end <= max(line.box.y + line.box.height for line in prompt)
        if illustrated or candidate["engine"] == "manual":
            # A drawing can sit below the last text line or above the first question.
            top = box["y"] if index else 0
            box = {"x": 0, "y": top, "width": 1, "height": 1 - top}
        # Adjacent glyph boxes can overlap slightly. Still stop at the key's
        # top edge if every prompt line begins above it, and flag for review.
        if end < 1 and all(line.box.y < end for line in prompt):
            box["height"] = min(box["height"], end - box["y"])
        visual["box"] = box
        if (illustrated or uncertain or rotation) and not candidate["ignored"]:
            candidate["reviewState"] = page["pageReviewState"] = "needs_review"
            candidate["warnings"].append("请对照原页核对题图和答案的框选范围。")

    if not rotation:
        return
    for item in [*page["lines"], *(c["visual"] for c in candidates)]:
        box = item["box"]
        for _ in range(rotation // 90):
            box = {"x": max(0, 1 - box["y"] - box["height"]), "y": box["x"],
                   "width": box["height"], "height": box["width"]}
        item["box"] = box


def _render(content: bytes, extension: str) -> bytes:
    is_pdf = extension in PDF_EXTENSIONS
    pages, assets = [], []
    size = chars = 0
    source = _pdf(content) if is_pdf else _image(content)
    for number, (width, height, png, lines, rotation, illustrated) in enumerate(source, 1):
        size += len(png)
        chars += sum(len(line.text) for line in lines)
        if size * 4 > MAX_RESPONSE_BYTES * 3 or len(lines) > 1000 or chars > 200_000:
            raise _TooLarge
        asset_id = f"asset_{uuid.uuid4().hex}"
        rendered = {"pageNumber": number, "width": width, "height": height}
        page = page_payload(rendered, asset_id, lines, engine="pdf_text" if lines else "manual")
        if not is_pdf:
            page.update(pageReviewState="confirmed", candidateCount=1)
        elif not page["candidateCount"]:
            # With no readable question anchors, keep the whole page usable as an image question.
            page.update(pageReviewState="needs_review", candidateCount=1, candidates=[{
                "id": f"p{number}_image", "pageNumber": number, "type": "short", "engine": "manual",
                "stem": "", "options": [], "answer": "", "raw": "", "confidence": 1,
                "ignored": False, "warnings": ["请对照原页确认题目范围。"], "reviewState": "needs_review",
                "visual": {"source": "ocr", "assetId": asset_id, "pageNumber": number, "engine": "manual",
                           "pageWidth": width, "pageHeight": height, "lineIds": [], "confidence": 1,
                           "box": {"x": 0, "y": 0, "width": 1, "height": 1}},
            }])
        if is_pdf:
            _public_crops(page, lines, rotation, illustrated)
        pages.append(page)
        assets.append({"id": asset_id, "width": width, "height": height, "mimeType": "image/png",
                       "dataUrl": "data:image/png;base64," + base64.b64encode(png).decode("ascii")})

    ocr = {"mode": "auto", "sourceKind": "pdf" if is_pdf else "image", "status": "complete",
           "processedPages": len(pages), "totalPages": len(pages), "pages": pages, "assets": assets}
    output = json.dumps({"text": text_from_pages(pages), "ocr": ocr}, ensure_ascii=False, allow_nan=False).encode()
    if len(output) > MAX_RESPONSE_BYTES:
        raise _TooLarge
    return output


def _worker() -> int:
    if sys.platform == "linux":
        import resource

        # Bound native PDF/image decoding separately from the application process.
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        resource.setrlimit(resource.RLIMIT_AS, (512 << 20, 512 << 20))
        resource.setrlimit(resource.RLIMIT_CPU, (TIMEOUT_SECONDS, TIMEOUT_SECONDS))
    try:
        sys.stdout.buffer.write(_render(sys.stdin.buffer.read(MAX_FILE_BYTES + 1), sys.argv[1]))
        return 0
    except (_TooLarge, MemoryError):
        return EXIT_TOO_LARGE
    except ImportError:
        return EXIT_UNAVAILABLE
    except Exception:
        return EXIT_INVALID


if __name__ == "__main__":
    raise SystemExit(_worker())
