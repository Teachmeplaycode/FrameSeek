"""Shared, task-scoped tools for FrameSeek study assistants and local clients."""
from importlib import import_module

# Keep help and doctor usable even if dependencies have not been installed yet.
_EXPORTS = {
    "runtime": ("Result", "Runtime", "ToolFailure"),
    "builtin": ("build_runtime",),
    "catalog": ("Skill", "SkillCatalog", "SkillError", "get_skill", "run_skill", "select_skill"),
}
__all__ = [name for names in _EXPORTS.values() for name in names]


def __getattr__(name):
    for module, exports in _EXPORTS.items():
        if name in exports:
            return getattr(import_module(f".{module}", __name__), name)
    raise AttributeError(name)
