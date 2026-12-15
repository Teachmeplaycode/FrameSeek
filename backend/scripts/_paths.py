"""Stable locations for bundled tool data, independent of the caller's working directory."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
