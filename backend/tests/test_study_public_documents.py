"""Synthetic files only. The public service never starts a model or stores originals."""
import asyncio
import base64
import io
import json

import pytest
from fastapi import HTTPException, UploadFile

from modules import visitors
from modules.study.recall import public_documents as docs

pdf = pytest.importorskip("pymupdf")
Image = pytest.importorskip("PIL.Image")


@pytest.fixture
def service(monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    token = visitors.current.set("reader")
    try:
        yield docs.PublicDocumentService()
    finally:
        visitors.current.reset(token)


def _file(name="quiz.png", data=b""):
    return UploadFile(io.BytesIO(data), filename=name)


def _image():
    buffer = io.BytesIO()
    image = Image.new("RGB", (45, 80), "green")
    metadata = Image.Exif()
    metadata[270] = "private"
    image.save(buffer, "PNG", exif=metadata)
    return buffer.getvalue()


def _pdf(count=2, width=300, height=400, encrypted=False):
    with pdf.open() as book:
        for n in range(count):
            page = book.new_page(width=width, height=height)
            if n == 0:
                page.insert_text((30, 80), "1. How many days are there in a week?")
            else:
                page.insert_image(page.rect, stream=_image())
        if encrypted:
            return book.tobytes(encryption=pdf.PDF_ENCRYPT_AES_256, owner_pw="owner", user_pw="reader")
        return book.tobytes()


def test_text_and_scanned_pages_have_visuals_and_no_polling_or_server_paths(service):
    charged = []
    result = asyncio.run(service.import_file(_file(r"C:\example\数学.pdf", _pdf()), lambda: charged.append(1)))
    assert charged == [1]
    assert (result["sourceFile"], result["title"]) == ("数学.pdf", "数学")
    assert result["text"] == "1. How many days are there in a week?"
    ocr = result["ocr"]
    assert (ocr["status"], ocr["sourceKind"], ocr["processedPages"], ocr["totalPages"]) == ("complete", "pdf", 2, 2)
    assert "jobId" not in ocr
    assert [page["engine"] for page in ocr["pages"]] == ["pdf_text", "manual"]
    for page, asset in zip(ocr["pages"], ocr["assets"], strict=True):
        assert page["assetId"] == page["candidates"][0]["visual"]["assetId"] == asset["id"]
        assert asset["dataUrl"].startswith("data:image/png;base64,")
    assert ocr["pages"][1]["candidates"][0]["visual"]["box"] == {"x": 0, "y": 0, "width": 1, "height": 1}
    assert "example" not in json.dumps(result)
    for visitor in ("reader", "someone-else"):
        visitors.current.set(visitor)
        with pytest.raises(HTTPException) as missing:
            service.get_payload(ocr["assets"][0]["id"], 0)
        assert missing.value.status_code == 404


def test_image_is_rendered_without_source_metadata(service):
    payload = asyncio.run(service.import_file(_file("image.png", _image())))
    assert payload["text"] == "" and payload["ocr"]["sourceKind"] == "image"
    page, = payload["ocr"]["pages"]
    assert page["candidateCount"] == 1 and page["pageReviewState"] == "confirmed"
    asset, = payload["ocr"]["assets"]
    data = base64.b64decode(asset["dataUrl"].split(",")[1])
    with Image.open(io.BytesIO(data)) as decoded:
        assert decoded.size == (45, 80)
        assert "exif" not in decoded.info
    assert b"private" not in data


@pytest.mark.parametrize("name,content,status", [
    ("notes.docx", lambda: b"docx", 415),
    ("empty.png", bytes, 422),
    ("oversized.png", lambda: b"x" * (docs.MAX_FILE_BYTES + 1), 413),
    ("invalid.pdf", lambda: b"%PDF-corrupted", 422),
    ("wrong.png", _pdf, 422),
    ("protected.pdf", lambda: _pdf(encrypted=True), 422),
    ("too-many.pdf", lambda: _pdf(docs.MAX_PAGES + 1), 413),
    ("huge.pdf", lambda: _pdf(1, 4000, 4000), 413),
])
def test_bad_inputs_are_bounded_and_errors_are_generic(service, name, content, status):
    with pytest.raises(HTTPException) as error:
        asyncio.run(service.import_file(_file(name, content())))
    assert error.value.status_code == status
    assert name not in error.value.detail and "/" not in error.value.detail


def test_rejections_before_processing_do_not_charge_or_hold_capacity(service):
    charged = []

    def reject():
        charged.append(1)
        raise HTTPException(429, "quota")

    visitors.current.set("")
    with pytest.raises(HTTPException) as unauthorized:
        asyncio.run(service.import_file(_file(data=_image()), reject))
    assert unauthorized.value.status_code == 403
    visitors.current.set("reader")
    for upload in (_file("a.docx", b"test"), _file(), _file("a.pdf", b"invalid"),
                   _file(data=b"invalid"), _file(data=b"0" * (docs.MAX_FILE_BYTES + 1))):
        with pytest.raises(HTTPException):
            asyncio.run(service.import_file(upload, reject))
    assert not charged
    for _ in range(2):
        with pytest.raises(HTTPException, match="quota"):
            asyncio.run(service.import_file(_file(data=_image()), reject))
    assert charged == [1, 1]


def test_image_pdf_and_response_budgets_are_enforced(monkeypatch):
    with monkeypatch.context() as patch:
        patch.setattr(docs, "MAX_PAGE_PIXELS", 100)
        with pytest.raises(docs._TooLarge):
            docs._render(_image(), ".png")
    with monkeypatch.context() as patch:
        patch.setattr(docs, "MAX_TOTAL_PIXELS", 400_000)
        docs._render(_pdf(count=1), ".pdf")
        with pytest.raises(docs._TooLarge):
            docs._render(_pdf(count=2), ".pdf")
    with monkeypatch.context() as patch:
        patch.setattr(docs, "MAX_RESPONSE_BYTES", 500)
        with pytest.raises(docs._TooLarge):
            docs._render(_image(), ".png")


def test_timeout_terminates_the_worker_and_releases_the_slot(service, monkeypatch):
    with monkeypatch.context() as patch:
        patch.setattr(docs, "TIMEOUT_SECONDS", 0)
        with pytest.raises(HTTPException, match="超时"):
            asyncio.run(service.import_file(_file(data=_image())))
    assert asyncio.run(service.import_file(_file(data=_image())))["ocr"]["status"] == "complete"


def test_admission_is_per_visitor_and_global_and_shutdown_reaps_workers(service, monkeypatch):
    started = asyncio.Event()
    running = []
    spawn = asyncio.create_subprocess_exec

    async def slow_worker(executable, *args, **kwargs):
        assert "-m" in args and docs.__name__ in args and "APP_SETTING" not in kwargs["env"]
        proc = await spawn(executable, "-B", "-c", "import time; time.sleep(10)", **kwargs)
        running.append(proc)
        started.set()
        return proc

    monkeypatch.setenv("APP_SETTING", "not-for-the-worker")
    monkeypatch.setattr(asyncio, "create_subprocess_exec", slow_worker)

    async def exercise():
        active = []
        charges = []
        for owner in ("reader", "second"):
            visitors.current.set(owner)
            started.clear()
            active.append(asyncio.create_task(service.import_file(_file(data=_image()))))
            await asyncio.wait_for(started.wait(), 3)
            for visitor in (owner, "third") if owner == "second" else (owner,):
                visitors.current.set(visitor)
                with pytest.raises(HTTPException) as busy:
                    await service.import_file(_file(data=_image()), lambda: charges.append(1))
                assert busy.value.status_code == 429
        await asyncio.wait_for(service.shutdown(), 3)
        await asyncio.gather(*active, return_exceptions=True)
        assert len(running) == 2 and all(proc.returncode is not None for proc in running)
        assert not charges

    asyncio.run(exercise())
