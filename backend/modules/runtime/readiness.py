"""Whether the service can actually work, not just whether it answers: GET /api/health?deep=1.

The plain health check only says the process is up, so a full or read-only data volume, a COS mount
that dropped, or an ffmpeg that no longer runs passed it and a deployment counted as healthy. These
checks do one small real thing each: write and remove a file in the data directory, list the archive
directory when one is set (a COS mount: no writes to the bucket every 30 s), write to the sessions database and roll it back, run ffmpeg and
ffprobe. The container's HEALTHCHECK and deploy/linyi/receive.sh use them; the answer names each check
and whether it passed, never a path.
"""
from __future__ import annotations

import os
import sqlite3
import subprocess
import uuid
from collections.abc import Callable
from pathlib import Path

TIMEOUT = 5  # seconds for each of ffmpeg / ffprobe / the database lock


def writable(folder: Path) -> str:
    """'' when a file can be written and removed in `folder`, else the reason (no path in it)."""
    probe = folder / f".health-{uuid.uuid4().hex[:8]}"
    try:
        probe.write_bytes(b"ok")
        probe.unlink()
        return ""
    except OSError as exc:
        return exc.strerror or type(exc).__name__


def mounted(folder: Path) -> str:
    """The COS archive (a cosfs mount): listed and writable, without writing to the bucket every 30 s.
    A dropped FUSE mount fails the listing ("Transport endpoint is not connected")."""
    try:
        next(os.scandir(folder), None)
    except OSError as exc:
        return exc.strerror or type(exc).__name__
    return "" if os.access(folder, os.W_OK) else "read-only"


def database(path: Path) -> str:
    """A real write, rolled back: the database file can be written right now. (Taking the write lock alone
    succeeds on a read-only file; rewriting user_version with its own value does not.)"""
    try:
        db = sqlite3.connect(path, timeout=TIMEOUT, isolation_level=None)
        try:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            db.execute("BEGIN IMMEDIATE")
            db.execute(f"PRAGMA user_version = {int(version)}")
            db.execute("ROLLBACK")
        finally:
            db.close()
        return ""
    except sqlite3.Error as exc:
        return str(exc)[:80]


def runs(tool: str) -> str:
    from modules.runtime.subproc import no_window_kwargs

    try:
        done = subprocess.run([tool, "-version"], capture_output=True, timeout=TIMEOUT, **no_window_kwargs())
        return "" if done.returncode == 0 else f"exit {done.returncode}"
    except FileNotFoundError:
        return "not installed"
    except subprocess.TimeoutExpired:
        return f"no answer in {TIMEOUT} s"


def check(data_root: Path, db_path: Path, archive: Path | None, *, run: Callable[[str], str] | None = None) -> dict:
    """{ok, checks: {name: {ok, error?}}}; ok only when every check passed."""
    run = run or runs
    found = {"data": writable(data_root), "database": database(db_path),
             **({"archive": mounted(archive)} if archive else {}),
             "ffmpeg": run("ffmpeg"), "ffprobe": run("ffprobe")}
    from modules.storage import rds
    if rds.enabled():
        found["rds"] = rds.probe()
    checks = {name: {"ok": not error, **({"error": error} if error else {})} for name, error in found.items()}
    return {"ok": all(c["ok"] for c in checks.values()), "checks": checks}
