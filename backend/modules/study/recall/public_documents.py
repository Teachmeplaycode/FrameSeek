"""Stateless public imports. Only the requesting browser keeps the rendered pages."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import math
import os
import sys
import uuid
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from dataclasses import asdict

from fastapi import HTTPException, UploadFile

from modules.accounts import visitors
from modules.runtime.subproc import no_window_kwargs
from .config import IMAGE_EXTENSIONS, PDF_EXTENSIONS, PDF_RENDER_SCALE
from .ocr_core import OcrBox, OcrLine
from .page_regions import Layout, inspect_page, supplement, visual_page
from .payloads import text_from_pages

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

    result = await _run_worker(content, extension)
    if any("_scan" in page for page in result["ocr"]["pages"]):
        # Only rendered PNG and normalized coordinates enter the model worker.
        # It cannot read the original uploaded PDF, paths or account settings.
        try:
            return await _run_worker(json.dumps(result, ensure_ascii=False).encode(), "scan")
        except HTTPException:
            # OCR is optional. The bounded renderer has already produced reviewable pages.
            for page in result["ocr"]["pages"]:
                page.pop("_scan", None)
    return result


async def _run_worker(content: bytes, extension: str) -> dict:
    # No user path, application configuration or credentials in the worker's inputs.
    env = {"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}
    if sys.platform == "win32":
        env["SystemRoot"] = os.environ["SYSTEMROOT"]
    elif sys.platform == "linux" and extension == "scan":
        # OpenCV's per-core threads and glibc arenas can exhaust the 2 GiB
        # address-space limit even when the OCR model uses little resident RAM.
        env.update(MALLOC_ARENA_MAX="2", OPENCV_FOR_THREADS_NUM="1")
    try:
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-s", "-m", "modules.study.recall.public_documents", extension,
            cwd=Path(__file__).resolve().parents[3],
            env=env,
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
        yield image.width, image.height, output.getvalue(), Layout()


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
            layout = inspect_page(page, number)
            pixmap = page.get_pixmap(matrix=matrix, alpha=False)
            yield pixmap.width, pixmap.height, pixmap.tobytes("png"), layout


def _render(content: bytes, extension: str, *, queue_scans=False) -> bytes:
    is_pdf = extension in PDF_EXTENSIONS
    pages, assets, figures = [], [], []
    size = chars = 0
    source = _pdf(content) if is_pdf else _image(content)
    for number, (width, height, png, layout) in enumerate(source, 1):
        size += len(png)
        chars += sum(len(line.text) for line in layout.lines)
        if size * 4 > MAX_RESPONSE_BYTES * 3 or len(layout.lines) > 1000 or chars > 200_000:
            raise _TooLarge
        asset_id = f"asset_{uuid.uuid4().hex}"
        rendered = {"pageNumber": number, "width": width, "height": height}
        page, images = visual_page(rendered, asset_id, layout, png, image_file=not is_pdf)
        if queue_scans and layout.needs_scan:
            page["_scan"] = asdict(layout)
        pages.append(page)
        figures.extend(images)
        assets.append({"id": asset_id, "width": width, "height": height, "mimeType": "image/png",
                       "dataUrl": "data:image/png;base64," + base64.b64encode(png).decode("ascii")})

    ocr = {"mode": "auto", "sourceKind": "pdf" if is_pdf else "image", "status": "complete",
           "processedPages": len(pages), "totalPages": len(pages), "pages": pages, "assets": assets}
    return _encode(ocr, figures)


def _scan_pages(payload):
    ocr = payload["ocr"]
    figures = payload.get("figureAssets", [])
    for index, (page, asset) in enumerate(zip(ocr["pages"], ocr["assets"], strict=True)):
        raw = page.pop("_scan", None)
        if raw is None:
            continue
        layout = Layout(**raw)
        layout.graphics = [OcrBox(**box) for box in raw["graphics"]]
        layout.lines = [OcrLine(**{**line, "box": OcrBox(**line["box"])}) for line in raw["lines"]]
        png = base64.b64decode(asset["dataUrl"].split(",", 1)[1], validate=True)
        supplement(layout, png, page["pageNumber"])
        if layout.engine == raw["engine"]:
            continue
        original = {ref for q in page["candidates"] for ref in q.get("explanationFigureAssetIds", [])}
        figures = [asset for asset in figures if asset["id"] not in original]
        updated, extra = visual_page(page, page["assetId"], layout, png, image_file=ocr["sourceKind"] == "image")
        ocr["pages"][index] = updated
        figures.extend(extra)
    return _encode(ocr, figures)


def _encode(ocr, figures):
    text = text_from_pages(ocr["pages"])
    if len(text) > 200_000 or any(len(page["lines"]) > 1000 for page in ocr["pages"]):
        raise _TooLarge
    payload = {"text": text, "ocr": ocr}
    if figures:
        payload["figureAssets"] = figures
    output = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
    if len(output) > MAX_RESPONSE_BYTES:
        raise _TooLarge
    return output


def _worker() -> int:
    scan = sys.argv[1] == "scan"
    if sys.platform == "linux":
        import resource

        # Bound native PDF/image decoding separately from the application process.
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        # ONNX maps native libraries and model tensors. Keep its address
        # space allowance separate from the untrusted document decoder.
        limit = (2048 if scan else 512) << 20
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        resource.setrlimit(resource.RLIMIT_CPU, (TIMEOUT_SECONDS, TIMEOUT_SECONDS))
    try:
        if scan:
            result = _scan_pages(json.loads(sys.stdin.buffer.read(MAX_RESPONSE_BYTES + 1)))
        else:
            result = _render(sys.stdin.buffer.read(MAX_FILE_BYTES + 1), sys.argv[1], queue_scans=True)
        sys.stdout.buffer.write(result)
        return 0
    except (_TooLarge, MemoryError):
        return EXIT_TOO_LARGE
    except ImportError:
        return EXIT_UNAVAILABLE
    except Exception:
        return EXIT_INVALID


if __name__ == "__main__":
    raise SystemExit(_worker())
