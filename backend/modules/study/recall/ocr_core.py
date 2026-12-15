from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Sequence


PROJECT_ROOT = Path(__file__).resolve().parents[1]
# app imports Recall types before the lazy ASGI mount. Capture the launcher-selected
# directory here so a preloaded module cannot fall back to a build directory or D:.
_data_dir = os.environ.get("GONGJING_DATA_DIR")
DESKTOP_DATA_ROOT = Path(_data_dir).resolve() if _data_dir and os.environ.get("FRAMESEEK_DESKTOP") == "1" else None
if DESKTOP_DATA_ROOT is not None:
    STORAGE_ROOT = DESKTOP_DATA_ROOT / "recall"
else:
    STORAGE_ROOT = Path(os.environ.get("REVIEW_RUNTIME_ROOT", str(
        PROJECT_ROOT if os.name != "nt" or PROJECT_ROOT.drive.upper() == "D:"
        else Path("D:/pyPrj/review-slide-tool-upload")
    )))
MODEL_ROOT = STORAGE_ROOT / ".models" / "paddleocr"
WEB_OCR_MODEL_ROOT = STORAGE_ROOT / ".models" / "web-ocr"
RUNTIME_ROOT = STORAGE_ROOT / ".runtime"
TEMP_ROOT = RUNTIME_ROOT / "ocr-tmp"


class OcrPathError(RuntimeError):
    """An OCR location is outside its permitted storage."""


def validate_desktop_storage(data_root: Path) -> None:
    """Reject redirected folders before creating any caches or opening the settings DB."""
    if DESKTOP_DATA_ROOT is None:
        return
    storage = DESKTOP_DATA_ROOT / "recall"
    if data_root.resolve() != DESKTOP_DATA_ROOT or any(
        (storage / child).resolve() != storage / child
        for child in (".runtime/ocr-tmp", ".runtime/ai.sqlite", ".models/paddleocr/paddlex", ".models/web-ocr")
    ):
        raise OcrPathError("学习组件目录必须位于桌面数据目录内，请检查目录链接。")


def ensure_not_c_drive(path: Path) -> Path:
    """Only desktop OCR may use C:, and only within its dedicated temporary tree."""
    resolved = path.resolve()
    if DESKTOP_DATA_ROOT is not None:
        if not resolved.is_relative_to(DESKTOP_DATA_ROOT / "recall/.runtime/ocr-tmp"):
            raise OcrPathError("OCR 临时文件必须位于桌面学习组件的临时目录内。")
    elif resolved.drive.upper() == "C:":
        raise OcrPathError(f"Refusing to use C drive runtime path: {resolved}")
    return resolved


@dataclass(frozen=True)
class OcrBox:
    x: float
    y: float
    width: float
    height: float


@dataclass(frozen=True)
class OcrLine:
    id: str
    text: str
    confidence: float
    box: OcrBox


@dataclass(frozen=True)
class OcrPage:
    page_number: int
    asset_id: str
    width: int
    height: int
    lines: tuple[OcrLine, ...]


def configure_ocr_runtime() -> None:
    """Initialize OCR directories before loading model libraries."""
    if DESKTOP_DATA_ROOT is not None:
        validate_desktop_storage(DESKTOP_DATA_ROOT)
    MODEL_ROOT.mkdir(parents=True, exist_ok=True)
    WEB_OCR_MODEL_ROOT.mkdir(parents=True, exist_ok=True)
    TEMP_ROOT.mkdir(parents=True, exist_ok=True)

    for key, path in (("PADDLE_HOME", MODEL_ROOT), ("PADDLEOCR_HOME", MODEL_ROOT),
                      ("PADDLE_PDX_CACHE_HOME", MODEL_ROOT / "paddlex")):
        if DESKTOP_DATA_ROOT is not None:
            os.environ[key] = str(path)
        else:
            os.environ.setdefault(key, str(path))
    os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")


def normalize_box(points: Sequence[Sequence[float]], width: int, height: int) -> OcrBox:
    if width <= 0 or height <= 0:
        raise ValueError("Page width and height must be positive")
    if not points:
        return OcrBox(0, 0, 1, 1)

    xs = [float(point[0]) for point in points if len(point) >= 2]
    ys = [float(point[1]) for point in points if len(point) >= 2]
    if not xs or not ys:
        return OcrBox(0, 0, 1, 1)

    left = clamp(min(xs) / width)
    top = clamp(min(ys) / height)
    right = clamp(max(xs) / width)
    bottom = clamp(max(ys) / height)
    return OcrBox(left, top, max(0.002, round(right - left, 6)), max(0.002, round(bottom - top, 6)))


def union_boxes(boxes: Iterable[OcrBox], padding: float = 0.012) -> OcrBox:
    items = list(boxes)
    if not items:
        return OcrBox(0, 0, 1, 1)

    left = max(0, min(box.x for box in items) - padding)
    top = max(0, min(box.y for box in items) - padding)
    right = min(1, max(box.x + box.width for box in items) + padding)
    bottom = min(1, max(box.y + box.height for box in items) + padding)
    return OcrBox(left, top, max(0.002, right - left), max(0.002, bottom - top))


def filter_lines(lines: Iterable[OcrLine], min_confidence: float = 0.35) -> tuple[OcrLine, ...]:
    return tuple(line for line in lines if line.text.strip() and line.confidence >= min_confidence)


def build_ocr_text(pages: Iterable[OcrPage], min_confidence: float = 0.35) -> str:
    page_texts: list[str] = []
    for page in pages:
        lines = filter_lines(page.lines, min_confidence)
        if lines:
            page_texts.append("\n".join(line.text for line in lines))
    return "\n\n".join(page_texts).strip()


def box_to_dict(box: OcrBox) -> dict[str, float]:
    return {
        "x": round(box.x, 6),
        "y": round(box.y, 6),
        "width": round(box.width, 6),
        "height": round(box.height, 6),
    }


def line_to_dict(line: OcrLine) -> dict[str, object]:
    return {
        "id": line.id,
        "text": line.text,
        "confidence": round(line.confidence, 4),
        "box": box_to_dict(line.box),
    }


def clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return min(high, max(low, value))
