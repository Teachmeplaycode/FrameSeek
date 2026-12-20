"""Single-port cloud & desktop entry point; API routes precede the built frontend."""
import os
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app import app

STATIC_ASSET_SUFFIXES = frozenset({".js", ".mjs", ".css", ".wasm", ".map"})


def _serve_file(path: Path) -> FileResponse:
    headers = {"Cache-Control": "no-store, no-cache, must-revalidate"} if path.suffix.lower() == ".html" else None
    return FileResponse(path, headers=headers)


DIST = Path(os.environ.get("FRAMESEEK_FRONT_DIST") or Path(__file__).resolve().parents[1] / "front" / "dist")
if DIST.is_dir():
    assets_dir = DIST / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")
    study_assets_dir = DIST / "study" / "assets"
    if study_assets_dir.is_dir():
        app.mount("/study/assets", StaticFiles(directory=study_assets_dir), name="study-assets")

    @app.get("/{path:path}", include_in_schema=False)
    async def frontend(path: str):
        if path == "api" or path.startswith("api/"):
            raise HTTPException(404)
        dist_root = DIST.resolve()
        target = (dist_root / path).resolve()
        if not target.is_relative_to(dist_root):
            raise HTTPException(404)
        if target.is_file():
            return _serve_file(target)
        # Never masquerade index.html (text/html) as a missing JS/CSS/WASM module chunk.
        if (
            path.startswith("assets/")
            or path.startswith("study/assets/")
            or Path(path).suffix.lower() in STATIC_ASSET_SUFFIXES
        ):
            raise HTTPException(404)
        index_in_dir = target / "index.html"
        if target.is_dir() and index_in_dir.is_file():
            return _serve_file(index_in_dir)
        return _serve_file(dist_root / "index.html")
