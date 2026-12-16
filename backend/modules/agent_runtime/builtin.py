"""Adapters to the existing local bank inspector and search providers."""
from __future__ import annotations

import asyncio
from pathlib import Path, PureWindowsPath

from pydantic import BaseModel, ConfigDict, Field

from .runtime import Runtime, SCENES, ToolFailure


class SearchArgs(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    query: str = Field(min_length=1, max_length=300, pattern=r"^[^\x00-\x1f\x7f]+$")
    limit: int = Field(default=5, ge=1, le=10)


class BankArgs(BaseModel):
    path: str = Field(min_length=1, max_length=1024, description="所选工作目录内的相对文件路径")


async def _search(args: SearchArgs) -> list[dict]:
    from modules.agent import web
    from modules.study.evidence import safe_url

    try:
        hits = await web.search(args.query, limit=args.limit)
    except web.WebError:
        raise ToolFailure("unavailable") from None
    sources = {}
    for hit in hits[:args.limit]:
        url, snippet = hit.url.strip(), hit.snippet.strip()
        if (not snippet or not url or len(url) > 2048 or any(c.isspace() for c in url)
                or not safe_url(url) or url in sources):
            continue
        sources[url] = {"title": (hit.title.strip() or hit.site or url)[:140], "url": url,
                        "snippet": snippet[:1000], "site": hit.site[:140], "date": hit.date[:32],
                        "authority": hit.authority}
    return list(sources.values())


def _bank_path(root: Path, value: str) -> Path:
    path = Path(value)
    if (not path.parts or path.is_absolute() or PureWindowsPath(value).anchor or ":" in value
            or "\x00" in value or any(part.startswith(".") for part in path.parts)):
        raise ToolFailure("permission_denied")
    current = root
    for part in path.parts:
        current = current / part
        if current.is_symlink() or not current.resolve().is_relative_to(root):
            raise ToolFailure("permission_denied")
    if not current.is_file():
        raise ToolFailure("not_found")
    return current


def build_runtime(*, workspace: Path | None = None, **options) -> Runtime:
    """Bind the directory chosen by the caller, never an argument supplied by the model."""
    root = Path(workspace).resolve(strict=True) if workspace is not None else None
    if root is not None and not root.is_dir():
        raise NotADirectoryError()
    runtime = Runtime(has_workspace=root is not None, **options)

    async def inspect(args: BankArgs):
        from modules.study.cli import inspect_file
        if root is None:
            raise ToolFailure("permission_denied")
        try:
            path = _bank_path(root, args.path)
            return await asyncio.to_thread(inspect_file, path)
        except (OSError, RuntimeError, ValueError):
            raise ToolFailure("invalid_file") from None

    runtime.register("bank.inspect", BankArgs, inspect, description="检查一份本地题库的结构、行号和疑点，不修改原件",
                     scenes=SCENES, needs_workspace=True, timeout=25)
    runtime.register("web.search", SearchArgs, _search, description="用公开检索词查询资料，返回可引用的网页摘要",
                     network=True, timeout=25)
    return runtime
