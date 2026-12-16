"""Local snapshots and a device-side catalogue of successful cloud uploads."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
import sqlite3

from .base import Item, MAX_ACCOUNT_BYTES, MAX_ITEMS, StorageError


class LocalStorage:
    def __init__(self, directory: Path):
        self.path = directory / "snapshots.sqlite3"

    @contextmanager
    def connection(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=5)
        try:
            with db:
                db.execute("""CREATE TABLE IF NOT EXISTS snapshots (
                    owner TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
                    sha256 TEXT NOT NULL, created INTEGER NOT NULL, mode TEXT NOT NULL, target TEXT NOT NULL, data BLOB NOT NULL,
                    PRIMARY KEY(owner, id))""")
                yield db
        finally:
            db.close()

    def list(self, owner: str) -> list[Item]:
        if not self.path.exists():
            return []
        with self.connection() as db:
            query = "SELECT id,name,size,sha256,created,mode,target FROM snapshots WHERE owner=? ORDER BY created DESC"
            return [Item(*row) for row in db.execute(query, (owner,))]

    def get(self, owner: str, item_id: str) -> Item:
        with self.connection() as db:
            query = "SELECT id,name,size,sha256,created,mode,target FROM snapshots WHERE owner=? AND id=?"
            row = db.execute(query, (owner, item_id)).fetchone()
            if not row:
                raise StorageError(404, "找不到这个文件。")
            return Item(*row)

    def upload(self, owner: str, item: Item, data: bytes) -> Item:
        item.verify(data)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            count, total = db.execute("SELECT count(*),coalesce(sum(size),0) FROM snapshots WHERE owner=?",
                                      (owner,)).fetchone()
            if count >= MAX_ITEMS or total + item.size > MAX_ACCOUNT_BYTES:
                raise StorageError(413, "本账号的同步空间已满，请先移除旧快照。")
            db.execute("INSERT INTO snapshots VALUES(?,?,?,?,?,?,?,?,?)",
                       (owner, item.id, item.name, item.size, item.sha256, item.created, "local", "", data))
        return item

    def mark_synced(self, owner: str, item: Item) -> Item:
        with self.connection() as db:
            db.execute("UPDATE snapshots SET mode='obs', target=? WHERE owner=? AND id=?",
                       (item.target, owner, item.id))
        return item

    def download(self, owner: str, item: Item) -> bytes:
        with self.connection() as db:
            row = db.execute("SELECT data FROM snapshots WHERE owner=? AND id=?", (owner, item.id)).fetchone()
            if not row:
                raise StorageError(404, "找不到这个文件。")
            item.verify(row[0])
            return row[0]

    def remove(self, owner: str, item: Item):
        with self.connection() as db:
            db.execute("DELETE FROM snapshots WHERE owner=? AND id=?", (owner, item.id))
