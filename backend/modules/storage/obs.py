"""Huawei OBS REST V2, virtual-host addressing, private bucket, no redirects.

Only opaque object keys leave this adapter. OBS query signatures contain
the access key ID, so browsers receive an encrypted capability instead.
"""
from __future__ import annotations

from base64 import b64encode, urlsafe_b64encode
from dataclasses import dataclass, field, replace
from email.utils import formatdate
from hashlib import md5, sha256
import hmac
from http.client import HTTPSConnection, HTTPException
import json
import re
import time
from urllib.parse import urlencode

from .base import Item, StorageError, MAX_BYTES, valid_id, valid_name


def validate_field(name: str, value: str) -> str:
    if name == "OBS_ENDPOINT":
        host = value.removeprefix("https://").removesuffix("/").lower()
        if not re.fullmatch(r"obs\.[a-z0-9-]{2,48}\.myhuaweicloud\.(?:com|cn|eu)", host):
            raise ValueError("请填写华为云 OBS 区域 HTTPS 终端节点，不含桶名、路径或端口。")
        return "https://" + host
    if name == "OBS_BUCKET" and not re.fullmatch("[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", value):
        raise ValueError("桶名需为 3 至 63 位小写字母、数字或短横线，首尾不能是短横线。")
    if name == "OBS_PREFIX":
        value = value.removesuffix("/")
        if len(value) > 180 or any(not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*", p) for p in value.split("/")):
            raise ValueError("对象前缀仅支持字母、数字、下划线、短横线和目录分隔符。")
    if name in ("OBS_ACCESS_KEY", "OBS_SECRET_KEY") and not re.fullmatch(r"[A-Za-z0-9_+/=.~-]{8,128}", value):
        raise ValueError("请检查华为云 OBS 密钥格式。")
    return value


@dataclass(frozen=True)
class HuaweiOBSStorage:
    endpoint: str
    bucket: str
    prefix: str
    access_key: str = field(repr=False)
    secret_key: str = field(repr=False)

    @classmethod
    def configure(cls, env):
        if env.get("OBS_ENABLED", "").lower() not in ("1", "on", "true", "yes"):
            return None, "disabled"
        fields = ("OBS_ENDPOINT", "OBS_BUCKET", "OBS_PREFIX", "OBS_ACCESS_KEY", "OBS_SECRET_KEY")
        values = {k: env.get(k, "").strip() for k in fields}
        if not all(values.values()):
            return None, "incomplete"
        try:
            return cls(*(validate_field(k, v) for k, v in values.items())), "ready"
        except ValueError:
            return None, "invalid"

    @property
    def target(self) -> str:
        # Rotation of credentials must not orphan existing objects. The
        # physical location, not the access key, identifies a destination.
        return sha256(f"{self.endpoint}/{self.bucket}/{self.prefix}".encode()).hexdigest()

    def path(self, owner: str, item: Item):
        if item.mode == "obs" and item.target != self.target:
            raise StorageError(409, "请先恢复原来的 OBS 区域、桶和前缀。")
        if not valid_id(owner) or not valid_id(item.id):
            raise StorageError(422, "文件标识无效。")
        return f"/{self.prefix}/{owner}/{item.id}"

    def _signature(self, method: str, path: str, date: str, digest="", mime=""):
        canonical = f"{method}\n{digest}\n{mime}\n{date}\n/{self.bucket}{path}"
        return b64encode(hmac.digest(self.secret_key.encode(), canonical.encode(), "sha1")).decode()

    def _request(self, method, path, data=None, headers=None):
        conn = HTTPSConnection(self.bucket + "." + self.endpoint[8:], timeout=20)
        try:
            conn.request(method, path, body=data, headers=headers or {})
            response = conn.getresponse()
            if response.status == 404:
                raise StorageError(404, "云端文件不存在。")
            if response.status not in (200, 201, 204):
                raise StorageError(503, "华为云 OBS 暂不可用。")
            return response.read(MAX_BYTES + 1)
        except (OSError, HTTPException):
            raise StorageError(503, "华为云 OBS 暂不可用。") from None
        finally:
            conn.close()

    def upload(self, owner: str, item: Item, data: bytes) -> Item:
        item.verify(data)
        path = self.path(owner, item)
        date = formatdate(usegmt=True)
        mime = "application/octet-stream"
        digest = b64encode(md5(data, usedforsecurity=False).digest()).decode()
        signature = self._signature("PUT", path, date, digest, mime)
        self._request("PUT", path, data, {
            "Date": date, "Content-MD5": digest, "Content-Type": mime,
            "Authorization": f"OBS {self.access_key}:{signature}",
        })
        return replace(item, mode="obs", target=self.target)

    def presign(self, owner: str, item: Item, deadline: int):
        path = self.path(owner, item)
        signature = self._signature("GET", path, str(deadline))
        return path + "?" + urlencode({"AccessKeyId": self.access_key, "Expires": deadline, "Signature": signature})

    def download(self, owner: str, item: Item, deadline: int | None = None) -> bytes:
        data = self._request("GET", self.presign(owner, item, deadline or int(time.time()) + 120))
        item.verify(data)
        return data

    def _cipher(self):
        # cryptography is already used by the account vault. Local mode does
        # not import it. Changing credentials or target invalidates old links.
        from cryptography.fernet import Fernet
        context = f"frameseek-share-v1:{self.endpoint}:{self.bucket}:{self.prefix}:{self.access_key}"
        return Fernet(urlsafe_b64encode(hmac.digest(self.secret_key.encode(), context.encode(), "sha256")))

    def share(self, owner: str, item: Item, expires: int) -> str:
        if type(expires) is not int or not 60 <= expires <= 86400 or item.mode != "obs":
            raise StorageError(422, "仅可分享已上传的文件，有效期为 60 至 86400 秒。")
        self.path(owner, item)
        deadline = int(time.time()) + expires
        payload = json.dumps([owner, item.public(), deadline], ensure_ascii=False).encode()
        return self._cipher().encrypt(payload).decode()

    def redeem(self, token: str) -> tuple[Item, bytes]:
        from cryptography.fernet import InvalidToken
        try:
            if not isinstance(token, str) or not 1 <= len(token) <= 2048:
                raise ValueError
            owner, fields, deadline = json.loads(self._cipher().decrypt(token.encode("ascii"), ttl=86400))
            item = Item(**fields, target=self.target)
            if deadline <= time.time() or not valid_name(item.name):
                raise ValueError
        except (InvalidToken, ValueError, TypeError):
            raise StorageError(403, "分享已过期或无效。") from None
        return item, self.download(owner, item, deadline)

    def remove(self, owner: str, item: Item):
        path = self.path(owner, item)
        date = formatdate(usegmt=True)
        signature = self._signature("DELETE", path, date)
        self._request("DELETE", path, headers={
            "Date": date, "Authorization": f"OBS {self.access_key}:{signature}",
        })
