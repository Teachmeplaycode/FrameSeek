"""Cross-path regressions. All pages and images in this file are synthetic."""
import asyncio
from contextlib import asynccontextmanager
import base64
import io
import json
import shutil
from pathlib import Path

import pytest

from modules.study.recall import public_documents as docs
from modules.study.recall import question_candidates as qc
from modules.study.recall.ocr_core import OcrLine, OcrBox

fitz = pytest.importorskip("pymupdf")
Image = pytest.importorskip("PIL.Image")


def png(color):
    image = Image.new("RGB", (110, 80), color)
    data = io.BytesIO()
    image.save(data, "PNG")
    return data.getvalue()


def colored_paper(rotation=0):
    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        for x, number, color, answer in [(32, 1, "red", "A"), (340, 2, "green", "B")]:
            page.insert_text((x, 65), f"{number}. Which color is shown in figure {number}?")
            page.insert_text((x, 86), "Consider the area inside the box.")
            page.insert_image((x, 105, x + 140, 195), stream=png(color))
            page.insert_text((x, 224), "A. Red   B. Green")
            page.insert_text((x, 270), "Answer: " + answer)
            page.insert_text((x, 300), "Explanation: See the blue chart.")
            page.insert_image((x, 322, x + 130, 398), stream=png("blue"))
        page.set_rotation(rotation)
        return pdf.tobytes()


def pixel(asset):
    with Image.open(io.BytesIO(base64.b64decode(asset["dataUrl"].split(",")[1]))) as im:
        return im.convert("RGB").getpixel((im.width // 2, im.height // 2))


def test_key_boundaries():
    # CodeArts CLI suggestions, independently checked against the cropper.
    KEY_LINE = qc.KEY_LINE
    assert KEY_LINE.match("参考答案")
    assert KEY_LINE.match("解析：")
    assert KEY_LINE.match("Answer & Explanation")
    assert not KEY_LINE.match("答案是否唯一？")
    assert not KEY_LINE.match("Answering this question requires care.")
    assert not KEY_LINE.match("下列说法正确的是（ ）")
    assert KEY_LINE.match("【标准答案】A")
    assert not KEY_LINE.match("Answer the following question.")
    assert not qc.is_instruction_candidate("1. 选项\n答案：A")
    assert qc.is_instruction_candidate("1. 注意事项")


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_columns_keep_stems_options_and_crops_separate(rotation):
    result = json.loads(docs._render(colored_paper(rotation), ".pdf"))
    page, = result["ocr"]["pages"]
    left, right = page["candidates"]
    assert [q["answer"] for q in (left, right)] == ["A", "B"]
    for index, q in enumerate((left, right)):
        assert "Consider the area" in q["stem"]
        assert [o["text"] for o in q["options"]] == ["Red", "Green"]
        assert q["explanation"] == "See the blue chart."
        assert q["hasPromptFigure"] and q["visual"]["figureBox"] != q["visual"]["box"]
        box = q["visual"]["box"]
        for x, y, inside in [(.15 + .51 * index, .2, True), (.15 + .51 * (1-index), .2, False),
                             (.1 + .51 * index, .33, False)]:
            for _ in range(rotation // 90):
                x, y = 1-y, x
            assert (box["x"] <= x <= box["x"] + box["width"] and
                    box["y"] <= y <= box["y"] + box["height"]) == inside
        ref, = q["explanationFigureAssetIds"]
        asset = next(a for a in result["figureAssets"] if a["id"] == ref)
        assert asset["mimeType"] == "image/webp" and asset["dataUrl"].startswith("data:image/webp;base64,")
        assert pixel(asset) == (0, 0, 255)


def _lines(*texts):
    return [OcrLine(str(i), t, 1, OcrBox(.05, .10 + .05 * i, .36, .03)) for i, t in enumerate(texts)]


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_ocr_replaces_corrupt_text_but_not_healthy_rows(rotation):
    from modules.study.recall.page_regions import Layout, merge_detections, rotate, visual_page

    original = _lines("1. Wh\ufffdt color is this?", "A. Red", "B. Green", "Answer: \ue05a")
    layout = Layout(lines=original, rotation=rotation, engine="pdf_text",
                    warnings=[{"kind": "invalid_glyphs", "message": "核对原页"}])
    detections = [OcrLine("x", text, .85, rotate(line.box, rotation)) for line, text in zip(
        original, ["1. What color is this?", "A. Blue", "B. Gray", "Answer: B"], strict=True)]
    merge_detections(layout, detections, "vision", 3, b"")
    assert layout.engine == "vision" and len(layout.lines) == 4
    assert layout.lines[1:3] == original[1:3]
    assert layout.lines[0].id == "p3_scan0" and layout.lines[-1].confidence == .85
    page, _ = visual_page({"pageNumber": 3, "width": 600, "height": 800}, "asset", layout, b"")
    q, = page["candidates"]
    assert q["stem"] == "What color is this?" and q["answer"] == "B"
    assert q["reviewState"] == "needs_review" and len(q["visual"]["lineIds"]) == 3


@pytest.mark.parametrize("readings", [
    [("Answer: \ufffd", 1)], [("B", .9)], [("Answer: A", .1)],
    [("Answer: A", .9), ("Answer: B", .9)],
])
def test_ocr_does_not_replace_ambiguous_or_unreadable_keys(readings):
    from modules.study.recall.page_regions import Layout, merge_detections

    native = _lines("1. Which one?", "Answer: \ufffd")
    layout = Layout(lines=native, engine="pdf_text")
    detected = [OcrLine("x", text, conf, native[-1].box) for text, conf in readings]
    merge_detections(layout, detected, "rapidocr", 2, b"")
    assert layout.lines == native and layout.engine == "pdf_text"


@pytest.mark.parametrize("original,fragment", [
    ("12. Which sh\ufffdpe?", "Which shape?"),
    ("12. Which sh\ufffdpe?", "13. Which shape?"),
    ("B. Gr\ue01fen", "D. Green"),
])
def test_glyph_repair_requires_a_matching_boundary(original, fragment):
    from modules.study.recall.page_regions import Layout, merge_detections

    native = _lines(original)
    layout = Layout(lines=native, engine="pdf_text")
    merge_detections(layout, [OcrLine("x", fragment, .95, native[0].box)], "vision", 1, b"")
    assert layout.lines == native and layout.engine == "pdf_text"


def test_multiline_inline_and_gap_diagnostics():
    rows = qc.build_question_candidates(_lines(
        "1. 下列程序的输出是？", "一个变量初始为 1", "A. 10 C. 30", "答案：B", "解析：缺标号。",
        "2. 计算结果是？", "Answering is optional.", "答案是否唯一？", "答案：2 解析：两数相加。"),
        1, "source", 900, 1200, "pdf_text")
    a, b = rows
    assert a["reviewState"] == "needs_review" and a["warnings"]
    assert a["stem"].endswith("一个变量初始为 1") and a["answer"] == "B"
    assert not b["options"] and "答案是否唯一？" in b["stem"]
    assert b["answer"] == "2" and b["explanation"] == "两数相加。"


requires_node = pytest.mark.skipif(
    not shutil.which("node") or not (Path(__file__).resolve().parents[3] / "front/study/node_modules/katex").is_dir(),
    reason="needs the app's parser",
)


@requires_node
def test_offline_import_preserves_both_roles_and_never_exposes_original(tmp_path):
    from modules.study.bank_offline import compile_bank

    path = tmp_path / "quiz.pdf"
    path.write_bytes(colored_paper(90))
    study, assets, report, _ = compile_bank(path, repair=True)
    assert report["unassignedFigures"] == report["missingFigures"] == 0
    assert len(assets) == 4 and report["pdf"]["columnPages"] == [1]
    assert [q["answer"] for q in study["questions"]] == ["A", "B"]
    available = {a["id"]: pixel(a) for a in assets}
    for q, color in zip(study["questions"], [(255, 0, 0), (0, 128, 0)], strict=True):
        assert available[q["figureAssetIds"][0]] == color
        assert available[q["explanationFigureAssetIds"][0]] == (0, 0, 255)
        assert q["answerNeedsReview"]
    assert "Which color" not in json.dumps(report)


def test_ai_cannot_reassign_ambiguous_figures_by_position():
    from modules.study.recall.visual_document import read_visual_document

    doc = read_visual_document(colored_paper())
    first, second = doc.candidates
    rows = [{"stem": c["stem"]} for c in [second, first, first]]
    doc.review_import(rows)
    assert rows[0]["figureAssetIds"] == second["figureAssetIds"]
    assert rows[0]["explanationFigureAssetIds"] == second["explanationFigureAssetIds"]
    assert all("figureAssetIds" not in q for q in rows[1:])
    assert all(q["answerNeedsReview"] for q in rows)
    doc.candidates.append(dict(second))
    one = [{"stem": second["stem"]}]
    doc.bind(one)
    assert "figureAssetIds" not in one[0]


def test_inline_key_not_visible_and_false_prefix_not_cut():
    with fitz.open() as pdf:
        page = pdf.new_page()
        page.insert_text((45, 88), "1. What color is the sky? Answer: Blue")
        page.insert_text((45, 168), "2. Which of these is a number?")
        page.insert_text((45, 212), "Answering is optional.")
        page.insert_text((45, 245), "Answer: Two")
        page, = json.loads(docs._render(pdf.tobytes(), ".pdf"))["ocr"]["pages"]
    a, b = page["candidates"]
    assert a["hidePreview"] and a["reviewState"] == "needs_review"
    assert a["stem"].endswith("?") and a["answer"] == "Blue" and not a["visual"]["lineIds"]
    assert len(b["visual"]["lineIds"]) == 2 and b["answer"] == "Two"


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_leading_illustrations_belong_to_the_first_prompt_in_each_column(rotation):
    from modules.study.recall.visual_document import read_visual_document

    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        for x, n, color in [(25, 1, "red"), (335, 2, "green")]:
            page.insert_image((x, 65, x + 110, 145), stream=png(color))
            page.insert_text((x + 116, 115), "25 cm")
            page.insert_text((x, 200), f"{n}. Find the area of the rectangle above.")
            page.insert_text((x, 240), "Answer: 100")
            page.insert_text((x, 270), "Explanation: Multiply the sides.")
            page.insert_image((x, 300, x + 110, 380), stream=png("blue"))
            page.insert_text((x, 410), f"{n+2}. What is two plus two?")
            page.insert_text((x, 450), "Answer: 4")
        page.set_rotation(rotation)
        data = pdf.tobytes()
    page, = json.loads(docs._render(data, ".pdf"))["ocr"]["pages"]
    doc = read_visual_document(data)
    colors = {a["id"]: pixel(a) for a in doc.assets}
    assert len(page["candidates"]) == len(doc.candidates) == 4
    for rows in (page["candidates"], doc.candidates):
        assert [q["answer"] for q in rows] == ["100", "100", "4", "4"]
        assert [q["raw"][0] for q in rows] == list("1234")
    for q, local in zip(page["candidates"], doc.candidates, strict=True):
        if q["answer"] == "4":
            assert not q["hasPromptFigure"] and not local.get("figureAssetIds")
            continue
        assert q["hasPromptFigure"] and q["reviewState"] == "needs_review"
        figure = q["visual"]["figureBox"]
        assert figure["height" if rotation % 180 else "width"] > 130 / 600
        assert colors[local["figureAssetIds"][0]] == ((255, 0, 0) if q["raw"][0] == "1" else (0, 128, 0))
        assert colors[local["explanationFigureAssetIds"][0]] == (0, 0, 255)
    assert sorted(colors.values()) == [(0, 0, 255), (0, 0, 255), (0, 128, 0), (255, 0, 0)]


def test_previous_page_solution_is_not_a_leading_illustration():
    from modules.study.recall.visual_document import read_visual_document

    with fitz.open() as pdf:
        p = pdf.new_page(width=600, height=800)
        p.insert_text((25, 62), "Explanation: from previous exercise")
        p.insert_image((25, 75, 135, 155), stream=png("blue"))
        p.insert_text((25, 182), "1. What color is the sky?")
        p.insert_text((25, 207), "Answer: Blue")
        data = pdf.tobytes()
    doc = read_visual_document(data)
    assert not doc.assets and doc.missing == 1
    q, = doc.candidates
    assert not q["hasPromptFigure"] and q["visual"]["box"]["y"] > 155/800


@pytest.mark.parametrize("literal", [
    'print("Answer: A")',
    "printf('答案：B');",
    "print(f'Answer: {result}')",
    'console.log(`Explanation: example`)',
    '请输出“【答案】A”和‘解析：ok’。',
    r'print("he said \"Answer: A\"")',
    'print("Answer: A. yes B. no")',
])
def test_keep_key_and_option_labels_in_code_literals(literal):
    assert qc.key_marker(literal) is None
    stem, opts, answer, explanation, count = qc._split_parts([
        "1. What's the output?", literal + " Answer: X Explanation: " + literal,
    ])
    assert stem == "What's the output?\n" + literal
    assert (opts, answer, explanation, count) == ([], "X", literal, 1)


@pytest.mark.parametrize("prompt", [
    "Choose the correct answer:", "Select all correct answers:", "Write your answer:",
    "Select the most appropriate answer:", "Choose the best answer:",
    "请选择正确答案：", "请选出正确的答案：", "根据图示写出答案：",
])
def test_prompt_instructions_do_not_start_the_key(prompt):
    assert qc.key_marker("1. " + prompt) is None
    for rows in (["1. " + prompt, "A. 2", "B. 4", "Answer: B"],
                 ["1. " + prompt + " A. 2  B. 4 正确答案：B"]):
        stem, options, answer, explanation, count = qc._split_parts(rows)
        assert stem == prompt
        assert [o["text"] for o in options] == ["2", "4"]
        assert (answer, explanation, count) == ("B", "", 1)


@pytest.mark.parametrize("line", [
    "Correct answer: A", "Choose the correct answer: A.", "请选择正确答案：B",
    "1. What is two plus two? Answer: 4", "1. 计算结果？正确答案：4",
])
def test_ambiguous_inline_values_are_still_treated_as_keys(line):
    assert qc.key_marker(line)["answer"]


def test_prompt_instruction_keeps_the_crop_above_the_real_key():
    with fitz.open() as pdf:
        page = pdf.new_page()
        for i, line in enumerate(["1. Choose the correct answer:", "A. 2", "B. 4", "Answer: B"]):
            page.insert_text((45, 80 + 40 * i), line)
        page, = json.loads(docs._render(pdf.tobytes(), ".pdf"))["ocr"]["pages"]
    q, = page["candidates"]
    assert not q.get("hidePreview") and len(q["visual"]["lineIds"]) == 3
    assert q["answer"] == "B" and len(q["options"]) == 2
    box = q["visual"]["box"]
    assert 160 < (box["y"] + box["height"]) * 842 < 185


def test_apostrophes_do_not_hide_real_answer_lines():
    assert qc.key_marker("What's the result? Answer: don't know")["answer"] == "Answer"
    assert qc.key_marker("【答案】“A”")["answer"] == "答案"


def test_pdf_output_tracing_keeps_the_program_in_the_prompt_crop():
    with fitz.open() as pdf:
        page = pdf.new_page()
        page.insert_text((45, 88), "1. What does the program print?")
        page.insert_text((45, 125), 'print("Answer: A")')
        page.insert_text((45, 180), 'Answer: "Answer: A"')
        page.insert_text((45, 220), "Explanation: String literal.")
        page, = json.loads(docs._render(pdf.tobytes(), ".pdf"))["ocr"]["pages"]
    q, = page["candidates"]
    assert q["stem"] == 'What does the program print?\nprint("Answer: A")'
    assert q["answer"] == '"Answer: A"' and q["explanation"] == "String literal."
    assert len(q["visual"]["lineIds"]) == 2
    box = q["visual"]["box"]
    assert 125 < (box["y"] + box["height"]) * 842 < 170


def test_mixed_page_retains_native_lines_and_weak_question_boundaries(monkeypatch):
    from modules.study.recall import ocr_engine
    from modules.study.recall.visual_document import read_visual_document

    with fitz.open() as pdf:
        page = pdf.new_page(width=600, height=800)
        page.insert_text((30, 90), "Native header is reliable.")
        page.insert_image((20, 120, 580, 790), stream=png("white"), keep_proportion=False)
        content = pdf.tobytes()
    lines = _lines("Misspelt header", "1. Which letter comes first?", "A. A", "B. B", "Answer: A",
                   "2. How many colors?", "Answer: 3")
    lines[5] = OcrLine("bad", lines[5].text, .3, lines[5].box)
    monkeypatch.setattr(ocr_engine, "recognize_scan", lambda *_: (lines, "vision"))
    rendered = docs._render(content, ".pdf", queue_scans=True)
    @asynccontextmanager
    async def scanner():
        async def scan(**request):
            return docs._scan_page(**request)

        yield scan

    monkeypatch.setattr(docs, "_scanner", scanner)
    result = asyncio.run(docs._scan_pages(json.loads(rendered), lambda *_: None))
    page, = result["ocr"]["pages"]
    assert "_scan" not in page and "Misspelt" not in result["text"]
    assert result["text"].count("Native header") == 1 and "How many" in result["text"]
    assert [c["answer"] for c in page["candidates"]] == ["A", "3"]
    assert all(c["reviewState"] == "needs_review" for c in page["candidates"])
    doc = read_visual_document(content)
    assert doc.scans == [{"page": 1, "engine": "vision", "lines": 6, "minConfidence": .3}]
    assert doc.text == result["text"]
    monkeypatch.setattr(ocr_engine, "recognize_scan", lambda *_: ([], "manual"))
    fallback = asyncio.run(docs._scan_pages(json.loads(rendered), lambda *_: None))
    assert fallback["text"] == "Native header is reliable."
    assert fallback["ocr"]["pages"][0]["pageReviewState"] == "needs_review"


@requires_node
def test_cli_scanned_image_is_reviewable_and_preserves_the_prompt(monkeypatch, tmp_path):
    from modules.study.bank_offline import compile_bank
    from modules.study.recall import ocr_engine

    path = tmp_path / "test.png"
    path.write_bytes(png("yellow"))
    lines = _lines("1. Which color is this?", "A. Red", "B. Yellow", "Answer: B")
    monkeypatch.setattr(ocr_engine, "recognize_scan", lambda *_: (lines, "rapidocr"))
    study, assets, report, _ = compile_bank(path, repair=True)
    row, = study["questions"]
    assert row["answer"] == "B" and row["answerNeedsReview"] and report["ready"] == 0
    assert row["figureAssetIds"] == [assets[0]["id"]]
    assert assets[0]["height"] <= 80 * lines[-1].box.y
    assert report["pdf"]["ocrPages"][0]["engine"] == "rapidocr"


def test_desktop_progress_only_returns_requested_figures(tmp_path):
    from modules.study.recall.jobs import OcrJobService
    from modules.study.recall.ocr_engine import OcrEngineManager

    service = OcrJobService(OcrEngineManager())
    folder = tmp_path / "job"
    folder.mkdir()
    path = folder / "quiz.pdf"
    with fitz.open(stream=colored_paper(), filetype="pdf") as book:
        book.fullcopy_page(0)
        book.save(path)
    job = service.create_progressive_pdf_job(path, folder, path.name)["ocr"]["jobId"]
    service.executor.shutdown(wait=True)
    assert not folder.exists()
    first = service.get_payload(job)
    later = service.get_payload(job, 1)
    assert len(first["figureAssets"]) == 4 and len(later["figureAssets"]) == 2
    page, = later["ocr"]["pages"]
    assert [a["id"] for a in later["figureAssets"]] == [c["explanationFigureAssetIds"][0] for c in page["candidates"]]
    assert service.get_payload(job, 2)["figureAssets"] == []


def test_scan_worker_timeout_preserves_reviewable_page(monkeypatch):
    from fastapi import HTTPException

    @asynccontextmanager
    async def scanner():
        async def timeout(**request):
            assert set(request) == {"layout", "asset", "number", "image"}
            assert request["asset"]["dataUrl"].startswith("data:image/webp;base64,")
            raise HTTPException(413, "timeout")

        yield timeout

    monkeypatch.setattr(docs, "_scanner", scanner)
    with fitz.open() as book:
        book.new_page()
        pdf = book.tobytes()
    result = asyncio.run(docs._convert(pdf, ".pdf", lambda *_: None))
    assert "第 1 页" in result["importWarnings"][0]
    page, = result["ocr"]["pages"]
    assert "_scan" not in page and page["pageReviewState"] == "needs_review"
    assert page["candidates"][0]["engine"] == "manual"


def test_model_text_path_uses_local_figure_roles_and_review_state(tmp_path):
    import asyncio
    import httpx
    from modules.study.recall.ai_import import AiImportService

    def route(request):
        assert b"data:image" not in request.content and b"%PDF" not in request.content
        system = json.loads(request.content)["messages"][0]["content"]
        if system.startswith("你负责在切题之前"):
            reply = {"toolCalls": [{"name": "organize_questions"}]}
        else:
            # Deliberately reversed to catch a join based only on model order.
            reply = {"hasMore": False, "questions": [
                {"type": "choice", "stem": f"Which color is shown in figure {n}?\nConsider the area inside the box.",
                 "sourceLabel": f"选择题 {n}", "answer": key, "answerSource": "source",
                 "options": [{"label": "A", "text": "Red"}, {"label": "B", "text": "Green"}],
                 "explanation": "See the blue chart."} for n, key in [(2, "B"), (1, "A")]]}
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(reply)}}]})

    service = AiImportService(tmp_path / "job.sqlite", transport=httpx.MockTransport(route))
    service.store.save({"provider": "openai", "generator": "api", "baseUrl": "https://model.test/v1",
                        "model": "mock-model", "apiKey": "fixture"})

    async def import_pdf():
        job = await service.create_job("mock.pdf", colored_paper())
        if task := service.tasks.get(job["id"]):
            await task
        return service.get_job(job["id"])

    job = asyncio.run(import_pdf())
    assert job["status"] == "complete", job.get("error")
    result = job["result"]
    assert len(result["questions"]) == 2 and not result.get("unassignedFigureAssetIds")
    colors = {a["id"]: pixel(a) for a in result["figureAssets"]}
    for q in result["questions"]:
        assert q["answerNeedsReview"]
        assert colors[q["figureAssetIds"][0]] == ((0, 128, 0) if q["answer"] == "B" else (255, 0, 0))
        assert colors[q["explanationFigureAssetIds"][0]] == (0, 0, 255)


@pytest.mark.parametrize("readback, expected", [
    (["B. 13"], ["A", "B", "C", "D"]),
    ([], ["A", "C", "D"]),
    (["B. 13", "B. 23"], ["A", "C", "D"]),
    (["D. 13"], ["A", "C", "D"]),
    (["B."], ["A", "C", "D"]),
    (["B. 13 Answer: A"], ["A", "C", "D"]),
])
def test_only_pixels_in_a_real_gap_can_restore_one_missing_option(monkeypatch, readback, expected):
    from modules.study.recall import ocr_engine
    from modules.study.recall.page_regions import Layout, supplement, visual_page

    paper = Image.new("RGB", (800, 1200), "white")
    paper.paste("black", (88, 249, 160, 271))
    data = io.BytesIO()
    paper.save(data, "PNG")
    calls = []
    original = _lines("1. 一年有多少个月？", "A. 12", "B. 13", "C. 14", "D. 15", "答案：A")
    del original[2]

    def scan(png, number):
        w, h = Image.open(io.BytesIO(png)).size
        calls.append((w, h))
        if len(calls) == 1:
            return original, "vision"
        assert h < 120 and w < 800 and number == 1
        return [OcrLine(str(i), v, .65, OcrBox(.03, .22, .11, .45)) for i, v in enumerate(readback)], "vision"

    monkeypatch.setattr(ocr_engine, "recognize_scan", scan)
    layout = Layout()
    supplement(layout, data.getvalue(), 1)
    page, _ = visual_page({"pageNumber": 1, "width": 800, "height": 1200}, "asset", layout, data.getvalue())
    candidate, = page["candidates"]
    assert len(calls) == 2 and candidate["reviewState"] == "needs_review"
    assert [o["label"] for o in candidate["options"]] == expected
    if len(expected) == 4:
        assert candidate["options"][1]["text"] == "13"
        assert any("局部重读" in warning for warning in candidate["warnings"])
        assert abs(layout.lines[2].box.y - .20) < .02


def test_option_retry_ignores_blank_space_and_different_columns(monkeypatch):
    from modules.study.recall import ocr_engine
    from modules.study.recall.ocr_repair import recover_option_gaps

    def unexpected(*args):
        pytest.fail("no eligible gap")

    monkeypatch.setattr(ocr_engine, "recognize_scan", unexpected)
    image = png("white")
    left = OcrLine("a", "A. 15", .9, OcrBox(.1, .2, .1, .08))
    same = OcrLine("c", "C. 45", .9, OcrBox(.1, .44, .1, .08))
    assert recover_option_gaps([left, same], image, 1) == [left, same]
    for rect in [OcrBox(.6, .44, .1, .08), OcrBox(.1, .29, .1, .08)]:
        other = OcrLine("c", "C. 45", .9, rect)
        assert recover_option_gaps([left, other], b"", 1) == [left, other]
