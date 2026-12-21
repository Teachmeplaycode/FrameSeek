"""Private, current study banks. Never publish them as shareable backup snapshots."""
from __future__ import annotations

import asyncio
import base64
from collections import Counter
from collections.abc import Callable
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from modules.accounts import visitors

from .base import MAX_ACCOUNT_BYTES, MAX_ITEMS, StorageError
from .formats import study_package

_MAX_BANK = 50 << 20
_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_CONFLICT = "题库已在其他设备更新或移除，请刷新题库列表。本机内容已保留。"
_FIELDS = {"title", "group", "sourceFile", "origin", "questions", "knowledge", "createdAt", "updatedAt", "practiceCount", "bankVersion"}


def _metadata(data: bytes) -> dict:
    try:
        package = json.loads(data.decode("utf-8"))
        if not study_package(package):
            raise ValueError
        bank = package["studySet"]
        title, source = bank["title"], bank["sourceFile"]
        group = bank.get("group")
        questions, knowledge, assets = bank["questions"], bank.get("knowledge", []), package["assets"]
        if (not isinstance(title, str) or not title.strip() or len(title) > 120
                or (group is not None and (not isinstance(group, str) or len(group) > 40))
                or not isinstance(source, str) or len(source) > 512
                or not isinstance(knowledge, list) or not (questions or knowledge)
                or not bank.keys() <= _FIELDS):
            raise ValueError
        for rows in (questions, knowledge, assets):
            ids = [row["id"] for row in rows]
            if any(not isinstance(key, str) or not key.strip() for key in ids) or len(set(ids)) != len(ids):
                raise ValueError
        images = {a["id"] for a in assets}
        for asset in assets:
            prefix, _, payload = asset["dataUrl"].partition(",")
            if (prefix != f"data:{asset['mimeType']};base64" or not base64.b64decode(payload, validate=True)):
                raise ValueError
        kinds = Counter()
        referenced = set()
        for q in questions:
            if (not isinstance(q["type"], str) or len(q["type"]) > 48 or not isinstance(q["stem"], str)
                    or q.keys() & {"userAnswer", "answerWorkspace", "mistakes", "draft", "settings"}):
                raise ValueError
            kinds[q["type"]] += 1
            refs = q.get("figureAssetIds", []) + q.get("explanationFigureAssetIds", [])
            if q.get("visual"):
                refs.append(q["visual"]["assetId"])
            referenced.update(refs)
        if images != referenced:
            raise ValueError
        practice = bank.get("practiceCount", len(questions))
        if type(practice) is not int or not 0 <= practice <= len(questions):
            raise ValueError
        bank_version = bank.get("bankVersion", 1)
        if type(bank_version) is not int or bank_version < 1:
            raise ValueError
        meta = {"title": title, "sourceFile": source, "questionCount": len(questions),
                "practiceCount": practice, "types": [k for k, _ in kinds.most_common()],
                "knowledgeCount": len(knowledge), "imageCount": len(images)}
        if isinstance(group, str) and group.strip():
            meta["group"] = group.strip()
        json.dumps(meta, ensure_ascii=False).encode()
        return meta
    except (KeyError, TypeError, ValueError, RecursionError, AttributeError):
        raise StorageError(422, "题库格式不完整或缺少题图，请检查本机题库。") from None


def _entry(row: tuple) -> dict:
    key, revision, updated, size, metadata = row
    return {"id": key, "revision": revision, "updatedAt": updated, "size": size, **json.loads(metadata)}


def _dispatch(root: Path, owner: str, method: str, key: str, expected: str, data: bytes | None):
    # The public site's persistent volume is common to all browsers. One row per
    # bank, in a separate quota/domain from immutable and optionally shared OBS files.
    path = root / "banks.sqlite3"
    meta = _metadata(data) if data is not None else None
    if method == "GET" and not key and not path.exists():
        return {"items": []}
    root.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=5)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS banks (
            owner TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL, updated INTEGER NOT NULL,
            size INTEGER NOT NULL, metadata TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(owner,id))""")
        query = "SELECT id,revision,updated,size,metadata FROM banks WHERE owner=?"
        if not key:
            return {"items": [_entry(row) for row in db.execute(query + " ORDER BY updated DESC, id", (owner,))]}
        db.execute("BEGIN" if method == "GET" else "BEGIN IMMEDIATE")
        row = db.execute(query + " AND id=?", (owner, key)).fetchone()
        if data is not None:
            revision = hashlib.sha256(data).hexdigest()
            # A PUT whose success response was lost can be repeated safely.
            if row and row[1] == revision:
                return _entry(row)
            if (row[1] if row else "") != expected:
                raise StorageError(409, _CONFLICT)
            count, size = db.execute("SELECT count(*),coalesce(sum(size),0) FROM banks WHERE owner=? AND id!=?",
                                     (owner, key)).fetchone()
            if count >= MAX_ITEMS or size + len(data) > MAX_ACCOUNT_BYTES:
                raise StorageError(413, "账号题库空间已满，请先移除不需要的账号副本。")
            values = (key, revision, time.time_ns() // 1_000_000, len(data), json.dumps(meta))
            db.execute("INSERT OR REPLACE INTO banks VALUES(?,?,?,?,?,?,?)", (owner, *values, data))
            return _entry(values)
        if not row:
            raise StorageError(404, "账号中找不到此题库，请刷新列表。")
        if row[1] != expected:
            raise StorageError(409, _CONFLICT)
        if method == "DELETE":
            db.execute("DELETE FROM banks WHERE owner=? AND id=?", (owner, key))
            return {"removed": True}
        stored = db.execute("SELECT data FROM banks WHERE owner=? AND id=?", (owner, key)).fetchone()[0]
        if len(stored) != row[3] or hashlib.sha256(stored).hexdigest() != expected:
            raise StorageError(502, "题库校验失败，无法返回损坏的内容。")
        return Response(stored, media_type="application/octet-stream",
                        headers={**_HEADERS, "Content-Disposition": "attachment", "ETag": f'"{expected}"'})


async def _read_bank(request: Request) -> bytes:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise StorageError(415, "仅支持整理好的 JSON 题库。")
    data = bytearray()
    async with asyncio.timeout(60):
        async for chunk in request.stream():
            if len(data) + len(chunk) > _MAX_BANK:
                raise StorageError(413, "单个题库不能超过 50 MiB。")
            data.extend(chunk)
    return bytes(data)


def add_bank_routes(router: APIRouter, root: Callable[[], Path], account_owner: Callable[[Request], str]):
    slots = asyncio.Semaphore(3)

    @router.get("/api/study/banks")
    @router.get("/api/study/banks/{bank_id}")
    @router.put("/api/study/banks/{bank_id}")
    @router.delete("/api/study/banks/{bank_id}")
    async def banks(request: Request, bank_id: str = ""):
        try:
            if not visitors.enabled():
                raise StorageError(404, "此站点未开放账号题库。")
            owner = account_owner(request)
            if request.query_params or (bank_id and not re.fullmatch(r"set_[A-Za-z0-9_-]{1,128}", bank_id)):
                raise StorageError(422, "题库标识无效。")
            expected = ""
            if bank_id:
                match = re.fullmatch(r'"([a-f0-9]{64})"', request.headers.get("if-match", ""))
                if match:
                    expected = match[1]
                elif request.method != "PUT" or request.headers.get("if-none-match") != "*":
                    raise StorageError(428, "请刷新题库版本后重试。")
            if slots.locked():
                raise StorageError(429, "同步任务较多，请稍后重试。")
            async with slots:
                data = await _read_bank(request) if request.method == "PUT" else None
                value = await asyncio.to_thread(_dispatch, root(), owner, request.method, bank_id, expected, data)
            return value if isinstance(value, Response) else JSONResponse(value, headers=_HEADERS)
        except StorageError as error:
            raise HTTPException(error.status, str(error), headers=_HEADERS) from None
        except TimeoutError:
            raise HTTPException(408, "同步超时，请重试。", headers=_HEADERS) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "账号题库暂不可用，本机内容已保留。", headers=_HEADERS) from None
