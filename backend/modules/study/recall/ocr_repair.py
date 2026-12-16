"""Re-read a missing option only when a physical gap and two aligned labels agree."""
from __future__ import annotations

import io

from .ocr_core import OcrBox, OcrLine
from .question_candidates import OPTION_RE, key_marker


def _label(text):
    match = OPTION_RE.match(text)
    if (match and text[match.end():].strip() and not OPTION_RE.search(text, match.end())
            and not key_marker(text)):
        return match[1].upper()
    return ""


def recover_option_gaps(lines: list[OcrLine], png: bytes, number: int) -> list[OcrLine]:
    from PIL import Image
    from .ocr_engine import recognize_scan

    attempts = 0
    image = None
    result = []
    for index, line in enumerate(lines):
        result.append(line)
        if attempts >= 4 or index + 1 == len(lines):
            continue
        following = lines[index + 1]
        first, last = _label(line.text), _label(following.text)
        if not first or not last or ord(last) - ord(first) != 2:
            continue
        a, b = line.box, following.box
        top, bottom = a.y + a.height, b.y
        height = max(a.height, b.height)
        if abs(a.x - b.x) > .025 or not .75 * height <= bottom - top <= 3.5 * height:
            continue
        # A line to the right may be a neighbouring question, never read past it.
        left, right = max(0, min(a.x, b.x) - .03), 1.
        for other in lines:
            box = other.box
            if box.x > a.x + .15 and box.y < b.y + b.height and box.y + box.height > a.y:
                right = min(right, box.x - .01)
        if right < max(a.x + a.width, b.x + b.width):
            continue

        attempts += 1
        if image is None:
            image = Image.open(io.BytesIO(png))
        w, h = image.size
        x0, y0, x1, y1 = round(left*w), round(top*h), round(right*w), round(bottom*h)
        if x1-x0 < 12 or y1-y0 < 10:
            continue
        strip = image.crop((x0, y0, x1, y1))
        dark, light = strip.convert("L").getextrema()
        if light - dark < 20:
            continue
        output = io.BytesIO()
        strip.save(output, "PNG")
        found, _ = recognize_scan(output.getvalue(), number)
        if len(found) != 1 or _label(found[0].text) != chr(ord(first) + 1):
            continue
        item = found[0]
        box = item.box
        x, y = (x0 + box.x * strip.width) / w, (y0 + box.y * strip.height) / h
        if (abs(x - a.x) > .025 or not .2 <= box.y + box.height / 2 <= .8
                or box.x + box.width >= .995 or item.confidence < .25):
            continue
        mapped = OcrBox(x, y, box.width * strip.width / w, box.height * strip.height / h)
        result.append(OcrLine(f"p{number}_scan_repair{index}", item.text, item.confidence, mapped))
    return result
