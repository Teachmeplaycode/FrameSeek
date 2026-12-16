"""Offline scan engines. No downloaded models, account settings or personal images."""
import io
import sys
from types import SimpleNamespace

import pytest

from modules.study.recall import ocr_engine as ocr
from modules.study.recall.ocr_core import OcrBox, OcrLine


BOX = [[10, 5], [80, 5], [80, 30], [10, 30]]
SINGLE = [BOX, " 第一题 ", .98]
EXPECTED = OcrLine("p8_l1", "第一题", .98, OcrBox(.1, .1, .7, .5))


@pytest.mark.parametrize("raw", [
    ([SINGLE], [0.1, 0.1]),
    [SINGLE],
    tuple(SINGLE),
    (tuple(SINGLE), [0.1, 0.1]),
    [[BOX, (" 第一题 ", .98)]],
    [[[BOX, (" 第一题 ", .98)]]],
    SimpleNamespace(txts=[" 第一题 "], scores=[.98], boxes=[BOX]),
])
def test_single_line_outputs_never_unwrap_the_coordinate_array(raw):
    assert ocr.parse_ocr_result(raw, 100, 50) == [
        {"text": EXPECTED.text, "confidence": EXPECTED.confidence, "box": EXPECTED.box},
    ]


def test_parallel_rows_keep_all_detections_and_empty_results_stay_empty():
    for raw in (([SINGLE, SINGLE], [.1, .2]), [[SINGLE, SINGLE]], (tuple(SINGLE), tuple(SINGLE))):
        items = ocr.parse_ocr_result(raw, 100, 50)
        assert [row["text"] for row in items] == ["第一题", "第一题"]
    for raw in ((None, None), ([], []), [], None):
        assert not ocr.parse_ocr_result(raw, 100, 50)


@pytest.fixture
def png():
    image = pytest.importorskip("PIL.Image")
    data = io.BytesIO()
    image.new("RGB", (100, 50), "white").save(data, format="PNG")
    return data.getvalue()


@pytest.fixture
def packaged(monkeypatch):
    calls = []

    class Rapid:
        def __init__(self, **kwargs):
            calls.append("init")

        def __call__(self, image):
            calls.append(image)
            return [SINGLE], [.001, .001]

    monkeypatch.setenv("REVIEW_OCR_ENGINE", "rapidocr")
    monkeypatch.setitem(sys.modules, "rapidocr", None)
    monkeypatch.setitem(sys.modules, "paddleocr", None)
    monkeypatch.setitem(sys.modules, "rapidocr_onnxruntime", SimpleNamespace(RapidOCR=Rapid))
    cached = ocr._packaged_rapidocr
    cached.cache_clear()
    yield calls
    cached.cache_clear()


def test_packaged_onnx_supports_bytes_and_existing_path_interface(tmp_path, png, packaged):
    assert ocr.recognize_scan(png, 8) == ([EXPECTED], "rapidocr")
    assert ocr.recognize_scan(png, 8) == ([EXPECTED], "rapidocr")
    path = tmp_path / "模拟.png"
    path.write_bytes(png)
    engine = ocr.OcrEngineManager().get()
    assert engine.backend == "rapidocr"
    assert engine.recognize(path, 100, 50, 8) == [EXPECTED]
    assert packaged.count("init") == 1 and packaged.count(png) >= 2


def test_unavailable_scan_engines_never_bootstrap_a_model_download(monkeypatch, png):
    attempted = []
    fake = SimpleNamespace(RapidOCR=lambda: attempted.append("download"), PaddleOCR=lambda **kw: attempted.append("paddle"))
    monkeypatch.delenv("REVIEW_OCR_ENGINE", raising=False)
    monkeypatch.setitem(sys.modules, "rapidocr_onnxruntime", None)
    monkeypatch.setitem(sys.modules, "Vision", None)
    monkeypatch.setitem(sys.modules, "rapidocr", fake)
    monkeypatch.setitem(sys.modules, "paddleocr", fake)
    assert ocr.recognize_scan(png, 2) == ([], "manual")
    assert not attempted


def test_failed_or_empty_recognition_returns_manual_and_no_partial_text(monkeypatch, png, packaged):
    monkeypatch.setitem(sys.modules, "Vision", None)
    assert ocr.recognize_scan(b"not png", 3) == ([], "manual")
    assert not packaged
    for output in ([None, None], ([], []), ([SINGLE, [BOX, "broken", None]], [])):
        monkeypatch.setattr(ocr, "_packaged_rapidocr", lambda: lambda data: output)
        assert ocr.recognize_scan(png, 3) == ([], "manual")
