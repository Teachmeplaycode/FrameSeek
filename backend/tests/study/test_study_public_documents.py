"""Synthetic files only. Public imports must never store originals."""
import asyncio
import base64
import io
import json

import pytest
from fastapi import HTTPException, UploadFile

from modules.accounts import visitors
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
        assert asset["mimeType"] == "image/webp"
        assert asset["dataUrl"].startswith("data:image/webp;base64,")
    assert max(ocr["assets"][1]["width"], ocr["assets"][1]["height"]) == 2000
    assert ocr["pages"][1]["candidates"][0]["visual"]["box"] == {"x": 0, "y": 0, "width": 1, "height": 1}
    assert "example" not in json.dumps(result)
    for visitor in ("reader", "someone-else"):
        visitors.current.set(visitor)
        with pytest.raises(HTTPException) as missing:
            service.get_payload(ocr["assets"][0]["id"], 0)
        assert missing.value.status_code == 404


def _exercise_page(*, diagram=False, rotation=0, key="", following=False, answer_y=415):
    with pdf.open() as book:
        page = book.new_page(width=600, height=800)
        page.insert_text((40, 75), "1. Which rectangle is larger?")
        page.insert_text((40, 103), "A. Blue")
        page.insert_text((40, 125), "B. Green")
        if diagram == "vector":
            page.draw_rect((90, 165, 410, 365))
        elif diagram:
            page.insert_image((90, 165, 410, 365), stream=_image(), keep_proportion=False)
        if key:
            page.insert_text((40, answer_y), key, fontname="china-s" if not key.isascii() else "helv")
        if following:
            page.insert_text((40, 480), "2. How many rectangles are there?")
        page.set_rotation(rotation)
        return json.loads(docs._render(book.tobytes(), ".pdf"))["ocr"]["pages"][0]


@pytest.mark.parametrize("kind", ["raster", "vector"])
def test_diagram_below_question_is_visible_without_the_key_or_next_question(kind):
    page = _exercise_page(diagram=kind, key="答案：B", following=True)
    first, second = page["candidates"]
    box = first["visual"]["box"]
    assert box["x"] <= 90 / 600 and box["x"] + box["width"] >= 410 / 600
    assert box["y"] <= 165 / 800 and 365 / 800 <= box["y"] + box["height"] < 415 / 800
    assert box["y"] + box["height"] < second["visual"]["box"]["y"]
    assert first["reviewState"] == "needs_review" and first["warnings"]


@pytest.mark.parametrize("key", ["答案：B", "参考答案：B", "解析：绿色矩形较大", "Answer: B"])
def test_visual_stops_before_answer_or_explanation_while_preserving_source_text(key):
    page = _exercise_page(key=key)
    candidate, = page["candidates"]
    visual = candidate["visual"]
    last = page["lines"][-1]
    assert last["id"] not in visual["lineIds"]
    assert visual["box"]["y"] + visual["box"]["height"] <= last["box"]["y"]
    if key == "答案：B":
        assert candidate["answer"] == "B" and last["text"] == key


def test_tight_line_spacing_does_not_turn_padding_into_an_answer_preview():
    page = _exercise_page(key="答案：B", answer_y=138)
    candidate, = page["candidates"]
    box = candidate["visual"]["box"]
    assert box["y"] + box["height"] <= page["lines"][-1]["box"]["y"]
    assert candidate["reviewState"] == "needs_review"


@pytest.mark.parametrize("rotation", [90, 180, 270])
def test_rotated_crop_and_line_coordinates_follow_the_rendered_page(rotation):
    page = _exercise_page(rotation=rotation, key="答案：B")
    first = next(line for line in page["lines"] if line["text"].startswith("1."))
    (x, y) = (45 / 600, 72 / 800)
    for _ in range(rotation // 90):
        x, y = 1 - y, x
    for box in (first["box"], page["candidates"][0]["visual"]["box"]):
        assert box["x"] <= x <= box["x"] + box["width"]
        assert box["y"] <= y <= box["y"] + box["height"]
    assert (page["width"] > page["height"]) == (rotation != 180)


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
    ("photo.heic", lambda: b"heic", 415),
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
        assert "importWarnings" not in json.loads(docs._render(_pdf(count=1), ".pdf"))
        cut = json.loads(docs._render(_pdf(count=2), ".pdf"))
        assert len(cut["ocr"]["assets"]) == 1 and cut["importWarnings"] == ["文件共 2 页，本次导入了前 1 页，其余请拆分后再导入"]
        patch.setattr(docs, "MAX_TOTAL_PIXELS", 100)
        with pytest.raises(docs._TooLarge):
            docs._render(_pdf(count=1), ".pdf")
    with monkeypatch.context() as patch:
        patch.setattr(docs, "MAX_RESPONSE_BYTES", 500)
        with pytest.raises(docs._TooLarge):
            docs._render(_image(), ".png")


def _deck(pages):
    """Slides: a printed question beside a photograph, which lossless compression cannot shrink."""
    grain = Image.effect_noise((900, 800), 60).convert("RGB")
    picture = io.BytesIO()
    grain.save(picture, "JPEG", quality=80)
    with pdf.open() as book:
        for n in range(pages):
            page = book.new_page(width=960, height=540)
            page.insert_text((40, 80), f"{n + 1}. Which side is the key light on?")
            if n:
                page.insert_image(pdf.Rect(500, 80, 930, 460), stream=picture.getvalue())
        return book.tobytes()


def test_photographs_are_compressed_and_print_stays_lossless():
    result = json.loads(docs._render(_deck(3), ".pdf", queue_scans=True))
    encoded = [base64.b64decode(asset["dataUrl"].split(",", 1)[1]) for asset in result["ocr"]["assets"]]
    assert encoded[0][12:16] == b"VP8L"
    for data in encoded[1:]:
        assert data[12:16] != b"VP8L"
        with Image.open(io.BytesIO(data)) as page:
            lossless = io.BytesIO()
            page.convert("RGB").save(lossless, "WEBP", lossless=True, method=3)
            assert page.size == (1536, 864) and len(data) < 300 << 10 < lossless.tell()
    assert "importWarnings" not in result


def test_a_file_too_heavy_to_send_back_keeps_the_pages_that_fit(monkeypatch):
    whole = json.loads(docs._render(_deck(5), ".pdf"))
    page = max(len(asset["dataUrl"]) for asset in whole["ocr"]["assets"])
    # A megabyte is set aside for the text; the first page is print only.
    monkeypatch.setattr(docs, "MAX_RESPONSE_BYTES", (1 << 20) + round(3.5 * page))
    output = docs._render(_deck(5), ".pdf")
    result = json.loads(output)
    kept = len(result["ocr"]["pages"])
    assert 2 <= kept < 5 and len(result["ocr"]["assets"]) == result["ocr"]["totalPages"] == kept
    assert result["importWarnings"] == [f"文件共 5 页，本次导入了前 {kept} 页，其余请拆分后再导入"]
    assert f"{kept}. Which" in result["text"] and f"{kept + 1}. Which" not in result["text"]
    assert len(output) <= docs.MAX_RESPONSE_BYTES


def test_linux_scan_worker_limits_native_allocations_without_inheriting_host_settings(monkeypatch):
    seen = {}

    async def capture(*args, **kwargs):
        seen[args[-1]] = kwargs["env"]
        raise OSError

    monkeypatch.setattr(docs.sys, "platform", "linux")
    monkeypatch.setattr(asyncio, "create_subprocess_exec", capture)
    monkeypatch.setenv("MALLOC_ARENA_MAX", "128")
    monkeypatch.setenv("APP_SETTING", "private")
    for kind in (".pdf", "scan"):
        with pytest.raises(HTTPException) as error:
            asyncio.run(docs._run_worker(b"", kind))
        assert error.value.status_code == 503
        assert "APP_SETTING" not in seen[kind]
    assert "MALLOC_ARENA_MAX" not in seen[".pdf"]
    assert seen["scan"]["MALLOC_ARENA_MAX"] == "2"
    assert seen["scan"]["OPENCV_FOR_THREADS_NUM"] == "1"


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
            queued = await service.import_file(_file(data=_image()), lambda: charges.append(1), http=True)
            active.append(queued.task)
        assert len(service.queue.waiting) == 2
        await asyncio.wait_for(service.shutdown(), 3)
        await asyncio.gather(*active, return_exceptions=True)
        assert len(running) == 2 and all(proc.returncode is not None for proc in running)
        assert not charges
        assert not service.queue.tasks and not service.queue.active and not service.queue.waiting

    asyncio.run(exercise())


def test_100mp_jpeg_uses_draft_and_keeps_orientation_without_exif(monkeypatch):
    from PIL import JpegImagePlugin

    # Grayscale keeps this synthetic 100 MP input to one byte per pixel.
    buffer = io.BytesIO()
    exif = Image.Exif()
    exif[274], exif[270] = 6, "private"
    with Image.new("L", (12500, 8000), 200) as photo:
        photo.save(buffer, "JPEG", exif=exif)
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", docs.MAX_PAGE_PIXELS)
    decoded = []
    load = JpegImagePlugin.JpegImageFile.load

    def capture(self, *args, **kwargs):
        decoded.append(self.width * self.height)
        return load(self, *args, **kwargs)

    monkeypatch.setattr(JpegImagePlugin.JpegImageFile, "load", capture)
    result = json.loads(docs._render(buffer.getvalue(), ".jpg"))
    assert decoded and max(decoded) < 10_000_000
    asset, = result["ocr"]["assets"]
    assert (asset["width"], asset["height"]) == (1408, 2200)
    with Image.open(io.BytesIO(base64.b64decode(asset["dataUrl"].split(",")[1]))) as page:
        assert not page.getexif() and page.format == "WEBP"


@pytest.mark.parametrize("background,ink", [("white", "black"), ("black", "white")])
def test_long_screenshot_cuts_only_in_gaps_and_keeps_width(background, ink):
    image = Image.new("RGB", (300, 3000), background)
    for y in range(0, 3000, 50):
        image.paste(ink, (35, y, 250, y + 36))
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    pages = json.loads(docs._render(buffer.getvalue(), ".png"))["ocr"]["pages"]
    assert len(pages) > 1
    offset = 0
    for p in pages:
        assert p["width"] == 300 and 300 < p["height"] <= 720
        offset += p["height"]
        assert offset == 3000 or 36 <= offset % 50 < 50
    assert offset == 3000


def test_page_limit_retains_first_sixty_with_warning():
    with pdf.open() as book:
        for i in range(62):
            book.new_page(width=120, height=90).insert_text((10, 40), f"Question {i + 1}")
        result = json.loads(docs._render(book.tobytes(), ".pdf"))
    assert result["ocr"]["totalPages"] == len(result["ocr"]["assets"]) == 60
    assert result["text"].endswith("Question 60")
    assert result["importWarnings"] == ["文件共 62 页，本次导入了前 60 页，其余请拆分后再导入"]


def test_scan_keeps_completed_pages_on_empty_result_and_resource_exhaustion(monkeypatch):
    from contextlib import asynccontextmanager
    from modules.study.recall import ocr_engine

    def recognize(png, number):
        assert png.startswith(b"\x89PNG")
        if number == 2:
            return [], "manual"
        line = docs.OcrLine("id", f"{number}. Question", .9, docs.OcrBox(.1, .1, .4, .2))
        return [line], "vision"

    @asynccontextmanager
    async def scanner():
        async def scan(**request):
            if request["number"] == 4:
                raise HTTPException(413, "timeout")
            return docs._scan_page(**request)

        yield scan

    monkeypatch.setattr(ocr_engine, "recognize_scan", recognize)
    monkeypatch.setattr(docs, "_scanner", scanner)
    result = json.loads(docs._render(_image(), ".png", queue_scans=True))
    ocr = result["ocr"]
    ocr["pages"] = [{**ocr["pages"][0], "pageNumber": i} for i in range(1, 6)]
    ocr["assets"] *= 5
    progress = []
    result = asyncio.run(docs._scan_pages(result, lambda *args: progress.append(args)))
    assert [p["engine"] for p in ocr["pages"]] == ["vision", "manual", "vision", "manual", "manual"]
    assert all("_scan" not in p for p in ocr["pages"])
    assert "2、4、5" in result["importWarnings"][0] and len(ocr["assets"]) == 5
    assert result["text"] == "1. Question\n\n3. Question"
    assert progress == [("scan", n, 5) for n in range(1, 4)]


def test_fifo_same_owner_queue_full_timeout_and_release(monkeypatch):
    from modules.study.recall import import_queue

    monkeypatch.setenv("STUDY_IMPORT_CONCURRENCY", "1")
    monkeypatch.setattr(import_queue, "QUEUE_LIMIT", 2)
    queue = import_queue.ImportQueue()
    order = []

    async def exercise():
        gate = asyncio.Event()

        async def work():
            await gate.wait()

        events = asyncio.Queue()
        tasks = [queue.submit(owner, work, lambda n=n: order.append(n), events)
                 for n, owner in enumerate(["a", "a", "b"])]
        assert order == [0] and events.get_nowait() == ("queue", {"ahead": 1})
        with pytest.raises(HTTPException) as busy:
            queue.submit("c", work, None, events)
        assert busy.value.status_code == 429
        gate.set()
        await asyncio.gather(*tasks)
        assert order == [0, 1, 2]
        gate.clear()
        monkeypatch.setattr(import_queue, "QUEUE_SECONDS", .01)
        task = queue.submit("a", work, None, None)
        with pytest.raises(HTTPException, match="排队超时"):
            await queue.submit("b", work, lambda: order.append(3), None)
        assert not queue.waiting and order == [0, 1, 2]
        task.cancel()
        await queue.shutdown()
        assert not queue.tasks and not queue.active

    asyncio.run(exercise())


@pytest.mark.parametrize("stream", [True, False])
def test_disconnect_reaps_worker_and_frees_slot(service, monkeypatch, stream):
    spawn = asyncio.create_subprocess_exec
    started = asyncio.Event()
    running = []

    async def slow(executable, *args, **kwargs):
        running.append(await spawn(executable, "-B", "-c", "import time; time.sleep(30)", **kwargs))
        started.set()
        return running[0]

    async def exercise():
        async def receive():
            await started.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            pass

        response = await service.import_file(_file(data=_image()), stream=stream, http=True)
        await asyncio.wait_for(response({"type": "http"}, receive, send), 3)
        assert running[0].returncode is not None
        assert not service.queue.tasks and not service.queue.active

    monkeypatch.setattr(asyncio, "create_subprocess_exec", slow)
    asyncio.run(exercise())


def test_queued_sse_disconnect_releases_without_charge_or_worker(service, monkeypatch):
    gate = asyncio.Event()
    attempts = []

    async def convert(*args):
        attempts.append(1)
        await gate.wait()
        return {}

    monkeypatch.setattr(docs, "_convert", convert)

    async def exercise():
        first = await service.import_file(_file(data=_image()), http=True)
        charges = []
        second = await service.import_file(_file(data=_image()), lambda: charges.append(1), stream=True)
        delivered = asyncio.Event()

        async def receive():
            await delivered.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            if message["type"] == "http.response.body":
                assert message["body"] == b'event: queue\ndata: {"ahead":1}\n\n'
                delivered.set()

        await asyncio.wait_for(second({"type": "http"}, receive, send), 1)
        assert not service.queue.waiting and not charges and attempts == [1]
        gate.set()
        await first.task
        assert not service.queue.tasks

    asyncio.run(exercise())


def test_crash_after_first_scan_keeps_text_and_originals(service, monkeypatch):
    spawn = asyncio.create_subprocess_exec
    worker = """
import json, sys
stream = sys.stdin.buffer
def request():
    length = int.from_bytes(stream.read(4), "big")
    return json.loads(stream.read(length))
first = request()
asset = first["asset"]
page = {"pageNumber": 2, "lines": [{"text": "Recovered"}], "assetId": asset["id"], "engine": "rapidocr"}
reply = json.dumps([page, []]).encode()
sys.stdout.buffer.write(len(reply).to_bytes(4, "big") + reply)
sys.stdout.buffer.flush()
request()
sys.exit(9)
"""

    async def crash(executable, *args, **kwargs):
        if args[-1] == "scan":
            return await spawn(executable, "-B", "-c", worker, **kwargs)
        return await spawn(executable, *args, **kwargs)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", crash)
    result = asyncio.run(service.import_file(_file("test.pdf", _pdf(4))))
    pages = result["ocr"]["pages"]
    assert [page["engine"] for page in pages] == ["pdf_text", "rapidocr", "manual", "manual"]
    assert result["text"].endswith("Recovered")
    assert "3、4" in result["importWarnings"][0]
    assert [p["assetId"] for p in pages] == [a["id"] for a in result["ocr"]["assets"]]


def test_bad_pdf_text_layer_falls_back_to_scanning_only_that_page(monkeypatch):
    inspect = docs.inspect_page

    def broken(page, number):
        if number == 2:
            raise ValueError("bad text layer")
        return inspect(page, number)

    monkeypatch.setattr(docs, "inspect_page", broken)
    result = json.loads(docs._render(_pdf(), ".pdf", queue_scans=True))
    first, second = result["ocr"]["pages"]
    assert "_scan" not in first and "_scan" in second
    assert max(second["width"], second["height"]) == 2000
