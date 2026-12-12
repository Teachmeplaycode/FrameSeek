"""Local import checkpoints. Only normalized results and hashes survive a restart."""
from __future__ import annotations

import asyncio
import hashlib
import json

import httpx
from fastapi import HTTPException


def digest(content):
    if not isinstance(content, bytes):
        content = json.dumps(content, ensure_ascii=False, sort_keys=True).encode()
    return hashlib.sha256(content).hexdigest()


def failure_kind(error):
    if isinstance(error, (httpx.TimeoutException, TimeoutError)):
        return "timeout"
    if isinstance(error, (FileNotFoundError,)):
        return "missing_source"
    if isinstance(error, httpx.HTTPError):
        return "transport"
    if isinstance(error, ValueError):
        return "model_output"
    return "processing_error"


def resumable(job):
    return bool(job.get("fileImport") and job.get("attempt", 1) < 4 and
                (job["status"] in ("failed", "cancelled") or
                 (job["status"] == "complete" and job.get("incompleteBatches"))))


class ImportProgress:
    def __init__(self, connect):
        self.connect = connect
        with connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS import_batches (
                job_id TEXT, position INTEGER, digest TEXT, result TEXT,
                PRIMARY KEY (job_id, position))""")
            db.execute("DELETE FROM import_batches WHERE job_id NOT IN (SELECT id FROM ai_imports)")

    def read(self, job, position, text):
        with self.connect() as db:
            entry = db.execute("SELECT result FROM import_batches WHERE job_id=? AND position=? AND digest=?",
                               (job["id"], position, digest(text))).fetchone()
        return json.loads(entry[0]) if entry else None

    def save(self, job, position, text, batch):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if not self.current(db, job):
                raise asyncio.CancelledError
            db.execute("INSERT OR REPLACE INTO import_batches VALUES(?, ?, ?, ?)",
                       (job["id"], position, digest(text), json.dumps(batch, ensure_ascii=False)))

    @staticmethod
    def current(db, job):
        row = db.execute("SELECT value FROM ai_imports WHERE id=?", (job["id"],)).fetchone()
        return not row or json.loads(row[0]).get("attempt", 1) == job.get("attempt", 1)

    def restart(self, job, content):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if not self.current(db, job):
                raise HTTPException(409, "该任务已被另一请求恢复，请刷新进度")
            if not resumable(job) or digest(content) != job.get("sourceDigest"):
                raise HTTPException(409, "任务不支持恢复、已达到重试上限，或所选文件不是原件")
            job.update(attempt=job["attempt"] + 1, status="processing", stage="正在恢复未完成的批次",
                       canResume=False, error="", errorKind="", incompleteBatches=[])
            job.pop("result", None)
            db.execute("UPDATE ai_imports SET value=? WHERE id=?", (json.dumps(job), job["id"]))
