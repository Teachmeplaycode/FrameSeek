"""Bounded, source-local material for the desktop and public question writers."""
from __future__ import annotations

import base64
import io
from typing import Annotated

from fastapi import HTTPException
from pydantic import BaseModel, Field, model_validator

from .evidence import (
    MAX_FRAME_BYTES, MAX_FRAME_PIXELS, MAX_MATERIAL_TEXT, MAX_MATERIAL_UPLOAD_TEXT,
    MAX_STUDY_IMAGE_BYTES, MAX_VIDEO_IMAGES, Evidence, FrameImage, material_evidence,
)


class NoteImage(BaseModel, extra="forbid"):
    section: int = Field(strict=True, ge=0, lt=128)
    dataUrl: str = Field(max_length=4 * ((MAX_FRAME_BYTES + 2) // 3) + 32)
    alt: str = Field(default="", max_length=180)

    def decode(self) -> FrameImage:
        try:
            from PIL import Image
        except ImportError:
            raise HTTPException(503, "当前环境缺少图片解码组件，无法使用笔记配图") from None

        header, _, encoded = self.dataUrl.partition(",")
        formats = {"data:image/png;base64": "PNG", "data:image/jpeg;base64": "JPEG", "data:image/webp;base64": "WEBP"}
        try:
            if header not in formats:
                raise ValueError
            raw = base64.b64decode(encoded, validate=True)
            if not 0 < len(raw) <= MAX_FRAME_BYTES:
                raise ValueError
            with Image.open(io.BytesIO(raw), formats=[formats[header]]) as image:
                width, height = image.size
                if width * height > MAX_FRAME_PIXELS or getattr(image, "is_animated", False):
                    raise ValueError
                image.load()
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
            raise HTTPException(422, "笔记图片无效，请使用完整的 PNG、JPEG 或 WebP 静态图，每张不超过 2 MiB、1200 万像素") from None
        return FrameImage(self.dataUrl, width, height, len(raw))


class StudyMaterial(BaseModel):
    title: str = Field(default="学习资料", max_length=180)
    text: str = Field(min_length=1, max_length=MAX_MATERIAL_UPLOAD_TEXT)
    section_lengths: list[Annotated[int, Field(strict=True, gt=0)]] | None = Field(
        default=None, strict=True, min_length=1, max_length=128,
        description="Selected section lengths in Unicode code points, excluding the two LF characters between sections.",
    )
    images: list[NoteImage] = Field(default_factory=list, max_length=MAX_VIDEO_IMAGES)

    @model_validator(mode="after")
    def check_sections(self):
        if "section_lengths" not in self.model_fields_set and not self.images:
            return self
        if len(self.text) > MAX_MATERIAL_TEXT:
            raise ValueError(f"选定笔记内容不能超过 {MAX_MATERIAL_TEXT} 字")
        lengths = self.section_lengths
        if not lengths or sum(lengths) + 2 * (len(lengths) - 1) != len(self.text):
            raise ValueError("章节长度与学习资料不一致")
        offset = 0
        for length in lengths[:-1]:
            offset += length
            if not self.text.startswith("\n\n", offset):
                raise ValueError("章节之间需要两个换行符")
            offset += 2
        if any(image.section >= len(lengths) for image in self.images):
            raise ValueError("笔记配图不在选定章节中")
        return self

    def evidence(self, title: str) -> list[Evidence]:
        rows = material_evidence(title, self.text, self.section_lengths)
        if not self.images:
            return rows
        total = 0
        for number, image in enumerate(self.images, 1):
            pixels = image.decode()
            total += pixels.size
            if total > MAX_STUDY_IMAGE_BYTES:
                raise HTTPException(422, "笔记配图合计不能超过 6 MiB")
            label = f"选段 {image.section + 1} · 图 {number}"
            rows.append(Evidence(label, image.alt or label, shown_image=pixels, material_section=image.section))
        return rows
