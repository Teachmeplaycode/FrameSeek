"""Per-owner incremental learning event log for cross-device study continuity (S2-1)."""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import time
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from modules.accounts import visitors

from .base import StorageError

_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_MAX_BODY_BYTES = 512 << 10
_MAX_BATCH_EVENTS = 200
_MAX_EVENT_PAYLOAD_BYTES = 16384
_MAX_OWNER_EVENTS = 20_000
_MAX_OWNER_BYTES = 16 << 20
_DEFAULT_LIMIT = 200
_MAX_LIMIT = 500

_EVENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,96}$")
_BANK_ID_RE = re.compile(r"^set_[A-Za-z0-9_-]{1,128}$")
_ENTITY_ID_RE = re.compile(r"^[A-Za-z0-9_:-]{1,128}$")

_VALID_KINDS = frozenset({"attempt", "self_assess", "correction", "mistake_meta", "recall_rating"})
_VALID_STATUSES = frozenset({"correct", "partial", "wrong", "review"})
_VALID_SELF_ASSESS = frozenset({"correct", "partial", "wrong", "review"})
_VALID_REASONS = frozenset({"concept", "memory", "reading", "calculation", "careless"})
_VALID_RATINGS = frozenset({"again", "hard", "good", "easy"})
_VALID_ORIGINS = frozenset({"authoritative", "source_variant", "ai_generated", "user_original"})

_ALLOWED_EVENT_KEYS = frozenset({"eventId", "studySetId", "questionId", "contentVersion", "kind", "at", "payload"})


def _validate_user_answer(value: Any) -> str | list[str]:
    if isinstance(value, str):
        if len(value) > 1000:
            raise StorageError(422, "作答快照过长。")
        return value
    if isinstance(value, list) and len(value) <= 20 and all(isinstance(item, str) and len(item) <= 300 for item in value):
        return value
    raise StorageError(422, "作答快照格式无效。")


def _validate_payload(kind: str, payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise StorageError(422, "学习事件内容格式无效。")
    cleaned: dict[str, Any] = {}
    if kind == "attempt":
        allowed = {"attemptId", "status", "score", "userAnswer", "derivedFrom", "originKind", "deferred", "hintsUsed", "codeTested"}
        if not set(payload) <= allowed:
            raise StorageError(422, "作答事件包含不支持的字段。")
        status = payload.get("status")
        score = payload.get("score")
        if status not in _VALID_STATUSES:
            raise StorageError(422, "作答状态无效。")
        if isinstance(score, bool) or not isinstance(score, (int, float)) or not (0.0 <= float(score) <= 1.0):
            raise StorageError(422, "作答分值无效。")
        cleaned["status"] = status
        cleaned["score"] = round(float(score), 4)
        if "attemptId" in payload and payload["attemptId"] is not None:
            aid = payload["attemptId"]
            if not isinstance(aid, str) or not _ENTITY_ID_RE.fullmatch(aid):
                raise StorageError(422, "作答轮次标识无效。")
            cleaned["attemptId"] = aid
        if "userAnswer" in payload and payload["userAnswer"] is not None:
            cleaned["userAnswer"] = _validate_user_answer(payload["userAnswer"])
        if "derivedFrom" in payload and payload["derivedFrom"] is not None:
            df = payload["derivedFrom"]
            if not isinstance(df, str) or not _ENTITY_ID_RE.fullmatch(df):
                raise StorageError(422, "关联母题标识无效。")
            cleaned["derivedFrom"] = df
        if "originKind" in payload and payload["originKind"] is not None:
            ok = payload["originKind"]
            if ok not in _VALID_ORIGINS:
                raise StorageError(422, "题目来源类型无效。")
            cleaned["originKind"] = ok
        if "deferred" in payload:
            if type(payload["deferred"]) is not bool:
                raise StorageError(422, "待复习标记无效。")
            if payload["deferred"]:
                cleaned["deferred"] = True
        if "hintsUsed" in payload and payload["hintsUsed"] is not None:
            hints = payload["hintsUsed"]
            if type(hints) is not int or not (0 <= hints <= 20):
                raise StorageError(422, "提示次数无效。")
            if hints > 0:
                cleaned["hintsUsed"] = hints
        if "codeTested" in payload:
            if type(payload["codeTested"]) is not bool:
                raise StorageError(422, "编程测试标记无效。")
            if payload["codeTested"]:
                cleaned["codeTested"] = True
    elif kind == "self_assess":
        allowed = {"attemptId", "status", "score", "derivedFrom", "originKind"}
        if not set(payload) <= allowed:
            raise StorageError(422, "自评事件包含不支持的字段。")
        status = payload.get("status")
        score = payload.get("score")
        if status not in _VALID_SELF_ASSESS:
            raise StorageError(422, "自评状态无效。")
        if isinstance(score, bool) or not isinstance(score, (int, float)) or not (0.0 <= float(score) <= 1.0):
            raise StorageError(422, "自评分值无效。")
        cleaned["status"] = status
        cleaned["score"] = round(float(score), 4)
        if "attemptId" in payload and payload["attemptId"] is not None:
            aid = payload["attemptId"]
            if not isinstance(aid, str) or not _ENTITY_ID_RE.fullmatch(aid):
                raise StorageError(422, "作答轮次标识无效。")
            cleaned["attemptId"] = aid
        if "derivedFrom" in payload and payload["derivedFrom"] is not None:
            df = payload["derivedFrom"]
            if not isinstance(df, str) or not _ENTITY_ID_RE.fullmatch(df):
                raise StorageError(422, "关联母题标识无效。")
            cleaned["derivedFrom"] = df
        if "originKind" in payload and payload["originKind"] is not None:
            ok = payload["originKind"]
            if ok not in _VALID_ORIGINS:
                raise StorageError(422, "题目来源类型无效。")
            cleaned["originKind"] = ok
    elif kind == "correction":
        allowed = {"answer", "explanation", "answerChanged", "regradedAttempts", "answerCorrected"}
        if not set(payload) <= allowed:
            raise StorageError(422, "纠错事件包含不支持的字段。")
        answer = payload.get("answer")
        if not isinstance(answer, str) or not answer.strip() or len(answer) > 2000:
            raise StorageError(422, "更正答案无效或过长。")
        cleaned["answer"] = answer.strip()
        if "explanation" in payload and payload["explanation"] is not None:
            expl = payload["explanation"]
            if not isinstance(expl, str) or len(expl) > 4000:
                raise StorageError(422, "更正解析无效或过长。")
            cleaned["explanation"] = expl.strip()
        if "answerChanged" in payload:
            if type(payload["answerChanged"]) is not bool:
                raise StorageError(422, "答案变更标记无效。")
            cleaned["answerChanged"] = payload["answerChanged"]
        if "answerCorrected" in payload:
            if type(payload["answerCorrected"]) is not bool:
                raise StorageError(422, "纠错标记无效。")
            if payload["answerCorrected"]:
                cleaned["answerCorrected"] = True
        if "regradedAttempts" in payload and payload["regradedAttempts"] is not None:
            regraded = payload["regradedAttempts"]
            if not isinstance(regraded, list) or len(regraded) > 50:
                raise StorageError(422, "重判结果列表无效。")
            cleaned_regraded: list[dict[str, Any]] = []
            for entry in regraded:
                if not isinstance(entry, dict) or not set(entry) <= {"attemptId", "status", "score", "scoreProtected"}:
                    raise StorageError(422, "重判条目格式无效。")
                aid = entry.get("attemptId")
                st = entry.get("status")
                sc = entry.get("score")
                if not isinstance(aid, str) or not _ENTITY_ID_RE.fullmatch(aid):
                    raise StorageError(422, "重判作答轮次标识无效。")
                if st not in _VALID_STATUSES:
                    raise StorageError(422, "重判状态无效。")
                if isinstance(sc, bool) or not isinstance(sc, (int, float)) or not (0.0 <= float(sc) <= 1.0):
                    raise StorageError(422, "重判分值无效。")
                item: dict[str, Any] = {"attemptId": aid, "status": st, "score": round(float(sc), 4)}
                if "scoreProtected" in entry:
                    if type(entry["scoreProtected"]) is not bool:
                        raise StorageError(422, "重判保护标记无效。")
                    if entry["scoreProtected"]:
                        item["scoreProtected"] = True
                cleaned_regraded.append(item)
            if cleaned_regraded:
                cleaned["regradedAttempts"] = cleaned_regraded
    elif kind == "mistake_meta":
        allowed = {"reason", "note", "resolved", "removed"}
        if not set(payload) <= allowed or not payload:
            raise StorageError(422, "错题标注事件字段无效。")
        if "reason" in payload:
            reason = payload["reason"]
            if reason is not None and reason not in _VALID_REASONS:
                raise StorageError(422, "错因标签无效。")
            cleaned["reason"] = reason
        if "note" in payload:
            note = payload["note"]
            if not isinstance(note, str) or len(note) > 2000:
                raise StorageError(422, "错题笔记无效或过长。")
            cleaned["note"] = note
        if "resolved" in payload:
            if type(payload["resolved"]) is not bool:
                raise StorageError(422, "掌握状态标记无效。")
            cleaned["resolved"] = payload["resolved"]
        if "removed" in payload:
            if type(payload["removed"]) is not bool:
                raise StorageError(422, "移除标记无效。")
            cleaned["removed"] = payload["removed"]
    elif kind == "recall_rating":
        allowed = {"knowledgeId", "rating"}
        if not set(payload) <= allowed:
            raise StorageError(422, "背诵评分事件字段无效。")
        kid = payload.get("knowledgeId")
        rating = payload.get("rating")
        if not isinstance(kid, str) or not _ENTITY_ID_RE.fullmatch(kid):
            raise StorageError(422, "知识点标识无效。")
        if rating not in _VALID_RATINGS:
            raise StorageError(422, "背诵评分无效。")
        cleaned["knowledgeId"] = kid
        cleaned["rating"] = rating

    raw = json.dumps(cleaned, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > _MAX_EVENT_PAYLOAD_BYTES:
        raise StorageError(413, "单条学习事件过大。")
    return cleaned


def _validate_event(item: Any) -> tuple[str, str, str, int, str, int, str]:
    if not isinstance(item, dict) or not set(item) <= _ALLOWED_EVENT_KEYS:
        raise StorageError(422, "学习事件格式无效。")
    event_id = item.get("eventId")
    study_set_id = item.get("studySetId")
    question_id = item.get("questionId")
    content_version = item.get("contentVersion", 1)
    kind = item.get("kind")
    at = item.get("at")
    if not isinstance(event_id, str) or not _EVENT_ID_RE.fullmatch(event_id):
        raise StorageError(422, "学习事件 ID 无效。")
    if not isinstance(study_set_id, str) or not _BANK_ID_RE.fullmatch(study_set_id):
        raise StorageError(422, "题库标识无效。")
    if not isinstance(question_id, str) or not _ENTITY_ID_RE.fullmatch(question_id):
        raise StorageError(422, "题目或知识点标识无效。")
    if type(content_version) is not int or not (1 <= content_version <= 10_000):
        raise StorageError(422, "题目版本号无效。")
    if kind not in _VALID_KINDS:
        raise StorageError(422, "学习事件类型不受支持。")
    now_ms = time.time_ns() // 1_000_000
    if type(at) is not int or at < 0 or at > now_ms + 86_400_000:
        raise StorageError(422, "学习事件时间戳无效。")
    cleaned_payload = _validate_payload(kind, item.get("payload"))
    encoded_payload = json.dumps(cleaned_payload, ensure_ascii=False, separators=(",", ":"))
    return (event_id, study_set_id, question_id, content_version, kind, at, encoded_payload)


def _init_db(db: sqlite3.Connection) -> None:
    db.execute("""CREATE TABLE IF NOT EXISTS learning_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        event_id TEXT NOT NULL,
        study_set_id TEXT NOT NULL,
        question_id TEXT NOT NULL,
        content_version INTEGER NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE(owner, event_id)
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS idx_le_owner_seq ON learning_events(owner, seq)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_le_owner_bank_seq ON learning_events(owner, study_set_id, seq)")


def _list_events(root: Path, owner: str, *, since: int, limit: int, study_set_id: str) -> dict[str, Any]:
    path = root / "learning_events.sqlite3"
    if not path.exists():
        return {"items": [], "nextCursor": since, "hasMore": False}
    with closing(sqlite3.connect(path, timeout=5)) as db:
        _init_db(db)
        params: list[Any] = [owner, since]
        where = "WHERE owner=? AND seq>?"
        if study_set_id:
            where += " AND study_set_id=?"
            params.append(study_set_id)
        params.append(limit + 1)
        rows = db.execute(
            f"SELECT seq,event_id,study_set_id,question_id,content_version,kind,at,payload "
            f"FROM learning_events {where} ORDER BY seq ASC LIMIT ?",
            params,
        ).fetchall()
    has_more = len(rows) > limit
    page = rows[:limit]
    items = [
        {
            "seq": seq,
            "eventId": event_id,
            "studySetId": bank_id,
            "questionId": q_id,
            "contentVersion": ver,
            "kind": kind,
            "at": at,
            "payload": json.loads(payload),
        }
        for seq, event_id, bank_id, q_id, ver, kind, at, payload in page
    ]
    next_cursor = page[-1][0] if page else since
    return {"items": items, "nextCursor": next_cursor, "hasMore": has_more}


def _append_events(root: Path, owner: str, raw_events: list[Any]) -> dict[str, Any]:
    if not isinstance(raw_events, list) or len(raw_events) > _MAX_BATCH_EVENTS:
        raise StorageError(422, f"单次最多同步 {_MAX_BATCH_EVENTS} 条学习事件。")
    validated = [_validate_event(item) for item in raw_events]
    root.mkdir(parents=True, exist_ok=True)
    path = root / "learning_events.sqlite3"
    with closing(sqlite3.connect(path, timeout=5)) as db, db:
        _init_db(db)
        db.execute("BEGIN IMMEDIATE")
        count, total_bytes = db.execute(
            "SELECT count(*), coalesce(sum(length(CAST(payload AS BLOB))), 0) FROM learning_events WHERE owner=?",
            (owner,),
        ).fetchone()
        accepted = 0
        duplicates = 0
        added_bytes = 0
        for row in validated:
            existing = db.execute(
                "SELECT 1 FROM learning_events WHERE owner=? AND event_id=?",
                (owner, row[0]),
            ).fetchone()
            if existing is not None:
                duplicates += 1
                continue
            row_bytes = len(row[6].encode("utf-8"))
            if count + accepted + 1 > _MAX_OWNER_EVENTS or total_bytes + added_bytes + row_bytes > _MAX_OWNER_BYTES:
                raise StorageError(413, "账号学习记录空间已满。")
            db.execute(
                "INSERT INTO learning_events(owner,event_id,study_set_id,question_id,content_version,kind,at,payload) "
                "VALUES(?,?,?,?,?,?,?,?)",
                (owner, *row),
            )
            accepted += 1
            added_bytes += row_bytes
        cursor = db.execute(
            "SELECT coalesce(max(seq), 0) FROM learning_events WHERE owner=?",
            (owner,),
        ).fetchone()[0]
    return {"accepted": accepted, "duplicates": duplicates, "cursor": cursor}


async def _read_json_body(request: Request) -> dict[str, Any]:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise StorageError(415, "仅支持 JSON 格式的学习事件。")
    data = bytearray()
    async with asyncio.timeout(30):
        async for chunk in request.stream():
            if len(data) + len(chunk) > _MAX_BODY_BYTES:
                raise StorageError(413, "学习事件批次过大。")
            data.extend(chunk)
    try:
        parsed = json.loads(data.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise StorageError(422, "学习事件 JSON 格式无效。") from None
    if not isinstance(parsed, dict) or set(parsed) != {"events"}:
        raise StorageError(422, "请提供有效的 events 列表。")
    return parsed


def add_learning_event_routes(router: APIRouter, root: Callable[[], Path], account_owner: Callable[[Request], str]):
    slots = asyncio.Semaphore(4)

    @router.get("/api/study/learning-events")
    async def list_learning_events(request: Request):
        try:
            if not visitors.enabled():
                raise StorageError(404, "此站点未开放账号学习同步。")
            owner = account_owner(request)
            params = request.query_params
            if not set(params.keys()) <= {"since", "limit", "study_set_id"}:
                raise StorageError(422, "查询参数无效。")
            try:
                since = int(params.get("since", "0"))
                limit = int(params.get("limit", str(_DEFAULT_LIMIT)))
            except ValueError:
                raise StorageError(422, "游标或分页参数无效。") from None
            if since < 0 or not (1 <= limit <= _MAX_LIMIT):
                raise StorageError(422, "游标或分页参数超出范围。")
            study_set_id = params.get("study_set_id", "").strip()
            if study_set_id and not _BANK_ID_RE.fullmatch(study_set_id):
                raise StorageError(422, "题库标识无效。")
            async with slots:
                result = await asyncio.to_thread(
                    _list_events, root(), owner, since=since, limit=limit, study_set_id=study_set_id,
                )
            return JSONResponse(result, headers=_HEADERS)
        except StorageError as exc:
            return JSONResponse({"detail": str(exc)}, status_code=exc.status, headers=_HEADERS)

    @router.post("/api/study/learning-events")
    async def append_learning_events(request: Request):
        try:
            if not visitors.enabled():
                raise StorageError(404, "此站点未开放账号学习同步。")
            owner = account_owner(request)
            if request.query_params:
                raise StorageError(422, "不支持额外的查询参数。")
            body = await _read_json_body(request)
            async with slots:
                result = await asyncio.to_thread(_append_events, root(), owner, body["events"])
            return JSONResponse(result, headers=_HEADERS)
        except StorageError as exc:
            return JSONResponse({"detail": str(exc)}, status_code=exc.status, headers=_HEADERS)
