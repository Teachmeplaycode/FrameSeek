"""Cross-platform pure-Python installer for the pinned alcedo video parser binary.

Downloads the official prebuilt npm tarball directly over HTTPS (no npm or bash required) and
extracts the binary into either ``$GONGJING_DATA_DIR/tools/`` (packaged desktop / custom data dir)
or ``../tools/`` next to the repository root.
"""
from __future__ import annotations

import base64
import hashlib
import os
import platform
import stat
import sys
import tarfile
import tempfile
from pathlib import Path

import httpx

PINNED_VERSION = "0.5.0"
REGISTRY_BASE = "https://registry.npmjs.org"


def platform_tag(sys_platform: str | None = None, machine: str | None = None) -> str:
    plat = sys_platform or sys.platform
    arch = (machine or platform.machine()).lower()
    if plat == "darwin":
        if arch in ("arm64", "aarch64"):
            return "darwin-arm64"
        if arch in ("x86_64", "amd64"):
            return "darwin-x64"
    elif plat == "win32":
        if arch in ("x86_64", "amd64"):
            return "windows-x64"
    elif plat.startswith("linux"):
        if arch in ("x86_64", "amd64"):
            return "linux-x64"
        if arch in ("arm64", "aarch64"):
            return "linux-arm64"
    raise RuntimeError(f"当前平台暂无预编译 alcedo 二进制：{plat}-{arch}")


def binary_name(sys_platform: str | None = None) -> str:
    return "alcedo.exe" if (sys_platform or sys.platform) == "win32" else "alcedo"


def tools_dir() -> Path:
    data_dir = os.environ.get("GONGJING_DATA_DIR", "").strip()
    if data_dir:
        return Path(data_dir).expanduser() / "tools"
    # The launcher also looks beside the project directory.
    return Path(__file__).resolve().parents[4] / "tools"


def _archive_checksum(dist: dict) -> tuple[str, str]:
    """Prefer npm's strongest supported SRI digest, falling back to legacy shasum."""
    integrity = dist.get("integrity")
    if isinstance(integrity, str):
        for algorithm in ("sha512", "sha384", "sha256"):
            for entry in integrity.split():
                if entry.startswith(f"{algorithm}-"):
                    return algorithm, entry.split("-", 1)[1]
    shasum = dist.get("shasum")
    if isinstance(shasum, str) and shasum:
        return "sha1", shasum.lower()
    raise RuntimeError("npm 未提供可用的 Alcedo 压缩包校验信息")


def install_alcedo(version: str = PINNED_VERSION) -> Path:
    tag = platform_tag()
    exe_name = binary_name()
    pkg = f"alcedo-cli-{tag}"
    dest_dir = tools_dir() / f"alcedo-{version}" / pkg / "bin"
    dest_bin = dest_dir / exe_name
    if dest_bin.is_file():
        print(f"已安装：{dest_bin}", flush=True)
        return dest_bin

    url = f"{REGISTRY_BASE}/{pkg}/-/{pkg}-{version}.tgz"
    print(f"正在下载 {pkg}@{version} ...", flush=True)
    with tempfile.TemporaryDirectory(prefix="frameseek-alcedo-") as tmp:
        archive_path = Path(tmp) / f"{pkg}-{version}.tgz"
        with httpx.Client(follow_redirects=True, timeout=60.0) as client:
            metadata = client.get(f"{REGISTRY_BASE}/{pkg}/{version}")
            metadata.raise_for_status()
            algorithm, expected = _archive_checksum(metadata.json().get("dist") or {})
            digest = hashlib.new(algorithm)
            with client.stream("GET", url) as resp:
                resp.raise_for_status()
                with archive_path.open("wb") as out:
                    for chunk in resp.iter_bytes():
                        digest.update(chunk)
                        out.write(chunk)

        actual = digest.hexdigest() if algorithm == "sha1" else base64.b64encode(digest.digest()).decode("ascii")
        if actual != expected:
            raise RuntimeError(f"{pkg}@{version} 压缩包校验失败（{algorithm}）")

        print("正在解压 alcedo 二进制...", flush=True)
        dest_dir.mkdir(parents=True, exist_ok=True)
        extracted = False
        with tarfile.open(archive_path, "r:gz") as tar:
            for member in tar.getmembers():
                if not member.isfile():
                    continue
                if Path(member.name).name == exe_name:
                    src = tar.extractfile(member)
                    if src is None:
                        continue
                    tmp_bin = dest_bin.with_suffix(".tmp")
                    tmp_bin.write_bytes(src.read())
                    if sys.platform != "win32":
                        tmp_bin.chmod(stat.S_IRWXU | stat.S_IRGRP | stat.S_IXGRP | stat.S_IROTH | stat.S_IXOTH)
                    tmp_bin.replace(dest_bin)
                    extracted = True
                    break

        if not extracted:
            raise RuntimeError(f"压缩包中未找到 {exe_name}")

    print(f"Alcedo 安装完成：{dest_bin}", flush=True)
    return dest_bin


def main() -> int:
    version = os.environ.get("ALCEDO_VERSION", "").strip() or PINNED_VERSION
    try:
        install_alcedo(version)
        return 0
    except Exception as exc:
        print(f"安装 Alcedo 失败：{exc}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
