from __future__ import annotations

import subprocess

from modules.runtime.subproc import _CREATE_NO_WINDOW, no_window_kwargs


def test_no_window_kwargs_returns_creationflags_on_win32() -> None:
    kwargs = no_window_kwargs("win32")
    assert kwargs == {"creationflags": _CREATE_NO_WINDOW}
    assert kwargs["creationflags"] == getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)


def test_no_window_kwargs_empty_on_posix() -> None:
    assert no_window_kwargs("darwin") == {}
    assert no_window_kwargs("linux") == {}
