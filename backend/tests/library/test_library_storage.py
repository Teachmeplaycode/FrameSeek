"""All fixtures are synthetic, each call reopens a private on-disk database."""
import base64
import codecs
from concurrent.futures import ThreadPoolExecutor

import pytest

from modules.library import storage
from modules.library.storage import LibraryError


def encoded(data):
    return base64.b64encode(data).decode("ascii")


@pytest.fixture
def library(tmp_path):
    def call(operation, *args, owner="account A"):
        return storage.execute(tmp_path / "hosted" / "library.sqlite3", owner, operation, list(args))
    return call


def _guard(library, root, path=""):
    if not path:
        return next(row["guard"] for row in library("listRoots") if row["id"] == root)
    entries = library("list", root, path.rpartition("/")[0])
    return next(row["guard"] for row in entries if row["path"] == path)


def test_move_copy_old_versions_and_same_names(library):
    library("pickRoots", "课程")
    first, second = library("pickRoots", "课程")
    a, b = first["id"], second["id"]
    for root in a, b:
        library("create", root, "章节", "directory")
        library("create", root, "章节/LRU.md")
    path = "章节/LRU.md"
    doc = library("read", a, path)
    assert doc["documentId"] != library("read", b, path)["documentId"]
    saved = library("save", a, path, "访问顺序 A B C", doc["revision"])
    update = library("save", a, path, "更新顺序 A B C", saved["revision"])
    assert library("save", a, path, update["text"], update["revision"]) == update
    history = library("history", a, doc["documentId"])
    assert [item["revision"] for item in history] == [d["revision"] for d in (update, saved, doc)]
    assert history[0]["size"] == len(update["text"].encode())
    assert history[0]["updatedAt"] >= history[1]["updatedAt"]
    library("move", a, "章节", "第1章", _guard(library, a, "章节"))
    new_path = "第1章/LRU.md"
    assert library("readById", a, doc["documentId"], saved["revision"]) == {**saved, "path": new_path}
    assert library("read", a, new_path) == {**update, "path": new_path}
    assert library("read", b, path)["text"] == ""
    library("copy", a, new_path, "LRU.md", _guard(library, a, new_path))
    copy = library("read", a, "LRU.md")
    assert copy["text"] == update["text"] and copy["documentId"] != doc["documentId"]
    assert copy["revision"] != update["revision"]
    with pytest.raises(LibraryError, match="MISSING"):
        library("readById", a, copy["documentId"], saved["revision"])
    with pytest.raises(LibraryError, match="MISSING"):
        library("readById", b, doc["documentId"])
    assert library("trash", a, "第1章", _guard(library, a, "第1章"))
    library("create", a, "第1章", "directory")
    library("create", a, new_path)
    with pytest.raises(LibraryError, match="MISSING"):
        library("readById", a, doc["documentId"])
    with pytest.raises(LibraryError, match="CONFLICT"):
        library("save", a, new_path, "未保存草稿", update["revision"])
    assert library("forgetRoot", a, _guard(library, a)) == [{**second, "guard": _guard(library, b)}]
    with pytest.raises(LibraryError, match="UNKNOWN_ROOT"):
        library("read", a, "LRU.md")


def test_import_export_bom_crlf_attachment_and_search(library):
    root = library("pickRoots", "树")[-1]["id"]
    raw = codecs.BOM_UTF8 + "# 课表\r\nLRU\r\n".encode()
    entry = library("importFile", root, "目录.md", encoded(raw))
    assert entry == {"name": "目录.md", "path": "目录.md", "kind": "file", "editable": True}
    assert library("readAsset", root, "目录.md")["base64"] == encoded(raw)
    first = library("read", root, "目录.md")
    assert first["text"] == "# 课表\r\nLRU\r\n"
    assert library("save", root, "目录.md", "# 课表\nLRU\n", first["revision"]) == first
    last = library("save", root, "目录.md", "新章节\nARC\n", first["revision"])
    assert library("readAsset", root, "目录.md")["base64"] == encoded(codecs.BOM_UTF8 + "新章节\r\nARC\r\n".encode())
    assert not library("search", "lru")
    assert library("search", "arc") == [{
        "rootId": root, "rootName": "树", "path": "目录.md", "documentId": first["documentId"],
        "revision": last["revision"], "excerpt": "新章节\r\nARC",
    }]
    assert library("search", "目录", root)[0]["path"] == "目录.md"
    entry = library("importFile", root, "小鸟.png", encoded(b"\x89PNG\r\n\x1a\n"))
    assert not entry["editable"]
    assert library("readAsset", root, "小鸟.png")["mime"] == "image/png"
    assert all(item["path"] != "小鸟.png" for item in library("search", "小鸟"))
    with pytest.raises(LibraryError, match="FORMAT"):
        library("read", root, "小鸟.png")
    with pytest.raises(LibraryError, match="FORMAT"):
        library("move", root, "小鸟.png", "小鸟.md", _guard(library, root, "小鸟.png"))
    with pytest.raises(LibraryError, match="EXISTS"):
        library("importFile", root, "目录.md", encoded(b"duplicate"))
    with pytest.raises(LibraryError, match="FORMAT"):
        library("importFile", root, "x.txt", encoded(b"\xff"))
    with pytest.raises(LibraryError, match="FORMAT"):
        library("importFile", root, "x.txt", "!!!")
    with pytest.raises(LibraryError, match="FORMAT"):
        library("importFile", root, "x.exe", encoded(b"123"))


@pytest.mark.parametrize("path", [
    "", "/", "/absolute", "C:/file", r"a\b", "../file", "./file", ".hidden", "a//file", "foo ",
    "bar.", "foo/../file", "CON.md", "lpt3.html", "a\0b", "a" * 256, "界" * 86, "a/" * 32 + "z",
])
def test_invalid_directory_paths(library, path):
    rid = library("pickRoots", "课程")[0]["id"]
    with pytest.raises(LibraryError, match="INVALID_PATH"):
        library("create", rid, path, "directory")
    assert library("list", rid) == []


def test_moving_directories_never_matches_wildcards_or_overwrites(library):
    rid = library("pickRoots", "课程")[0]["id"]
    for parent in ("A_😊", "AB😊", "A%😊", "A_😊2"):
        library("create", rid, parent, "directory")
        library("create", rid, parent + "/子目录", "directory")
        library("create", rid, parent + "/子目录/内容.md")
    guard = _guard(library, rid, "A_😊")
    with pytest.raises(LibraryError, match="EXISTS"):
        library("move", rid, "A_😊", "AB😊", guard)
    with pytest.raises(LibraryError, match="INVALID_PATH"):
        library("move", rid, "A_😊", "A_😊/子目录/下级", guard)
    with pytest.raises(LibraryError, match="MISSING"):
        library("move", rid, "A_😊", "不存在/内容", guard)
    library("move", rid, "A_😊", "移动", guard)
    library("trash", rid, "A%😊", _guard(library, rid, "A%😊"))
    for parent in ("移动", "AB😊", "A_😊2"):
        assert library("read", rid, parent + "/子目录/内容.md")["path"] == parent + "/子目录/内容.md"
    assert len(library("list", rid)) == 3


def test_size_and_count_limits_rollback_and_leave_other_accounts_alone(library, monkeypatch):
    monkeypatch.setattr(storage, "MAX_TOTAL", 8)
    monkeypatch.setattr(storage, "MAX_ASSET", 6)
    monkeypatch.setattr(storage, "MAX_TEXT", 4)
    monkeypatch.setattr(storage, "MAX_ROOTS", 1)
    monkeypatch.setattr(storage, "MAX_ENTRIES", 2)
    root = library("pickRoots", "笔记")[0]["id"]
    with pytest.raises(LibraryError, match="LIMIT"):
        library("pickRoots", "额外")
    library("importFile", root, "a.md", encoded(b"123"))
    with pytest.raises(LibraryError, match="TOO_LARGE"):
        library("importFile", root, "b.png", encoded(b"1234567"))
    with pytest.raises(LibraryError, match="TOO_LARGE"):
        library("importFile", root, "b.md", encoded(b"12345"))
    with pytest.raises(LibraryError, match="LIMIT"):
        library("importFile", root, "b.png", encoded(b"123456"))
    assert [item["path"] for item in library("list", root)] == ["a.md"]
    library("importFile", root, "b.png", encoded(b"12345"))
    with pytest.raises(LibraryError, match="LIMIT"):
        library("create", root, "c.md")
    first = library("read", root, "a.md")
    with pytest.raises(LibraryError, match="LIMIT"):
        library("save", root, "a.md", "X", first["revision"])
    assert first == library("read", root, "a.md")
    other = library("pickRoots", "笔记", owner="account B")[0]["id"]
    library("importFile", other, "a.md", encoded(b"123"), owner="account B")
    library("trash", root, "b.png", _guard(library, root, "b.png"))
    library("save", root, "a.md", "1234", first["revision"])


def test_guards_include_every_descendant_but_exclude_unrelated_entries(library):
    root = library("pickRoots", "样本")[0]["id"]
    path = "章/小节/正文.md"
    library("create", root, "章", "directory")
    library("create", root, "章/小节", "directory")
    library("create", root, "章外.md")
    sibling = _guard(library, root, "章外.md")
    empty = _guard(library, root, "章")
    library("create", root, path)
    old = {p: _guard(library, root, p) for p in ("", "章", "章/小节", path)}
    assert old["章"] != empty
    doc = library("read", root, path)
    saved = library("save", root, path, "新版本", doc["revision"])
    for p, guard in old.items():
        assert _guard(library, root, p) != guard
    for args in (
        ("forgetRoot", root, old[""]), ("move", root, "章", "第二章", old["章"]),
        ("trash", root, "章/小节", old["章/小节"]), ("copy", root, path, "副本.md", old[path]),
    ):
        with pytest.raises(LibraryError, match="STALE_ENTRY"):
            library(*args)
    assert library("read", root, path) == saved
    chapter_guard = _guard(library, root, "章")
    library("trash", root, "章外.md", sibling)
    assert _guard(library, root, "章") == chapter_guard
    library("move", root, path, "章/小节/改名.md", _guard(library, root, path))
    assert _guard(library, root, "章") != chapter_guard
    library("trash", root, "章/小节/改名.md", _guard(library, root, "章/小节/改名.md"))
    assert _guard(library, root, "章") == empty
    library("trash", root, "章/小节", _guard(library, root, "章/小节"))
    library("create", root, "章/小节", "directory")
    with pytest.raises(LibraryError, match="STALE_ENTRY"):
        library("trash", root, "章", empty)
    with pytest.raises(LibraryError, match="INVALID_PATH"):
        library("trash", root, "", _guard(library, root))


def test_competing_moves_only_one_guard_succeeds(library):
    root = library("pickRoots", "样本")[0]["id"]
    library("create", root, "a.md")
    guard = _guard(library, root, "a.md")

    def attempt(target):
        try:
            return library("move", root, "a.md", target, guard)["path"]
        except LibraryError as error:
            assert error.status == 409 and str(error).startswith("STALE_ENTRY")
            return None

    with ThreadPoolExecutor(2) as pool:
        attempts = list(pool.map(attempt, ["甲.md", "乙.md"]))
    assert attempts.count(None) == 1
    assert [row["path"] for row in library("list", root)] == list(filter(None, attempts))


def test_simultaneous_save_one_writer_wins(library):
    root = library("pickRoots", "样本")[0]["id"]
    library("create", root, "a.md")
    first = library("read", root, "a.md")

    def attempt(text):
        try:
            return library("save", root, "a.md", text, first["revision"])
        except LibraryError as error:
            assert error.status == 409 and str(error).startswith("CONFLICT")
            return None

    with ThreadPoolExecutor(2) as pool:
        attempts = list(pool.map(attempt, ["甲", "乙"]))
    assert attempts.count(None) == 1
    assert library("read", root, "a.md") in attempts
    assert len(library("history", root, first["documentId"])) == 2


def test_only_static_svg_can_be_imported_saved_or_used_as_media(library):
    rid = library("pickRoots", "图例")[0]["id"]
    valid = ('<?xml version="1.0" encoding="UTF-8"?>'
             '<svg xmlns="http://www.w3.org/2000/svg"><!-- example -->'
             '<style>.node{fill:url(#paint)}</style><defs><linearGradient id="paint"/></defs>'
             '<circle id="node" r="10"/><use href="#node"/></svg>')
    library("importFile", rid, "折线图.svg", encoded(valid.encode()))
    rev = library("read", rid, "折线图.svg")["revision"]
    for markup in (
        "<svg><script/></svg>", '<svg onload="alert(1)"/>', "<svg><foreignObject/></svg>",
        '<svg><a href="&#x68;ttps://example.org"/></svg>',
        '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="not-local.svg"/></svg>',
        '<svg><rect style="fill:url(https://example.org/x)"/></svg>',
        '<svg><style>@import "https://example.org/x";</style></svg>',
        '<svg><style>.node{fill:u&#114;l(https://example.org/x)}</style></svg>',
        '<svg xml:base="https://example.org/"><use href="#x"/></svg>',
        '<svg><animate attributeName="href"/></svg>', '<svg><set attributeName="href"/></svg>',
        '<!DOCTYPE svg><svg/>', '<?xml-stylesheet href="sheet.css"?><svg/>',
        '<svg><rect></svg>', '<html/>', '<svg xmlns="http://www.w3.org/1999/xhtml"/>',
    ):
        with pytest.raises(LibraryError, match="静态 SVG"):
            library("importFile", rid, "拒绝.svg", encoded(markup.encode()))
        with pytest.raises(LibraryError, match="静态 SVG"):
            library("save", rid, "折线图.svg", markup, rev)
    assert library("readAsset", rid, "折线图.svg")["base64"] == encoded(valid.encode())
    assert library("read", rid, "折线图.svg")["revision"] == rev
    code = b"<svg><script/></svg>"
    library("importFile", rid, "code.txt", encoded(code))
    export = library("readAsset", rid, "code.txt")
    assert export["mime"] == "text/plain" and export["base64"] == encoded(code)
    with pytest.raises(LibraryError, match="FORMAT"):
        library("copy", rid, "code.txt", "拒绝.svg", _guard(library, rid, "code.txt"))


def test_shared_reference_example(library):
    from pathlib import Path
    import json

    fixture = Path(__file__).resolve().parents[3] / "docs/development/note-reference-example.json"
    data = json.loads(fixture.read_text(encoding="utf-8"))
    library("pickRoots", data["folder"])
    a, b = (root["id"] for root in library("pickRoots", data["folder"]))
    for root in [a, b]:
        for key, text in [("path", "text"), ("asset", "svg")]:
            library("importFile", root, data[key], encoded(data[text].encode()))
    doc = library("read", a, data["path"])
    pic = library("readAsset", a, data["asset"])
    assert doc["documentId"] != library("read", b, data["path"])["documentId"]
    assert pic["assetId"] != library("readAsset", b, data["asset"])["assetId"]
    assert pic["path"] == data["asset"]
    library("save", a, data["path"], data["next"], doc["revision"])
    library("move", a, data["path"], data["moved"], _guard(library, a, data["path"]))
    assert library("readById", a, doc["documentId"], doc["revision"]) == {**doc, "path": data["moved"]}
    with pytest.raises(LibraryError, match="MISSING"):
        library("readById", b, doc["documentId"], doc["revision"])
    with pytest.raises(LibraryError, match="CONFLICT"):
        library("save", a, data["moved"], data["text"], doc["revision"])
    image = library("read", a, data["asset"])
    library("save", a, data["asset"], data["svg"].replace("10", "9"), image["revision"])
    updated = library("readAsset", a, data["asset"])
    assert updated["assetId"] == pic["assetId"]
    assert updated["revision"] != pic["revision"]
