"""A large upload in parts, so that a broken line costs one part and not the whole file.

An upload is a folder on disk, which lets it outlive a restart of the server: `meta.json`, the file itself
as `data` (every part is written into its place) and `have/<n>`, an empty file for each complete part.
Folders nobody has touched for KEEP seconds are removed. The routes are in modules/routes/upload_routes.py;
modules/routes/import_routes.py turns a complete upload into a video.
"""
from __future__ import annotations

import asyncio
import errno
import json
import os
import re
import shutil
import time
import uuid
import weakref
from collections.abc import AsyncIterable, Callable
from dataclasses import asdict, dataclass
from pathlib import Path

from fastapi import HTTPException

PART = 4 << 20  # bytes
KEEP = 24 * 3600  # seconds
OPEN = 6  # unfinished uploads one person may have; opening one more drops their oldest
SPARE = 1 << 30  # bytes of disk an upload has to leave free
ID = re.compile(r"[0-9a-f]{16}")
NO_SPACE = "服务器的空间暂时不够，请稍后再试，或换一个小一点的视频"


@dataclass
class Upload:
    id: str
    owner: str
    name: str
    size: int
    job_id: str = ""  # the video it became

    @property
    def parts(self) -> int:
        return -(-self.size // PART)


class Uploads:
    def __init__(self, root: Callable[[], Path], max_size: int):
        self.root, self.max_size = root, max_size
        self._locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()

    def lock(self, upload_id: str) -> asyncio.Lock:
        """Held while an upload is made into a video, so that asking twice makes one."""
        return self._locks.setdefault(upload_id, asyncio.Lock())

    def folder(self, upload: Upload) -> Path:
        return self.root() / upload.id

    def data(self, upload: Upload) -> Path:
        return self.folder(upload) / "data"

    def _load(self, folder: Path) -> Upload | None:
        try:
            return Upload(**json.loads((folder / "meta.json").read_text(encoding="utf-8")))
        except (OSError, ValueError, TypeError):
            return None

    def _save(self, upload: Upload) -> None:
        path = self.folder(upload) / "meta.json"
        path.with_suffix(".tmp").write_text(json.dumps(asdict(upload), ensure_ascii=False), encoding="utf-8")
        path.with_suffix(".tmp").replace(path)

    def open(self, owner: str, name: str, size: int) -> Upload:
        if size > self.max_size:
            raise HTTPException(413, f"文件超过 {self.max_size >> 30} GB 上限")
        self.prune()
        root = self.root()
        root.mkdir(parents=True, exist_ok=True)
        folders = sorted((f for f in root.iterdir() if f.is_dir()), key=lambda f: f.stat().st_mtime)
        mine = [f for f in folders if (u := self._load(f)) and u.owner == owner and not u.job_id]
        for old in mine[: max(0, len(mine) - OPEN + 1)]:
            shutil.rmtree(old, ignore_errors=True)
        if shutil.disk_usage(root).free < size + SPARE:
            raise HTTPException(507, NO_SPACE)
        upload = Upload(uuid.uuid4().hex[:16], owner, Path(name).name or "上传的视频", size)
        (self.folder(upload) / "have").mkdir(parents=True)
        with self.data(upload).open("wb") as out:
            out.truncate(size)
        self._save(upload)
        return upload

    def get(self, owner: str, upload_id: str) -> Upload:
        """404 for someone else's upload too, as if it did not exist."""
        upload = self._load(self.root() / upload_id) if ID.fullmatch(upload_id) else None
        if upload is None or upload.owner != owner:
            raise HTTPException(404, detail={"code": "upload_gone", "message": "这次上传已经失效，请重新上传"})
        return upload

    def have(self, upload: Upload) -> list[int]:
        if upload.job_id:
            return list(range(upload.parts))
        return sorted(int(f.name) for f in (self.folder(upload) / "have").iterdir())

    async def write(self, upload: Upload, index: int, chunks: AsyncIterable[bytes]) -> None:
        """Put one part in its place. Only a whole part counts; a cut-off one is simply sent again."""
        if upload.job_id:
            return
        start = index * PART
        wanted = min(PART, upload.size - start)
        if index < 0 or wanted <= 0:
            raise HTTPException(422, "没有这一段")
        got = 0
        try:
            with self.data(upload).open("r+b") as out:
                out.seek(start)
                async for chunk in chunks:
                    got += len(chunk)
                    if got > wanted:
                        raise HTTPException(422, "这一段超出了它的长度")
                    out.write(chunk)
        except FileNotFoundError:
            raise HTTPException(404, detail={"code": "upload_gone", "message": "这次上传已经失效，请重新上传"}) from None
        except OSError as exc:
            if exc.errno != errno.ENOSPC:
                raise
            raise HTTPException(507, NO_SPACE) from None
        if got < wanted:
            raise HTTPException(400, "这一段没有传完整")
        (self.folder(upload) / "have" / str(index)).touch()
        os.utime(self.folder(upload))

    def check(self, upload: Upload) -> None:
        if missing := upload.parts - len(self.have(upload)):
            raise HTTPException(409, f"还有 {missing} 段没有传完")

    def take(self, upload: Upload, target: Path) -> int:
        """Move the complete file to `target`; returns its size."""
        os.replace(self.data(upload), target)
        return upload.size

    def finish(self, upload: Upload, job_id: str) -> None:
        """Remember the video for a while: when the answer got lost, asking again finds it."""
        upload.job_id = job_id
        self._save(upload)

    def drop(self, upload: Upload) -> None:
        shutil.rmtree(self.folder(upload), ignore_errors=True)

    def prune(self) -> None:
        root = self.root()
        if not root.is_dir():
            return
        for folder in root.iterdir():
            try:
                if time.time() - folder.stat().st_mtime > KEEP:
                    shutil.rmtree(folder, ignore_errors=True)
            except OSError:
                continue
