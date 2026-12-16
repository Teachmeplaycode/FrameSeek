"""A stored snapshot is immutable. Display names are never used as paths."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from hashlib import sha256
import re
import secrets
import time
from typing import Protocol


MAX_BYTES = 32 << 20
MAX_ITEMS = 500
MAX_ACCOUNT_BYTES = 256 << 20
EXTENSIONS = (".frameseek.json", ".md", ".pdf", ".png", ".jpeg", ".jpg", ".webp", ".zip")


class StorageError(Exception):
    def __init__(self, status: int, message: str):
        self.status = status
        super().__init__(message)


def valid_id(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{32}", value)


def valid_name(value):
    return (isinstance(value, str) and 1 <= len(value) <= 180 and value == value.strip()
            and not value.startswith(".") and value.lower().endswith(EXTENSIONS)
            and not re.search(r'[\\/:*?"<>|\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]', value))


@dataclass(frozen=True)
class Item:
    id: str
    name: str
    size: int
    sha256: str
    created: int
    mode: str = "local"
    target: str = field(default="", repr=False)

    @classmethod
    def create(cls, name: str, data: bytes) -> Item:
        if not valid_name(name):
            raise StorageError(422, "请选择有效的题库包、Markdown、PDF、图片或笔记压缩包。")
        if not data or len(data) > MAX_BYTES:
            raise StorageError(413, "文件不能为空或超过 32 MiB。")
        return cls(secrets.token_hex(16), name, len(data), sha256(data).hexdigest(), time.time_ns() // 1_000_000)

    def verify(self, data: bytes):
        if self.size != len(data) or sha256(data).hexdigest() != self.sha256:
            raise StorageError(502, "文件校验失败，未返回损坏的数据。")

    def public(self):
        fields = asdict(self)
        fields.pop("target")
        return fields


class Storage(Protocol):
    def upload(self, owner: str, item: Item, data: bytes) -> Item: ...
    def download(self, owner: str, item: Item) -> bytes: ...
