"""Bind optional installs to the interpreter serving this instance, including isolated Windows."""
from __future__ import annotations

import importlib
import os
import sys
from hashlib import sha256
from pathlib import Path


def environment_dir() -> Path | None:
    if sys.prefix != sys.base_prefix:
        return Path(sys.prefix)
    # Windows ships a read-only python.exe running with -I. A desktop user may
    # also pick a system Python. Never overwrite either, or the repo's .venv.
    root = os.environ.get("FRAMESEEK_OPTIONAL_RUNTIME")
    if os.environ.get("FRAMESEEK_DESKTOP") != "1" or not root or not Path(root).is_absolute():
        return None
    interpreter = sha256(os.fsencode(sys.executable)).hexdigest()[:16]
    return Path(root) / f"{sys.implementation.cache_tag}-{interpreter}"


def install_env() -> dict[str, str]:
    directory = environment_dir()
    if not directory:
        raise OSError("请从虚拟环境启动帧寻后安装本机组件")
    env = dict(os.environ)
    env.pop("VIRTUAL_ENV", None)
    env["UV_PROJECT_ENVIRONMENT"] = str(directory)
    return env


def attach(*, installed: bool = False) -> None:
    """Append only a completed install. Keep bundled packages first, without executing .pth files."""
    importlib.invalidate_caches()
    directory = environment_dir()
    if sys.prefix != sys.base_prefix or not directory:
        return
    lib = "Lib" if sys.platform == "win32" else f"lib/python{sys.version_info.major}.{sys.version_info.minor}"
    packages = directory / lib / "site-packages"
    if not packages.is_dir():
        return
    marker = directory / ".frameseek-installed"
    if installed:
        marker.touch()
    if marker.is_file() and str(packages) not in sys.path:
        sys.path.append(str(packages))
