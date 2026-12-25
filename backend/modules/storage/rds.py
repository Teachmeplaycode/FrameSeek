"""PostgreSQL snapshot catalogue. Payloads stay on EVS and, by consent, OBS."""
from contextlib import contextmanager
import os
from pathlib import Path

from .base import Item, MAX_ACCOUNT_BYTES, MAX_ITEMS, StorageError, valid_id

_COLUMNS = "id,name,size,sha256,created,mode,target"


@contextmanager
def connection():
    # Deployment supplies a read-only libpq service file (or server-only DSN), never a browser setting.
    try:
        import psycopg
    except ImportError:
        raise StorageError(503, "缺少云数据库驱动。") from None
    dsn = os.environ.get("FRAMESEEK_PG_DSN", "").strip()
    service = os.environ.get("FRAMESEEK_PG_SERVICE", "frameseek").strip() or "frameseek"
    kwargs = {"connect_timeout": 4, "options": "-c statement_timeout=5000 -c lock_timeout=3000"}
    try:
        ctx = psycopg.connect(dsn, **kwargs) if dsn else psycopg.connect(service=service, **kwargs)
        with ctx as db:
            yield db
    except psycopg.Error:
        raise StorageError(503, "云端备份清单暂不可用。") from None


def enabled():
    return os.environ.get("FRAMESEEK_CATALOG", "").strip().lower() in ("postgres", "rds")


def probe():
    try:
        with connection() as db:
            db.execute("SELECT id FROM frameseek.snapshots LIMIT 0")
        return ""
    except StorageError as exc:
        return str(exc)


class RdsStorage:
    def __init__(self, directory: Path):
        self.root = directory / "rds-copies"

    def _path(self, owner, item_id):
        if not valid_id(owner) or not valid_id(item_id):
            raise StorageError(422, "文件标识无效。")
        return self.root / owner / item_id

    def list(self, owner):
        with connection() as db:
            rows = db.execute(f"SELECT {_COLUMNS} FROM frameseek.snapshots "
                              "WHERE owner=%s ORDER BY created DESC,id", (owner,))
            return [Item(*row) for row in rows]

    def get(self, owner, item_id):
        with connection() as db:
            row = db.execute(f"SELECT {_COLUMNS} FROM frameseek.snapshots "
                             "WHERE owner=%s AND id=%s", (owner, item_id)).fetchone()
            if not row:
                raise StorageError(404, "找不到这个文件。")
            return Item(*row)

    def upload(self, owner, item, data):
        item.verify(data)
        path = self._path(owner, item.id)
        with connection() as db:
            # Serialize quota decisions per account, even across API workers.
            db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", (owner,))
            count, size = db.execute("SELECT count(*),coalesce(sum(size),0) "
                                     "FROM frameseek.snapshots WHERE owner=%s", (owner,)).fetchone()
            if count >= MAX_ITEMS or size + item.size > MAX_ACCOUNT_BYTES:
                raise StorageError(413, "本账号的同步空间已满，请先移除旧快照。")
            db.execute("INSERT INTO frameseek.snapshots(owner,id,name,size,sha256,created) "
                       "VALUES (%s,%s,%s,%s,%s,%s)",
                       (owner, item.id, item.name, item.size, item.sha256, item.created))
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            try:
                out = path.open("xb")
            except FileExistsError:
                # A transaction may have rolled back after fsync. The new
                # INSERT holds the owner lock and proves the key was free.
                # Never overwrite or adopt an unrelated file on retry.
                if path.is_symlink() or not path.is_file() or path.stat().st_size != item.size:
                    raise StorageError(409, "已有的站点副本不匹配。") from None
                item.verify(path.read_bytes())
            else:
                try:
                    with out:
                        out.write(data)
                        out.flush()
                        os.fsync(out.fileno())
                except OSError:
                    path.unlink(missing_ok=True)
                    raise
        return item

    def mark_synced(self, owner, item):
        with connection() as db:
            result = db.execute("UPDATE frameseek.snapshots SET mode='obs',target=%s "
                                "WHERE owner=%s AND id=%s", (item.target, owner, item.id))
            if result.rowcount != 1:
                raise StorageError(409, "备份已被移除。")
        return item

    def download(self, owner, item):
        try:
            data = self._path(owner, item.id).read_bytes()
        except FileNotFoundError:
            raise StorageError(404, "找不到站点副本。") from None
        item.verify(data)
        return data

    def remove(self, owner, item):
        path = self._path(owner, item.id)
        with connection() as db:
            db.execute("DELETE FROM frameseek.snapshots WHERE owner=%s AND id=%s", (owner, item.id))
        path.unlink(missing_ok=True)
