"""Shared, task-scoped tools for FrameSeek study assistants and local clients."""
from .builtin import build_runtime
from .runtime import Result, Runtime, ToolFailure

__all__ = ["Result", "Runtime", "ToolFailure", "build_runtime"]
