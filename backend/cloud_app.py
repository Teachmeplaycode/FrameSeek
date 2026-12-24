"""Single-port cloud & desktop entry point; API routes precede the built frontend."""
import logging
import mimetypes
import os
import re
import shutil
import tempfile
import threading
import time
from email.utils import parsedate_tz
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, Response

from app import DATA_ROOT, app
from modules.accounts import visitors

logger = logging.getLogger("uvicorn.error")
DIST = Path(os.environ.get("FRAMESEEK_FRONT_DIST") or Path(__file__).resolve().parents[1] / "front" / "dist").resolve()
STATIC_ASSET_SUFFIXES = frozenset({
    ".js", ".mjs", ".css", ".wasm", ".map", ".gz", ".br", ".json", ".svg", ".png",
    ".webp", ".jpg", ".jpeg", ".ico", ".woff2", ".woff", ".ttf", ".otf", ".onnx",
})
ASSET_DIRS = ("assets", "study/assets")
# Both Vite builds currently emit flat [name]-[hash:8].[ext] directories.
HASHED = re.compile(r"[^/]+-[\w-]{8}\.[a-zA-Z0-9]+", re.ASCII)
NO_STORE = "no-store, no-cache, must-revalidate"
IMMUTABLE = "public, max-age=31536000, immutable"
SHORT = "public, max-age=3600, stale-while-revalidate=86400"
KEEP_SECONDS = 14 * 86400
MAX_BYTES = 512 << 20
ENCODINGS = {"br": ".br", "gzip": ".gz", "identity": ""}


def _history_root() -> Path | None:
    enabled = os.environ.get("WEB_ASSET_HISTORY", "").strip().lower() in {"1", "true", "on", "yes"}
    if enabled and visitors.enabled() and not DATA_ROOT.is_symlink():
        return DATA_ROOT / "web-assets"
    return None


def _safe(root: Path, relative: Path) -> Path | None:
    """Never follow a link, including an intermediate directory or the history root."""
    if relative.anchor or ".." in relative.parts or root.is_symlink():
        return None
    path = root
    for part in relative.parts:
        path /= part
        if path.is_symlink():
            return None
    return path


def _remember(dist: Path, history: Path) -> None:
    """Run off the startup path. Only a build, never a download, refreshes last-seen time."""
    now = time.time()
    try:
        for folder in ASSET_DIRS:
            source = _safe(dist, Path(folder))
            dest = _safe(history, Path(folder))
            if not source or not source.is_dir() or not dest:
                continue
            dest.mkdir(parents=True, exist_ok=True)
            for file in source.iterdir():
                if not HASHED.fullmatch(file.name) or file.is_symlink() or not file.is_file():
                    continue
                for suffix in ENCODINGS.values():
                    src = file.with_name(file.name + suffix)
                    dst = dest / src.name
                    if src.is_symlink() or not src.is_file() or dst.is_symlink():
                        continue
                    if not dst.is_file() or dst.stat().st_size != src.stat().st_size:
                        # Never expose a partial copy, even on a restart or a full disk.
                        tmp = tempfile.NamedTemporaryFile(dir=dest, prefix=".copy-", delete=False)
                        try:
                            with tmp, src.open("rb") as stream:
                                shutil.copyfileobj(stream, tmp)
                            os.replace(tmp.name, dst)
                        finally:
                            Path(tmp.name).unlink(missing_ok=True)
                    os.utime(dst, (now, now), follow_symlinks=False)
    except OSError as exc:
        logger.warning("Skipping web asset copy: %s", exc)
    try:
        _prune(history, now)
    except OSError as exc:
        logger.warning("Skipping web asset cleanup: %s", exc)


def _prune(history: Path, now: float) -> None:
    # Evict a file and its encodings together, oldest build first.
    groups: dict[Path, list[Path]] = {}
    for folder in ASSET_DIRS:
        directory = _safe(history, Path(folder))
        if not directory or not directory.is_dir():
            continue
        for path in directory.iterdir():
            if path.is_symlink() or not path.is_file():
                continue
            if path.name.startswith(".copy-") and now - path.stat().st_mtime > 3600:
                path.unlink(missing_ok=True)
            original = path.with_suffix("") if path.suffix in (".gz", ".br") else path
            if HASHED.fullmatch(original.name):
                groups.setdefault(original, []).append(path)
    remaining = MAX_BYTES
    for original, files in sorted(groups.items(), key=lambda pair: pair[1][0].stat().st_mtime, reverse=True):
        size = sum(f.stat().st_size for f in files)
        if original not in files or now - original.stat().st_mtime > KEEP_SECONDS or size > remaining:
            for path in files:
                path.unlink(missing_ok=True)
        else:
            remaining -= size


def _representation(request: Request, original: Path) -> tuple[Path, str]:
    weights = {}
    for option in request.headers.getlist("accept-encoding"):
        for part in option.lower().split(","):
            coding, _, params = part.partition(";")
            try:
                weight = float(params.strip().removeprefix("q=")) if params else 1
            except ValueError:
                weight = 0
            weights[coding.strip()] = weight if 0 <= weight <= 1 else 0
    wildcard = weights.get("*", 0)
    scores = {name: weights.get(name, wildcard) for name in ENCODINGS}
    if "identity" not in weights:
        # Unlisted identity is the fallback after any acceptable coding.
        scores["identity"] = 0 if weights.get("*") == 0 else 0.0001
    # FileResponse handles byte offsets, If-Range, multipart and HEAD on the original.
    if "range" in request.headers and scores["identity"]:
        return original, "identity"
    for name in sorted(scores, key=scores.get, reverse=True):
        candidate = original.with_name(original.name + ENCODINGS[name])
        if scores[name] and not candidate.is_symlink() and candidate.is_file():
            return candidate, name
    raise HTTPException(406, headers={"Vary": "Accept-Encoding", "Cache-Control": "no-store"})


def _serve_file(path: Path, request: Request | None = None, hashed: bool = False) -> Response:
    cache = NO_STORE if path.suffix.lower() == ".html" else IMMUTABLE if hashed else SHORT
    headers = {"Cache-Control": cache, "Vary": "Accept-Encoding"}
    file, encoding = _representation(request, path) if request else (path, "identity")
    if encoding != "identity":
        headers["Content-Encoding"] = encoding
    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    response = FileResponse(file, headers=headers, media_type=media_type, stat_result=file.stat())
    # Even when two representations happen to have the same size and mtime.
    etag = response.headers["etag"][:-1] + f'-{encoding}"'
    response.headers["etag"] = etag
    if not request:
        return response
    if cache != NO_STORE:
        request.state.public_asset = True
    matches = request.headers.get("if-none-match")
    if matches is not None:
        unchanged = any(tag.strip().removeprefix("W/") in ("*", etag) for tag in matches.split(","))
    else:
        since = parsedate_tz(request.headers.get("if-modified-since", ""))
        unchanged = since is not None and since >= parsedate_tz(response.headers["last-modified"])
    if unchanged:
        return Response(status_code=304, headers={**headers, "ETag": etag})
    return response


# Vite emits ordinary quoted src/href attributes. Keep the original URL for a
# one-shot local retry. A module worker needs a same-origin entry point even with CORS.
CDN_BOOTSTRAP = """<script>
(() => {
  const workers = new Map()
  globalThis.__frameSeekWorkerURL = url => {
    if (new URL(url).origin === location.origin) return url
    if (!workers.has(url)) {
      const module = new Blob(['import ' + JSON.stringify(url)], {type:'text/javascript'})
      workers.set(url, URL.createObjectURL(module))
    }
    return workers.get(url)
  }
  addEventListener('error', event => {
    const tag = event.target
    const local = tag.dataset?.local
    if (!local) return
    delete tag.dataset.local
    if (tag.tagName === 'SCRIPT') {
      const script = document.createElement('script')
      script.type = 'module'
      script.src = local
      tag.replaceWith(script)
    } else if (tag.tagName === 'LINK') tag.href = local
  }, true)
})()
</script>"""
ENTRY = re.compile(r'<(?:script|link)\b[^>]*>', re.I)
REF = re.compile(r"""\b(src|href)=(["'])([^"'<>]+)\2""")
ORIGIN = re.compile(r"https?://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:/[\w.-]+)*", re.ASCII)


def _cdn_html(path: Path, origin: str) -> str:
    prefix = "study/" if path.parent == DIST / "study" else ""

    def rewrite(match: re.Match) -> str:
        tag = match.group()
        ref = REF.search(tag)
        if not ref or (tag.startswith("<link") and not re.search(r"""rel=["'](?:stylesheet|modulepreload|preload)["']""", tag)):
            return tag
        attr, _, local = ref.groups()
        name = local.rsplit("/", 1)[-1]
        if not local.endswith("assets/" + name) or not HASHED.fullmatch(name) or "://" in local or local.startswith("//"):
            return tag
        cross = "" if "crossorigin" in tag else "crossorigin "
        remote = f"{origin}/{prefix}assets/{name}"
        return tag[:ref.start()] + f'{cross}data-local="{local}" {attr}="{remote}"' + tag[ref.end():]

    return ENTRY.sub(rewrite, path.read_text(encoding="utf-8")).replace("<head>", "<head>" + CDN_BOOTSTRAP, 1)


HISTORY = _history_root()
ASSET_ORIGIN = os.environ.get("ASSET_ORIGIN", "").strip().rstrip("/")
if DIST.is_dir():
    if HISTORY:
        try:
            threading.Thread(target=_remember, args=(DIST, HISTORY), name="web-assets", daemon=True).start()
        except RuntimeError as exc:
            logger.warning("Could not start web asset copy: %s", exc)

    @app.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    def frontend(request: Request, path: str):
        missing = HTTPException(404, headers={"Cache-Control": "no-store"})
        if path == "api" or path.startswith("api/") or "\\" in path or "\x00" in path:
            raise missing
        relative = Path(path)
        target = _safe(DIST, relative)
        if not target or relative.suffix in (".gz", ".br"):
            raise missing
        hashed = relative.parent.as_posix() in ASSET_DIRS and bool(HASHED.fullmatch(relative.name))
        if hashed and HISTORY and not target.is_file():
            try:
                target = _safe(HISTORY, relative)
                if not target or not target.is_file() or time.time() - target.stat().st_mtime > KEEP_SECONDS:
                    raise missing
                return _serve_file(target, request, True)
            except OSError:
                raise missing from None
        if not target.is_file():
            if path.startswith(("assets/", "study/assets/")) or relative.suffix.lower() in STATIC_ASSET_SUFFIXES:
                raise missing
            index = _safe(DIST, relative / "index.html")
            target = index if index and index.is_file() else _safe(DIST, Path("index.html"))
            if not target or not target.is_file():
                raise missing
        if ORIGIN.fullmatch(ASSET_ORIGIN) and target in (DIST / "index.html", DIST / "study/index.html"):
            html = _cdn_html(target, ASSET_ORIGIN).encode()
            return HTMLResponse(b"" if request.method == "HEAD" else html,
                                headers={"Cache-Control": NO_STORE, "Content-Length": str(len(html))})
        return _serve_file(target, request, hashed)
