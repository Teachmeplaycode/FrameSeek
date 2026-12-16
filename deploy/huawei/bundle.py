"""Build a source-only deployment bundle: every file git tracks under backend/, front/ and deploy/huawei/,
less what the cloud doesn't run (tests, evals, end-to-end specs, scripts) and anything private.

Taken from `git ls-files` rather than a list of file types, so a new runtime file (an asset the build
script needs, a vendored font, a knowledge JSON) goes in without anyone remembering to add it; the
2026-11-30 list missed front/scripts/prepare-ocr-assets.mjs and `npm run build` failed in the cloud.
Untracked files never go in, so neither do .env files, cookies, backend/data or models.
"""
import argparse
from pathlib import Path, PurePosixPath
import subprocess
import tarfile
import tempfile

TREES = ("backend", "front", "deploy/huawei")
SKIP_DIRS = ("backend/tests/", "backend/evals/", "backend/scripts/", "front/e2e/", "front/test/")
PRIVATE_NAMES = {".env", ".env.accounts", ".env.local", "wechat.txt"}
PRIVATE_PARTS = {"data", "node_modules", ".git", ".venv", "__pycache__", "dist", "test-results"}


def tracked(root: Path) -> list[str]:
    out = subprocess.run(["git", "-C", str(root), "ls-files", "-z", "--", *TREES], check=True, capture_output=True).stdout
    return sorted(p for p in out.decode().split("\0") if p)


def wanted(path: str) -> bool:
    p = PurePosixPath(path)
    if path.startswith(SKIP_DIRS) or p.name in PRIVATE_NAMES or (p.name.startswith(".env") and p.name != ".env.example"):
        return False
    return not PRIVATE_PARTS.intersection(p.parts[:-1])


def portable_owner(member: tarfile.TarInfo) -> tarfile.TarInfo:
    """Keep file modes but omit host identity. The sandbox may only map UID and GID 0."""
    member.uid = member.gid = 0
    member.uname = member.gname = ""
    return member


def build_bundle(root: Path, output: Path) -> int:
    files = [p for p in tracked(root) if wanted(p) and (root / p).is_file() and not (root / p).is_symlink()]
    output.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(output, "w:gz") as archive:
        for path in files:
            archive.add(root / path, arcname="gongjing/" + path, recursive=False, filter=portable_owner)
    return len(files)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--output", type=Path, default=Path(tempfile.gettempdir()) / "gongjing-cloud-source.tar.gz")
    args = parser.parse_args()
    count = build_bundle(Path(__file__).resolve().parents[2], args.output)
    print(f"{args.output}: {count} source files, {args.output.stat().st_size} bytes; no env, cookies, data, git or models")


if __name__ == "__main__":
    main()
