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
from contextlib import asynccontextmanager, suppress
from dataclasses import asdict
from pathlib import Path

from fastapi import HTTPException, UploadFile

from modules.accounts import visitors
from modules.runtime.subproc import no_window_kwargs
from .config import IMAGE_EXTENSIONS, PDF_EXTENSIONS, PDF_RENDER_SCALE
from .import_queue import ImportJSON, ImportQueue, ImportStream
from .ocr_core import OcrBox, OcrLine
from .page_regions import Layout, inspect_page, supplement, visual_page, webp_bytes
from .payloads import text_from_pages

MAX_FILE_BYTES = 20 << 20
MAX_PAGES = 60
MAX_PAGE_PIXELS = 120_000_000  # source, before JPEG draft decoding
MAX_RENDER_PIXELS = 12_000_000
MAX_TOTAL_PIXELS = 250_000_000  # rendered pixels only
MAX_RESPONSE_BYTES = 40 << 20
TIMEOUT_SECONDS = 90
# RapidOCR uses up to three threads, about 9 CPU seconds per scan. Allow
# two competing jobs on three cores, plus model startup and option repairs.
SCAN_SECONDS = 480
SCAN_CPU_SECONDS = 720
EXIT_TOO_LARGE, EXIT_INVALID, EXIT_UNAVAILABLE = 13, 22, 53


class PublicDocumentService:
    def __init__(self) -> None:
        self.queue = ImportQueue()

    async def import_file(self, file: UploadFile, charge: Callable[[], None] | None = None,
                          *, stream=False, http=False):
        owner = visitors.owner()
        if not owner:
            raise HTTPException(403, "请先登录。")
        filename = (file.filename or "").replace("\\", "/").split("/")[-1].strip()
        if len(filename) > 255 or not filename.isprintable():
            raise HTTPException(422, "请缩短文件名并移除特殊字符。")
        extension = Path(filename).suffix.lower()
        if extension not in PDF_EXTENSIONS | IMAGE_EXTENSIONS:
            raise HTTPException(415, "暂不支持 HEIC 等格式，请转为 JPG、PNG 或 PDF 后上传。")
        content = await file.read(MAX_FILE_BYTES + 1)
        if not content:
            raise HTTPException(422, "文件为空。")
        if len(content) > MAX_FILE_BYTES:
            raise HTTPException(413, "单个文件不能超过 20 MiB。")
        if not _has_header(content, extension):
            if content[4:8] == b"ftyp":
                raise HTTPException(415, "暂不支持 HEIC 等格式，请转为 JPG 或 PNG 后上传。")
            raise HTTPException(422, "文件内容与扩展名不符。")
        events = asyncio.Queue() if stream else None

        def progress(stage, done, total):
            if events is not None:
                events.put_nowait(("progress", {"stage": stage, "done": done, "total": total}))

        async def work():
            result = await _convert(content, extension, progress)
            return {"title": Path(filename).stem, "sourceFile": filename, **result}

        task = self.queue.submit(owner, work, charge, events)
        if stream:
            return ImportStream(task, events)
        if http:
            return ImportJSON(task)
        return await task

    def get_payload(self, job_id: str, after_page: int = 0) -> dict:
        raise HTTPException(404, "未找到导入任务。")

    async def shutdown(self) -> None:
        await self.queue.shutdown()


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


def _json(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


async def _convert(content, extension, progress):
    result = await _run_worker(content, extension, progress)
    return await _scan_pages(result, progress)


@asynccontextmanager
async def _scanner():
    async with _process("scan") as proc:
        async def scan(**request):
            data = _json(request)
            proc.stdin.write(len(data).to_bytes(4, "big") + data)
            await proc.stdin.drain()
            return await _receive(proc)

        yield scan


def _replace_page(result, index, updated, extra):
    pages = result["ocr"]["pages"]
    original = {ref for q in pages[index]["candidates"] for ref in q.get("explanationFigureAssetIds", [])}
    figures = [a for a in result.get("figureAssets", []) if a["id"] not in original]
    if figures or extra:
        result["figureAssets"] = figures + extra
    else:
        result.pop("figureAssets", None)
    pages[index] = updated


async def _scan_pages(result, progress):
    ocr = result["ocr"]
    scans = [(i, page.pop("_scan")) for i, page in enumerate(ocr["pages"]) if "_scan" in page]
    if not scans:
        return result

    # The renderer has exited. Only normalized layout and one re-encoded page
    # at a time reach OCR. Keep a usable fallback in the parent at all times.
    pending = {i + 1 for i, _ in scans}
    size = len(_json(result))
    chars = len(result["text"])
    try:
        async with _scanner() as scan:
            for done, (i, layout) in enumerate(scans, 1):
                reply = await scan(layout=layout, asset=ocr["assets"][i], number=i + 1,
                                   image=ocr["sourceKind"] == "image")
                progress("scan", done, len(scans))
                if not reply:
                    continue
                updated, extra = reply
                page = ocr["pages"][i]
                text = text_from_pages([updated])
                added = len(text) - len(text_from_pages([page])) + 2
                cost = len(_json(reply)) - len(_json(page)) + len(_json(text)) + 32
                if len(updated["lines"]) > 1000 or chars + added > 200_000 or size + cost > MAX_RESPONSE_BYTES:
                    continue
                chars += added
                size += cost
                _replace_page(result, i, updated, extra)
                pending.remove(i + 1)
    except HTTPException:
        pass  # Worker deadline, resource limit or unavailable engine.
    if pending:
        numbers = "、".join(map(str, sorted(pending)))
        result.setdefault("importWarnings", []).append(f"第 {numbers} 页未能完成文字识别，已保留原页，请对照核对。")
    result["text"] = text_from_pages(ocr["pages"])
    return result


@asynccontextmanager
async def _process(extension):
    env = {"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}
    scan = extension == "scan"
    if scan and os.environ.get("REVIEW_OCR_ENGINE") in {"rapidocr", "vision", "manual"}:
        env["REVIEW_OCR_ENGINE"] = os.environ["REVIEW_OCR_ENGINE"]
    if sys.platform == "win32":
        env["SystemRoot"] = os.environ["SYSTEMROOT"]
    elif sys.platform == "linux" and scan:
        env.update(MALLOC_ARENA_MAX="2", OPENCV_FOR_THREADS_NUM="1")
    try:
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-s", "-m", "modules.study.recall.public_documents", extension,
            cwd=Path(__file__).resolve().parents[3], env=env, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, **no_window_kwargs(),
        )
    except OSError:
        raise HTTPException(503, "文档服务暂不可用。") from None
    try:
        async with asyncio.timeout(SCAN_SECONDS if scan else TIMEOUT_SECONDS):
            yield proc
    except TimeoutError:
        raise HTTPException(413, "文档处理超时，请拆分后重试。") from None
    except (asyncio.IncompleteReadError, BrokenPipeError, ConnectionResetError):
        code = await proc.wait()
        if code == EXIT_TOO_LARGE:
            raise HTTPException(413, "文档超过像素或渲染容量限制，请缩小或拆分文件。") from None
        if code == EXIT_UNAVAILABLE:
            raise HTTPException(503, "文档解析组件不可用。") from None
        raise HTTPException(422, "文件无法读取，请检查格式、密码或文件是否损坏。") from None
    finally:
        if proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.kill()
        await proc.communicate()


async def _receive(proc):
    length = int.from_bytes(await proc.stdout.readexactly(4), "big")
    if length > MAX_RESPONSE_BYTES:
        raise HTTPException(413, "文档渲染容量过大，请拆分后重试。")
    try:
        return json.loads(await proc.stdout.readexactly(length))
    except ValueError:
        raise HTTPException(422, "文件无法读取，请检查文件后重试。") from None


async def _run_worker(content, extension, progress=None):
    async with _process(extension) as proc:
        proc.stdin.write(content)
        await proc.stdin.drain()
        proc.stdin.close()
        while True:
            item = await _receive(proc)
            if isinstance(item, dict):
                return item
            if progress:
                progress("render", *item)


class _TooLarge(Exception):
    pass


def _cuts(image):
    """Prefer a band of low horizontal contrast, for both light and dark themes."""
    import numpy as np

    width, height = image.size
    count = math.ceil(height / (1.95 * width)) if height > 2.4 * width else 1
    cuts = [0]
    step = height / count
    for n in range(1, min(count, MAX_PAGES + 1)):
        center = round(step * n)
        radius = int(step * .12)
        band = image.crop((0, center - radius, width, center + radius + 1)).convert("L")
        rows = np.asarray(band).std(axis=1)
        # Prefer several quiet rows together. For continuous content, cut
        # through the least busy line near the intended page boundary.
        quiet = np.convolve(np.pad(rows, 2, mode="edge"), [1, 1, 2, 1, 1], mode="valid")
        offset = int(np.argmin(quiet + abs(np.arange(len(rows)) - radius) / max(1, radius))) - radius
        cuts.append(center + offset)
    if count <= MAX_PAGES:
        cuts.append(height)
    return count, cuts


def _image(content: bytes):
    from PIL import Image, ImageOps

    with Image.open(io.BytesIO(content), formats=["PNG", "JPEG", "WEBP", "BMP", "TIFF"]) as original:
        if original.width * original.height > MAX_PAGE_PIXELS or max(original.size) > 100_000:
            raise _TooLarge
        if getattr(original, "is_animated", False):
            raise ValueError("Multiple frames")
        w, h = original.size
        if original.getexif().get(274) in (5, 6, 7, 8):
            w, h = h, w
        tall = h > 2.4 * w
        scale = min(1., 1350 / w if tall else 2200 / max(w, h))
        target = tuple(max(1, round(x * scale)) for x in original.size)
        original.draft("RGB", target)
        original.thumbnail(target, Image.Resampling.LANCZOS)
        image = ImageOps.exif_transpose(original)
        if image.mode not in ("RGB", "L"):
            rgba = image.convert("RGBA")
            image = Image.new("RGB", rgba.size, "white")
            image.paste(rgba, mask=rgba.getchannel("A"))
        image.info.clear()
        count, cuts = _cuts(image) if tall else (1, [0, image.height])
        for top, bottom in zip(cuts, cuts[1:]):
            yield count, image.crop((0, top, image.width, bottom)), Layout()


def _pdf(content: bytes):
    import pymupdf
    from PIL import Image

    with pymupdf.open(stream=content, filetype="pdf") as document:
        if not document.is_pdf or document.needs_pass or not document.page_count:
            raise ValueError("Unreadable PDF")
        for index in range(min(document.page_count, MAX_PAGES)):
            page = document[index]
            try:
                layout = inspect_page(page, index + 1)
            except (ValueError, RuntimeError, TypeError, ArithmeticError):
                # A malformed text layer can still have a usable raster.
                layout = Layout(rotation=page.rotation)
            scale = 2000 / max(page.rect.width, page.rect.height) if layout.needs_scan else PDF_RENDER_SCALE
            matrix = pymupdf.Matrix(scale, scale)
            rect = page.rect * matrix
            if max(rect.width, rect.height) > 8192 or math.ceil(rect.width) * math.ceil(rect.height) > MAX_RENDER_PIXELS:
                raise _TooLarge
            pixmap = page.get_pixmap(matrix=matrix, alpha=False)
            yield document.page_count, Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples), layout


def _render(content: bytes, extension: str, *, queue_scans=False, progress=None) -> bytes:
    is_pdf = extension in PDF_EXTENSIONS
    pages, assets, figures = [], [], []
    chars = pixels = 0
    size = 1 << 20  # The text comes once more, on its own.
    source = _pdf(content) if is_pdf else _image(content)
    for number, (count, image, layout) in enumerate(source, 1):
        pixels += image.width * image.height
        chars += sum(len(line.text) + 2 for line in layout.lines)
        if pixels > MAX_TOTAL_PIXELS or len(layout.lines) > 1000 or chars > 200_000:
            break
        if layout.needs_scan:
            output = io.BytesIO()
            image.save(output, "WEBP", quality=84, method=3)
            data = output.getvalue()
        else:
            data = webp_bytes(image)
        asset_id = f"asset_{uuid.uuid4().hex}"
        rendered = {"pageNumber": number, "width": image.width, "height": image.height}
        page, images = visual_page(rendered, asset_id, layout, data, image_file=not is_pdf, webp=True)
        if queue_scans and layout.needs_scan:
            page["_scan"] = asdict(layout)
        size += (len(data) + 2) // 3 * 4 + len(_json([page, images])) + 256
        if size > MAX_RESPONSE_BYTES:
            break
        pages.append(page)
        figures.extend(images)
        assets.append({"id": asset_id, "width": image.width, "height": image.height, "mimeType": "image/webp",
                       "dataUrl": "data:image/webp;base64," + base64.b64encode(data).decode("ascii")})
        if progress:
            progress(number, min(count, MAX_PAGES))
    if not pages:
        raise _TooLarge

    ocr = {"mode": "auto", "sourceKind": "pdf" if is_pdf else "image", "status": "complete",
           "processedPages": len(pages), "totalPages": len(pages), "pages": pages, "assets": assets}
    payload = {"text": text_from_pages(pages), "ocr": ocr}
    if figures:
        payload["figureAssets"] = figures
    if count > len(pages):
        payload["importWarnings"] = [f"文件共 {count} 页，本次导入了前 {len(pages)} 页，其余请拆分后再导入"]
    output = _json(payload)
    if len(output) > MAX_RESPONSE_BYTES or len(payload["text"]) > 200_000:
        raise _TooLarge
    return output


def _scan_page(layout, asset, number, image):
    from PIL import Image

    raw = Layout(**layout)
    raw.graphics = [OcrBox(**box) for box in layout["graphics"]]
    raw.lines = [OcrLine(**{**line, "box": OcrBox(**line["box"])}) for line in layout["lines"]]
    data = base64.b64decode(asset["dataUrl"].split(",", 1)[1], validate=True)
    with Image.open(io.BytesIO(data), formats=["WEBP"]) as decoded:
        output = io.BytesIO()
        decoded.save(output, "PNG", compress_level=1)
    png = output.getvalue()
    supplement(raw, png, number)
    if raw.engine != layout["engine"]:
        rendered = {"pageNumber": number, "width": asset["width"], "height": asset["height"]}
        return visual_page(rendered, asset["id"], raw, png, image_file=image, webp=True)


def _worker() -> int:
    scan = sys.argv[1] == "scan"
    if sys.platform == "linux":
        import resource

        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        limit = (2560 if scan else 1280) << 20
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        cpu = SCAN_CPU_SECONDS if scan else TIMEOUT_SECONDS
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))

    # Keep incidental native-library output out of the framed protocol.
    pipe = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())

    def send(data):
        if len(data) > MAX_RESPONSE_BYTES:
            raise _TooLarge
        pipe.write(len(data).to_bytes(4, "big"))
        pipe.write(data)
        pipe.flush()

    try:
        from PIL import Image
    except ImportError:
        return EXIT_UNAVAILABLE
    try:
        Image.MAX_IMAGE_PIXELS = MAX_PAGE_PIXELS
        if scan:
            while header := sys.stdin.buffer.read(4):
                length = int.from_bytes(header, "big")
                if length > MAX_RESPONSE_BYTES:
                    raise _TooLarge
                request = json.loads(sys.stdin.buffer.read(length))
                try:
                    response = _json(_scan_page(**request))
                except Exception:
                    response = b"null"
                send(response)
        else:
            result = _render(sys.stdin.buffer.read(MAX_FILE_BYTES + 1), sys.argv[1], queue_scans=True,
                             progress=lambda done, total: send(_json([done, total])))
            send(result)
        return 0
    except (_TooLarge, MemoryError, Image.DecompressionBombError):
        return EXIT_TOO_LARGE
    except ImportError:
        return EXIT_UNAVAILABLE
    except Exception:
        return EXIT_INVALID


if __name__ == "__main__":
    raise SystemExit(_worker())
