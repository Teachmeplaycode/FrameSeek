"""Content-addressed thumbnail sheet. No labels, video URLs, accounts or queries.

Only existing sampled frames are read. The fixed tile geometry lets us address any
frame by ordinal. The same compressed bytes work on disk and in private OBS.
"""
from __future__ import annotations

from contextlib import suppress
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import struct
import tempfile

import cv2
import numpy as np

from modules.media import cv_compat

WIDTH, HEIGHT, COLUMNS = 192, 112, 8
MAX_FRAMES = 256
MAX_BYTES = 8 << 20
VERSION = b"frameseek-object-index-v1:192x112x8:jpeg90"
CACHE = ".object-thumbnails"


@dataclass(frozen=True)
class Sheet:
    signature: str
    data: bytes
    image: np.ndarray

    def tile(self, position: int) -> np.ndarray:
        row, col = divmod(position, COLUMNS)
        y, x = row * HEIGHT, col * WIDTH
        return self.image[y:y + HEIGHT, x:x + WIDTH]


def fingerprint(slots, frame_path) -> str:
    """Bind the ordinal map to times and actual pixels, even after a same-size retry."""
    if not 1 <= len(slots) <= MAX_FRAMES:
        raise ValueError("invalid frame count")
    digest = hashlib.sha256(VERSION)
    for slot in slots:
        path = Path(frame_path(slot.index))
        if path.is_symlink() or not 0 < path.stat().st_size <= MAX_BYTES:
            raise ValueError("invalid frame")
        digest.update(struct.pack(">d", slot.time))
        with path.open("rb") as source:
            digest.update(hashlib.file_digest(source, "sha256").digest())
    return digest.hexdigest()


def _shape(count):
    return ((count + COLUMNS - 1) // COLUMNS * HEIGHT, min(COLUMNS, count) * WIDTH, 3)


def decode(signature: str, data: bytes, count: int) -> Sheet:
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("invalid thumbnail data")
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if image is None or image.shape != _shape(count):
        raise ValueError("invalid thumbnail layout")
    return Sheet(signature, data, image)


def build(signature, slots, frame_path) -> Sheet:
    packed = np.zeros(_shape(len(slots)), dtype=np.uint8)
    for i, slot in enumerate(slots):
        frame = cv_compat.imread(frame_path(slot.index), cv2.IMREAD_REDUCED_COLOR_2)
        if frame is None:
            raise ValueError("unreadable frame")
        row, col = divmod(i, COLUMNS)
        y, x = row * HEIGHT, col * WIDTH
        packed[y:y + HEIGHT, x:x + WIDTH] = cv2.resize(
            frame, (WIDTH, HEIGHT), interpolation=cv2.INTER_AREA,
        )
    ok, buf = cv2.imencode(".jpg", packed, [cv2.IMWRITE_JPEG_QUALITY, 90])
    if not ok or fingerprint(slots, frame_path) != signature:
        raise ValueError("frames changed while indexing")
    # Run the first lookup against exactly the representation future lookups will see.
    return decode(signature, buf.tobytes(), len(slots))


def read_cached(root: Path, signature: str, count: int) -> Sheet | None:
    try:
        path = root / CACHE
        if path.is_symlink() or path.stat().st_size > MAX_BYTES + 64:
            return None
        raw = path.read_bytes()
        if raw[:32].hex() != signature or raw[32:64] != hashlib.sha256(raw[64:]).digest():
            return None
        return decode(signature, raw[64:], count)
    except (OSError, ValueError, cv2.error):
        return None


def cache(root: Path, sheet: Sheet) -> None:
    """At most one local index per session. A read-only disk must not break retrieval."""
    temporary = None
    with suppress(OSError):
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as f:
            temporary = Path(f.name)
            f.write(bytes.fromhex(sheet.signature) + hashlib.sha256(sheet.data).digest())
            f.write(sheet.data)
        os.replace(temporary, root / CACHE)
        return
    if temporary:
        with suppress(OSError):
            temporary.unlink(missing_ok=True)
