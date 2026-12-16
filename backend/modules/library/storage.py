"""SQLite implementation of the web library. Client paths are labels, never filesystem paths."""
from __future__ import annotations

import base64
import binascii
import codecs
from contextlib import closing
from hashlib import sha256
from pathlib import Path
import re
import sqlite3
import time
from uuid import uuid4

from .svg import passive_svg

MAX_TEXT = 4 << 20
MAX_ASSET = 8 << 20
MAX_TOTAL = 64 << 20
MAX_ROOTS = 32
MAX_ENTRIES = 2048
MAX_VERSIONS = 16384

_TEXT = re.compile(
    r"\.(?:md|mdx|markdown|txt|rst|org|csv|tsv|json|jsonc|yaml|yml|toml|xml|svg|canvas|tex|"
    r"py|js|mjs|cjs|ts|jsx|tsx|vue|html?|css|scss|java|kt|go|rs|rb|c|h|cpp|hpp|cc|cs|swift|sql|sh|r)$", re.I,
)
_MEDIA = {
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
    "webp": "image/webp", "svg": "image/svg+xml", "mp4": "video/mp4", "webm": "video/webm",
    "mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg",
}
_RESERVED = re.compile(r"^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)", re.I)
_INVALID = re.compile(r'[<>:"\\|?*\x00-\x1f\x7f]')
_SCHEMA = """
CREATE TABLE IF NOT EXISTS roots (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS by_owner ON roots(owner);
CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY, root TEXT NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
    path TEXT NOT NULL, kind TEXT NOT NULL, editable INTEGER NOT NULL,
    UNIQUE(root, path)
);
CREATE TABLE IF NOT EXISTS versions (
    revision TEXT PRIMARY KEY, document TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    updated INTEGER NOT NULL, data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS by_document ON versions(document);
"""


class LibraryError(Exception):
    def __init__(self, status: int, message: str):
        self.status = status
        super().__init__(message)


def _path(path: str) -> str:
    parts = path.split("/")
    if (len(path) > 512 or len(parts) > 32 or _INVALID.search(path)
            or any(not s or s.startswith(".") or s.endswith((".", " ")) or _RESERVED.match(s)
                   or len(s.encode()) > 255 for s in parts)):
        raise LibraryError(422, "INVALID_PATH 文件路径无效")
    return path


def _mime(path: str) -> str:
    return _MEDIA.get(path.rpartition(".")[2].lower(), "text/plain" if _TEXT.search(path) else "")


def _text(data: bytes) -> str:
    if len(data) > MAX_TEXT:
        raise LibraryError(413, "TOO_LARGE 文本超过 4 MiB")
    if b"\0" in data:
        raise LibraryError(422, "FORMAT 文件不是可编辑文本")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise LibraryError(422, "FORMAT 文件不是 UTF-8 文本") from None


def _validate_asset(path: str, data: bytes):
    if _mime(path) == "image/svg+xml" and data and not passive_svg(data):
        raise LibraryError(422, "FORMAT 请使用没有脚本、外部引用或动画的静态 SVG 图片")


def _describe(path: str, kind: str) -> dict:
    return {"name": path.rpartition("/")[2], "path": path, "kind": kind,
            "editable": kind == "file" and bool(_TEXT.search(path))}


class Library:
    """One account and one transaction. Resolve every operation via its permitted root."""

    def __init__(self, db: sqlite3.Connection, owner: str):
        self.db, self.owner = db, owner

    def _guards(self, root: str) -> dict[str, str]:
        """Fold each entry into its parent, without loading any file contents."""
        rows = self.db.execute(
            "SELECT e.path, e.id, e.kind, "
            "(SELECT revision FROM versions WHERE document=e.id ORDER BY rowid DESC LIMIT 1) "
            "FROM entries e WHERE e.root=? ORDER BY e.path", (root,),
        )
        hashes = {"": sha256(root.encode())}
        for path, entry_id, kind, revision in rows:
            identity = "\0".join((root, path, entry_id, kind, revision or ""))
            hashes[path] = sha256(identity.encode())
        # Parents sort before descendants. In reverse order each child digest is complete.
        for path in reversed(hashes):
            if path:
                hashes[path.rpartition("/")[0]].update(hashes[path].digest())
        return {path: digest.hexdigest() for path, digest in hashes.items()}

    def _check_guard(self, root: str, path: str, guard: str):
        self._root(root)
        if not guard or guard != self._guards(root).get(path):
            raise LibraryError(409, "STALE_ENTRY 目录内容已变动，请刷新后重新操作")

    def list_roots(self):
        return [{**row, "guard": self._guards(row["id"])[""]} for row in self.db.execute(
            "SELECT id, name FROM roots WHERE owner=? ORDER BY rowid", (self.owner,))]

    def create_root(self, name: str):
        if "/" in name or not name.strip():
            raise LibraryError(422, "INVALID_PATH 文件夹名称无效")
        count = self.db.execute("SELECT COUNT(*) FROM roots WHERE owner=?", (self.owner,)).fetchone()[0]
        if count >= MAX_ROOTS:
            raise LibraryError(409, "LIMIT 已达到根目录数量上限")
        self.db.execute("INSERT INTO roots VALUES(?,?,?)", (uuid4().hex, self.owner, _path(name)))
        return self.list_roots()

    def _root(self, root: str):
        if not self.db.execute("SELECT 1 FROM roots WHERE id=? AND owner=?", (root, self.owner)).fetchone():
            raise LibraryError(404, "UNKNOWN_ROOT 此目录不存在或已移除")

    def delete_root(self, root: str, guard: str = ""):
        self._check_guard(root, "", guard)
        self.db.execute("DELETE FROM roots WHERE id=? AND owner=?", (root, self.owner))
        return self.list_roots()

    def _entry(self, root: str, path: str):
        row = self.db.execute("SELECT * FROM entries WHERE root=? AND path=?", (root, _path(path))).fetchone()
        if not row:
            raise LibraryError(404, "MISSING 文件或目录不存在")
        return row

    def _directory(self, root: str, path: str):
        if path and self._entry(root, path)["kind"] != "directory":
            raise LibraryError(422, "INVALID_PATH 请选择文件夹")

    def list(self, root: str, path: str = ""):
        self._root(root)
        self._directory(root, path)
        guards = self._guards(root)
        rows = self.db.execute("SELECT path,kind FROM entries WHERE root=?", (root,))
        entries = [{**_describe(p, kind), "guard": guards[p]} for p, kind in rows if p.rpartition("/")[0] == path]
        return sorted(entries, key=lambda e: (e["kind"], e["name"].casefold()))

    def _target(self, root: str, path: str):
        self._directory(root, _path(path).rpartition("/")[0])
        if self.db.execute("SELECT 1 FROM entries WHERE root=? AND path=?", (root, path)).fetchone():
            raise LibraryError(409, "EXISTS 已有同名文件")

    def _append(self, doc_id: str, data: bytes) -> str:
        # Include previous revisions and attached media. Never discard old revisions on a failed save.
        count, size = self.db.execute(
            "SELECT COUNT(*), COALESCE(SUM(length(v.data)),0) FROM roots r JOIN entries e ON e.root=r.id "
            "JOIN versions v ON v.document=e.id WHERE r.owner=?", (self.owner,),
        ).fetchone()
        if count >= MAX_VERSIONS or size + len(data) > MAX_TOTAL:
            raise LibraryError(413, "LIMIT 笔记和历史版本已达容量上限，请先导出并清理不需要的文件")
        revision = uuid4().hex
        self.db.execute("INSERT INTO versions VALUES(?,?,?,?)",
                        (revision, doc_id, time.time_ns() // 1_000_000, data))
        return revision

    def _add(self, root: str, path: str, kind: str, data: bytes = b""):
        self._target(root, path)
        count = self.db.execute("SELECT COUNT(*) FROM entries JOIN roots ON root=roots.id WHERE owner=?",
                                (self.owner,)).fetchone()[0]
        if count >= MAX_ENTRIES:
            raise LibraryError(409, "LIMIT 已达到笔记文件数量上限")
        entry = _describe(path, kind)
        doc_id = uuid4().hex
        self.db.execute("INSERT INTO entries VALUES(?,?,?,?,?)", (doc_id, root, path, kind, entry["editable"]))
        if kind == "file":
            self._append(doc_id, data)
        return entry

    def create(self, root: str, path: str, kind: str = "file"):
        self._root(root)
        if kind != "directory" and not (kind == "file" and _TEXT.search(path)):
            raise LibraryError(422, "FORMAT 请输入文本文件名和扩展名")
        return self._add(root, path, kind)

    def import_file(self, root: str, path: str, encoded: str):
        self._root(root)
        if not _mime(path):
            raise LibraryError(422, "FORMAT 不支持此附件类型")
        try:
            data = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise LibraryError(422, "FORMAT 文件编码无效") from None
        if len(data) > MAX_ASSET:
            raise LibraryError(413, "TOO_LARGE 附件超过 8 MiB")
        if _TEXT.search(path):
            _text(data)
        _validate_asset(path, data)
        return self._add(root, path, "file", data)

    def _document(self, root: str, doc_id: str):
        row = self.db.execute("SELECT * FROM entries WHERE root=? AND id=? AND kind='file'",
                              (root, doc_id)).fetchone()
        if not row:
            raise LibraryError(404, "MISSING 文件不存在")
        return row

    def _version(self, entry: sqlite3.Row, revision: str | None = None):
        if entry["kind"] != "file":
            raise LibraryError(422, "FORMAT 请选择文件")
        if revision is None:
            row = self.db.execute("SELECT * FROM versions WHERE document=? ORDER BY rowid DESC LIMIT 1",
                                  (entry["id"],)).fetchone()
        else:
            row = self.db.execute("SELECT * FROM versions WHERE document=? AND revision=?",
                                  (entry["id"], revision)).fetchone()
        if not row:
            raise LibraryError(404, "MISSING 找不到对应版本")
        return row

    def _snapshot(self, entry: sqlite3.Row, version: sqlite3.Row):
        if not entry["editable"]:
            raise LibraryError(422, "FORMAT 仅支持编辑文本文件")
        return {"rootId": entry["root"], "documentId": entry["id"], "path": entry["path"],
                "revision": version["revision"], "text": _text(version["data"])}

    def read(self, root: str, path: str):
        self._root(root)
        entry = self._entry(root, path)
        return self._snapshot(entry, self._version(entry))

    def read_by_id(self, root: str, doc_id: str, revision: str | None = None):
        self._root(root)
        entry = self._document(root, doc_id)
        return self._snapshot(entry, self._version(entry, revision))

    def history(self, root: str, doc_id: str):
        self._root(root)
        self._document(root, doc_id)
        return [dict(row) for row in self.db.execute(
            "SELECT revision,updated AS updatedAt,length(data) AS size FROM versions "
            "WHERE document=? ORDER BY rowid DESC", (doc_id,))]

    def read_asset(self, root: str, path: str):
        self._root(root)
        entry = self._entry(root, path)
        version = self._version(entry)
        _validate_asset(path, version["data"])
        return {"assetId": entry["id"], "path": path, "revision": version["revision"], "mime": _mime(path),
                "base64": base64.b64encode(version["data"]).decode("ascii")}

    def save(self, root: str, path: str, text: str, expected: str):
        self._root(root)
        entry = self._entry(root, path)
        prev = self._version(entry)
        if prev["revision"] != expected:
            raise LibraryError(409, "CONFLICT 文件已变更，请保留草稿后重新打开")
        before = self._snapshot(entry, prev)
        if "\r\n" in before["text"] and not re.search(r"(?<!\r)\n", before["text"]):
            text = re.sub(r"\r?\n", "\r\n", text)
        data = (codecs.BOM_UTF8 if prev["data"].startswith(codecs.BOM_UTF8) else b"") + text.encode()
        if data == prev["data"]:
            return before
        _text(data)
        _validate_asset(path, data)
        return {**before, "text": text, "revision": self._append(entry["id"], data)}

    def copy(self, root: str, source: str, target: str, guard: str = ""):
        self._check_guard(root, source, guard)
        entry = self._entry(root, source)
        if _mime(target) != _mime(source):
            raise LibraryError(422, "FORMAT 请保留文件类型")
        return self._add(root, target, "file", self._version(entry)["data"])

    def move(self, root: str, source: str, target: str, guard: str = ""):
        self._check_guard(root, source, guard)
        entry = self._entry(root, source)
        if target.startswith(source + "/"):
            raise LibraryError(422, "INVALID_PATH 不能移动到子目录")
        if entry["kind"] == "file" and _mime(target) != _mime(source):
            raise LibraryError(422, "FORMAT 请保留文件类型")
        self._target(root, target)
        # pathlib/LIKE would give special semantics to valid characters in a user-chosen folder.
        rows = self.db.execute("SELECT id,path FROM entries WHERE root=?", (root,))
        updates = [(_path(target + path[len(source):]), doc_id, root) for doc_id, path in rows
                   if path == source or path.startswith(source + "/")]
        self.db.executemany("UPDATE entries SET path=? WHERE id=? AND root=?", updates)
        return _describe(target, entry["kind"])

    def trash(self, root: str, path: str, guard: str = ""):
        self._check_guard(root, path, guard)
        self._entry(root, path)
        self.db.execute("DELETE FROM entries WHERE root=? AND (path=? OR substr(path,1,?)=?)",
                        (root, path, len(path) + 1, path + "/"))
        return True

    def search(self, query: str, root: str | None = None):
        if root is not None:
            self._root(root)
        if not query.strip() or len(query) > 256:
            raise LibraryError(422, "INVALID 请输入 1 到 256 字的搜索内容")
        term = query.strip().lower()
        rows = self.db.execute(
            "SELECT r.id AS rootId, r.name AS rootName, e.id AS documentId, e.path, v.revision, v.data "
            "FROM roots r JOIN entries e ON e.root=r.id "
            "JOIN versions v ON v.rowid=(SELECT rowid FROM versions WHERE document=e.id ORDER BY rowid DESC LIMIT 1) "
            "WHERE r.owner=? AND (? IS NULL OR r.id=?) AND e.editable=1",
            (self.owner, root, root),
        )
        hits = []
        for row in rows:
            text = _text(row["data"])
            index = text.lower().find(term)
            if index < 0 and term not in row["path"].lower():
                continue
            start = max(index - 32, 0)
            hits.append({**{key: row[key] for key in row.keys() if key != "data"},
                         "excerpt": text[start:start + 160].strip()})
            if len(hits) == 100:
                break
        return hits


# Explicit allowlist. Never resolve a client-supplied method with getattr().
OPERATIONS = {
    "listRoots": Library.list_roots, "pickRoots": Library.create_root, "forgetRoot": Library.delete_root,
    "list": Library.list, "create": Library.create, "importFile": Library.import_file, "read": Library.read,
    "readById": Library.read_by_id, "history": Library.history, "readAsset": Library.read_asset,
    "save": Library.save, "copy": Library.copy, "move": Library.move, "trash": Library.trash, "search": Library.search,
}
_READ_ONLY = {"listRoots", "list", "read", "readById", "history", "readAsset", "search"}


def execute(path: Path, owner: str, operation: str, args: list[str]):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=5.0)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.executescript(_SCHEMA)
        # Check the version and quota under the same write lock as the mutation.
        with db:
            db.execute("BEGIN" if operation in _READ_ONLY else "BEGIN IMMEDIATE")
            return OPERATIONS[operation](Library(db, owner), *args)
