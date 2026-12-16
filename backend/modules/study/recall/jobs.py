from __future__ import annotations

import asyncio
import mmap
import shutil
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any

from fastapi import HTTPException, UploadFile

from .config import IMAGE_EXTENSIONS, OCR_WORKERS, PDF_EXTENSIONS, PPT_EXTENSIONS
from .ocr_core import TEMP_ROOT, ensure_not_c_drive
from .ocr_engine import OcrEngineManager
from .payloads import page_payload, text_from_pages
from .page_regions import Layout, inspect_page, merge_detections, visual_page
from .rendering import asset_payload, image_payload, render_pdf_page


@contextmanager
def _open_pdf(source_path: Path):
    try:
        import fitz  # type: ignore
    except ImportError as error:
        raise HTTPException(status_code=503, detail="PyMuPDF is required for PDF OCR. Install server requirements.") from error

    # A malformed document can leave a PyMuPDF-owned file handle in its exception
    # traceback, blocking deletion on Windows. Own the mapping even if open() fails.
    if not source_path.stat().st_size:
        raise HTTPException(status_code=422, detail="PDF 文件为空。")
    try:
        with source_path.open("rb") as source, mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as data:
            with memoryview(data) as view:
                try:
                    document = fitz.open(stream=view, filetype="pdf")
                except TypeError:  # Older PyMuPDF versions only support bytes.
                    document = fitz.open(stream=view.tobytes(), filetype="pdf")
                with document:
                    yield document
    except fitz.FileDataError as error:
        raise HTTPException(status_code=422, detail="PDF 文件损坏或无法读取。") from error


def _cleanup(directory: Path) -> None:
    try:
        shutil.rmtree(directory)
    except OSError as error:
        raise HTTPException(status_code=503, detail="OCR 临时文件清理失败，请检查文件是否被占用。") from error


class OcrJobService:
    def __init__(self, engine_manager: OcrEngineManager) -> None:
        self.engine_manager = engine_manager
        self.jobs: dict[str, dict[str, Any]] = {}
        self.lock = threading.Lock()
        self.executor = ThreadPoolExecutor(max_workers=OCR_WORKERS)

    async def import_file(self, file: UploadFile) -> dict[str, Any]:
        extension = Path(file.filename or "").suffix.lower()
        if extension in PPT_EXTENSIONS:
            raise HTTPException(status_code=415, detail="PPT/PPTX 第一版暂缓支持，请先导出为 PDF 后再导入。")
        if extension not in PDF_EXTENSIONS and extension not in IMAGE_EXTENSIONS:
            raise HTTPException(status_code=415, detail="OCR v1 支持 PDF 和图片文件。")

        request_dir = ensure_not_c_drive(TEMP_ROOT / uuid.uuid4().hex)
        request_dir.mkdir(parents=True, exist_ok=False)
        worker_owns_dir = False
        try:
            source_path = request_dir / f"source{extension}"
            with source_path.open("xb") as handle:
                shutil.copyfileobj(file.file, handle)

            if extension in PDF_EXTENSIONS:
                result = self.create_progressive_pdf_job(source_path, request_dir, file.filename or "OCR Import")
                worker_owns_dir = True
                return result
            return await asyncio.get_running_loop().run_in_executor(
                self.executor, self.process_image_file, source_path, file.filename or "OCR Import",
            )
        finally:
            if not worker_owns_dir:
                _cleanup(request_dir)

    def get_payload(self, job_id: str, after_page: int = 0) -> dict[str, Any]:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                raise HTTPException(status_code=404, detail="OCR job not found.")
            return self.job_payload(job, after_page=after_page)

    def create_progressive_pdf_job(self, source_path: Path, job_dir: Path, filename: str) -> dict[str, Any]:
        job_id = uuid.uuid4().hex
        with _open_pdf(source_path) as document:
            total_pages = document.page_count
            if total_pages <= 0:
                raise HTTPException(status_code=422, detail="PDF has no pages.")
            first_rendered = render_pdf_page(document, 1, job_dir)

        job: dict[str, Any] = {
            "id": job_id,
            "title": without_extension(filename),
            "sourceFile": filename,
            "sourceKind": "pdf",
            "status": "processing",
            "processedPages": 0,
            "totalPages": total_pages,
            "error": "",
            "pages": {},
            "assets": {},
            "sourcePath": str(source_path),
            "jobDir": str(job_dir),
        }
        first_id = f"asset_{job_id}_p1"
        job["assets"][first_id] = asset_payload(first_rendered, first_id)
        job["pages"][1] = page_payload(first_rendered, first_id, [], engine="pending")
        job["figures"] = {}

        payload = self.job_payload(job)
        with self.lock:
            self.jobs[job_id] = job
        try:
            self.executor.submit(self.process_pdf_job, job_id)
        except Exception:
            with self.lock:
                self.jobs.pop(job_id, None)
            raise
        return payload

    def process_pdf_job(self, job_id: str) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return
            source_path = Path(job["sourcePath"])
            job_dir = Path(job["jobDir"])
            total_pages = int(job["totalPages"])

        try:
            # Publish a terminal job state only after the file is closed and the tree removed.
            with ExitStack() as stack:
                stack.callback(_cleanup, job_dir)
                document = stack.enter_context(_open_pdf(source_path))
                for page_number in range(1, total_pages + 1):
                    rendered = render_pdf_page(document, page_number, job_dir)
                    layout = inspect_page(document[page_number - 1], page_number)
                    page, asset, figures = self.read_page(rendered, f"asset_{job_id}_p{page_number}", layout)

                    with self.lock:
                        current = self.jobs.get(job_id)
                        if not current:
                            return
                        current["assets"][asset["id"]] = asset
                        current["pages"][page_number] = page
                        current["figures"][page_number] = figures
                        current["processedPages"] = page_number

            with self.lock:
                if job_id in self.jobs:
                    self.jobs[job_id]["status"] = "complete"
        except Exception as error:
            with self.lock:
                if job_id in self.jobs:
                    self.jobs[job_id]["status"] = "failed"
                    self.jobs[job_id]["error"] = str(getattr(error, "detail", error))

    def process_image_file(self, source_path: Path, filename: str) -> dict[str, Any]:
        rendered = image_payload(source_path, 1)
        page, asset, figures = self.read_page(rendered, f"asset_{uuid.uuid4().hex}", Layout(), image_file=True)

        return {
            "title": without_extension(filename),
            "sourceFile": filename,
            "text": text_from_pages([page]),
            "figureAssets": figures,
            "ocr": {
                "mode": "auto",
                "sourceKind": "image",
                "status": "complete",
                "processedPages": 1,
                "totalPages": 1,
                "pages": [page],
                "assets": [asset],
            },
        }

    def read_page(self, rendered, asset_id, layout, *, image_file=False):
        png = rendered["path"].read_bytes()
        if layout.needs_scan:
            number = rendered["pageNumber"]
            try:
                engine = self.engine_manager.get()
                lines = engine.recognize(rendered["path"], rendered["width"], rendered["height"], number)
                merge_detections(layout, lines, engine.backend, number, png)
            except HTTPException:
                # Preserve the editable original and any good native text on failure.
                pass
        page, figures = visual_page(rendered, asset_id, layout, png, image_file=image_file)
        return page, asset_payload(rendered, asset_id), figures

    def job_payload(self, job: dict[str, Any], after_page: int = 0) -> dict[str, Any]:
        all_pages = [job["pages"][key] for key in sorted(job["pages"])]
        pages = [page for page in all_pages if int(page["pageNumber"]) > after_page]
        asset_ids = {str(page["assetId"]) for page in pages}
        assets = [job["assets"][key] for key in sorted(job["assets"]) if key in asset_ids]

        return {
            "title": job["title"],
            "sourceFile": job["sourceFile"],
            "text": text_from_pages(all_pages),
            "figureAssets": [a for page in pages for a in job["figures"].get(page["pageNumber"], [])],
            "ocr": {
                "mode": "auto",
                "sourceKind": job["sourceKind"],
                "jobId": job["id"],
                "status": job["status"],
                "processedPages": job["processedPages"],
                "totalPages": job["totalPages"],
                "error": job["error"],
                "pages": pages,
                "assets": assets,
            },
        }


def without_extension(name: str) -> str:
    return Path(name).stem or name
