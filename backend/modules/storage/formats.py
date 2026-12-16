"""Accept FrameSeek's export formats only. Never expose a filesystem-path API."""
import io
import json
import re
import stat
import zipfile
import zlib

from .base import MAX_BYTES, StorageError


def _study_package(data):
    obj = json.loads(data.decode("utf-8-sig"))
    if (not isinstance(obj, dict) or set(obj) != {"format", "version", "exportedAt", "studySet", "assets"}
            or obj["format"] != "frameseek-study-bank" or obj["version"] != 1):
        return False
    bank = obj["studySet"]
    if not isinstance(bank, dict) or not isinstance(bank.get("questions"), list):
        return False
    if set(bank).intersection({"id", "ocr", "aiOrganization", "sourceAssetId", "attempts", "mistakes", "settings"}):
        return False
    if any(not isinstance(q, dict) or "noteSource" in q or "sourceVideoId" in q for q in bank["questions"]):
        return False
    return isinstance(obj["assets"], list) and all(
        isinstance(a, dict) and isinstance(a.get("dataUrl"), str) and a["dataUrl"].startswith("data:image/")
        for a in obj["assets"]
    )


def _note_bundle(data):
    # No extraction and no arbitrary ZIP uploads. Accept exactly the structure
    # produced by modules.export.render.build_zip, including its image folder.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if (len(entries) > 2048 or sum(f.file_size for f in entries) > 2 * MAX_BYTES
                or len(set(archive.namelist())) != len(entries) or "笔记.md" not in archive.namelist()):
            return False
        for entry in entries:
            if (entry.flag_bits & 1 or stat.S_ISLNK(entry.external_attr >> 16)
                    or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                return False
            if entry.filename == "笔记.md":
                if not _matches(".md", archive.read(entry)):
                    return False
            elif re.fullmatch(r"images/[\w.-]+\.(?:jpg|png|jpeg|webp)", entry.filename, re.IGNORECASE):
                if not _matches(entry.filename.lower(), archive.read(entry)):
                    return False
            else:
                return False
        return True


def _matches(name, data):
    if name.endswith(".frameseek.json"):
        return _study_package(data)
    if name.endswith(".md"):
        return "\0" not in data.decode("utf-8-sig")
    if name.endswith(".zip"):
        return _note_bundle(data)
    if name.endswith(".webp"):
        return data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    signatures = {".png": b"\x89PNG\r\n\x1a\n", ".pdf": b"%PDF-", ".jpg": b"\xff\xd8\xff", ".jpeg": b"\xff\xd8\xff"}
    return any(name.endswith(ext) and data.startswith(prefix) for ext, prefix in signatures.items())


def validate_export(name, data):
    try:
        if _matches(name.lower(), data):
            return
    except (ValueError, RecursionError, OSError, RuntimeError, zipfile.BadZipFile, zlib.error, EOFError):
        pass
    raise StorageError(422, "文件格式不符。请使用导出的题库包、笔记、PDF 或图片。")
