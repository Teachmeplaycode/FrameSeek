"""Shared paths and compatibility for older local tutorial extensions."""
from importlib import import_module
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent


def __getattr__(name: str):
    # Local Blender and step-review extensions still import these names from modules.
    # Loading on demand keeps configuration-only commands independent of video libraries.
    if name in {"recipe", "recipe_script"}:
        return import_module(f".blender.{name}", __name__)
    if name == "steps":
        return import_module(".tutorials.steps", __name__)
    raise AttributeError(name)
