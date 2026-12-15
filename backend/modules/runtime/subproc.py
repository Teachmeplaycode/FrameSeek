"""Cross-platform subprocess helpers (Windows console-window suppression)."""

from __future__ import annotations

import subprocess
import sys
from typing import Any

# Fallback matches Win32 CREATE_NO_WINDOW (0x08000000) so tests can verify
# Windows kwargs deterministically on non-Windows hosts.
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)


def no_window_kwargs(platform: str | None = None) -> dict[str, Any]:
    """Return kwargs that prevent flashing console windows on Windows."""
    target = sys.platform if platform is None else platform
    if target == "win32":
        return {"creationflags": _CREATE_NO_WINDOW}
    return {}
