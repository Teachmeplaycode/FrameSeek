"""Shared paths and compatibility for existing feature integrations."""
from importlib import import_module
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent

# Keep lightweight imports for local Blender extensions and parallel feature branches.
# New callers should import directly from their feature package.
_LEGACY_MODULES = {
    "recipe": "blender.recipe",
    "recipe_script": "blender.recipe_script",
    "steps": "tutorials.steps",
    "local_config": "config.local_config",
    "visitors": "accounts.visitors",
}


def __getattr__(name: str):
    if name not in _LEGACY_MODULES:
        raise AttributeError(name)
    return import_module(f".{_LEGACY_MODULES[name]}", __name__)
