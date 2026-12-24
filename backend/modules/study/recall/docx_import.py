"""Read DOCX text and retain embedded raster figures without opening external links."""

import base64
import io
import posixpath
import re
import unicodedata
import uuid
import zipfile
from collections import Counter
from dataclasses import dataclass
from urllib.parse import unquote
from xml.etree import ElementTree

from . import omml

WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
MC = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"
W = f"{{{WORD_NS}}}"
TEXTBOX = W + "txbxContent"
PARAGRAPHS = f".//{W}body//{W}p"
MAX_DOCUMENT_BYTES = 16 * 1024 * 1024
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_TOTAL_IMAGE_BYTES = 24 * 1024 * 1024
MAX_IMAGE_PIXELS = 20_000_000
RASTER_FORMATS = {"PNG": "image/png", "JPEG": "image/jpeg", "GIF": "image/gif", "WEBP": "image/webp", "BMP": "image/bmp"}
FIGURE_MARKER = re.compile(r"〔DOCX (?:题图|参考图) (F\d+)〕")
FIGURE_OPTION = re.compile(r"见题图\s+(F\d+)\b")
REFERENCE_START = re.compile(
    r"(?:^|(?<=[\s。；;]))\s*(?:[【\[]\s*)?(?:参考答案(?:与解析)?|标准答案|答案与解析|答案|解题思路|解析|解答|答|解|solution|answer)\s*(?:[】\]]|[:：])",
    re.IGNORECASE,
)
REFERENCE_SECTION = re.compile(
    r"^\s*(?:(?:参考|标准)?答案(?:与解析|及解析|解析|部分|汇总|表)?|参考解析|answer key)\s*(?:[（(][^）)]*[）)])?\s*[:：]?\s*$",
    re.IGNORECASE,
)
QUESTION_SECTION = re.compile(
    r"^\s*(?:[一二三四五六七八九十\d]+[.．、)）]\s*)?(?:试题|题目(?:部分)?|(?:单项|多项)?选择题|填空题|判断题|简答题|计算题|作图题|证明题|编程题|应用题|问答题|论述题)"
    r"(?:\s*[（(][^）)]*[）)])?\s*[:：]?\s*$"
)
CHAPTER_HEADING = re.compile(r"^\s*(?:第[一二三四五六七八九十\d]+章\s|chapter\s+\d+\b)", re.IGNORECASE)
QUESTION_NUMBER = re.compile(r"^\s*(?:第\s*(\d{1,4})\s*题|(\d{1,4})(?:[.、)](?!\d)|\s*$))")
QUESTION_CUE = re.compile(r"[?？]|如下(?:图|表|所示|[：:])|下(?:图|表)给出|(?:假)?设有|下述|试(?:问|求|说明|计算|比较)|内容如下")
FIGURE_INSTRUCTION = (
    "原文图像在其原位置标成「〔DOCX 题图 F001〕」等。若图是本题题干或选项的一部分，"
    "在该题 figureRefs 写对应的 ID，例如 [\"F001\",\"F002\"]。同一原文标记只能对应一道题。"
    "参考答案、解析和来源不明的图不加入 figureRefs。标为「参考图」的图不属于题面。"
    "不要分析占位符中看不见的图形内容。纯图的选项可以写「见题图 F001」，不要编造图中的文字。"
)


@dataclass
class DocxFigures:
    text: str
    assets: list[dict]
    question_refs: dict[str, str]
    explanation_refs: dict[str, str]
    missing: int


def _document(archive):
    info = archive.getinfo("word/document.xml")
    if info.file_size > MAX_DOCUMENT_BYTES:
        raise ValueError("Word 解压后内容过大，请拆分文件")
    root = ElementTree.fromstring(archive.read(info))
    # Resolve the compatibility wrapper once, before either block or run
    # traversal. A DrawingML choice and its VML fallback are the same content.
    for parent in reversed(list(root.iter())):
        if not any(child.tag == MC + "AlternateContent" for child in parent):
            continue
        children = []
        for child in parent:
            if child.tag != MC + "AlternateContent":
                children.append(child)
                continue
            branch = next((choice for choice in child.findall(MC + "Choice")
                           if any(part.tag.endswith(("}t", "}blip", "}imagedata"))
                                  for part in choice.iter())), child.find(MC + "Fallback"))
            if branch is not None:
                children.extend(branch)
        parent[:] = children
    return root


def _run_is_underlined(run) -> bool:
    rpr = run.find(f"{{{WORD_NS}}}rPr")
    if rpr is None:
        return False
    u = rpr.find(f"{{{WORD_NS}}}u")
    if u is not None:
        val = u.get(f"{{{WORD_NS}}}val")
        if val is None or val.lower() != "none":
            return True
    bdr = rpr.find(f"{{{WORD_NS}}}bdr")
    if bdr is not None:
        val = bdr.get(f"{{{WORD_NS}}}val")
        if val and val.lower() not in {"none", "nil"}:
            return True
    return False


_UNDERLINED_SPACE_SEG_RE = re.compile(r"(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])")


def _iter_paragraph_tokens(paragraph):
    """Yield text, images and nested text boxes in source order."""
    prev_was_blank = False

    def flush_run_text(parts, underlined):
        nonlocal prev_was_blank
        if not parts:
            return
        run_text = "".join(parts)
        parts.clear()
        if not run_text:
            return
        if underlined and not run_text.strip():
            if not prev_was_blank:
                yield ("text", "______")
                prev_was_blank = True
        elif underlined and _UNDERLINED_SPACE_SEG_RE.search(run_text):
            replaced = _UNDERLINED_SPACE_SEG_RE.sub("______", run_text)
            if prev_was_blank and replaced.startswith("______"):
                replaced = replaced[len("______"):]
            if replaced:
                yield ("text", replaced)
            prev_was_blank = replaced.endswith("______") if replaced else prev_was_blank
        else:
            prev_was_blank = False
            yield ("text", run_text)

    def run_parts(node):
        # A nested Office Math expression owns its text. Do not also emit its m:t leaves.
        for part in node:
            if part.tag in (omml.OMATH_TAG, TEXTBOX) or part.tag.endswith(("}blip", "}imagedata")) or not len(part):
                yield part
            else:
                yield from run_parts(part)

    def walk(node):
        nonlocal prev_was_blank
        if node.tag == TEXTBOX:
            prev_was_blank = False
            yield ("textbox", node)
            return
        if node.tag == omml.OMATH_TAG:
            prev_was_blank = False
            latex = omml.render_omml(node)
            if latex:
                yield ("text", latex)
            return
        if node.tag.endswith("}r"):
            underlined = _run_is_underlined(node)
            run_text_parts = []
            for child in run_parts(node):
                if child.tag in (omml.OMATH_TAG, TEXTBOX):
                    yield from flush_run_text(run_text_parts, underlined)
                    yield from walk(child)
                elif child.tag.endswith("}t"):
                    run_text_parts.append(child.text or "")
                elif child.tag.endswith("}tab"):
                    run_text_parts.append("\t")
                elif child.tag.endswith("}br"):
                    run_text_parts.append("\n")
                elif child.tag.endswith("}blip"):
                    rel = child.get(f"{{{REL_NS}}}embed") or child.get(f"{{{REL_NS}}}link")
                    if rel:
                        yield from flush_run_text(run_text_parts, underlined)
                        prev_was_blank = False
                        yield ("image", rel)
                elif child.tag.endswith("}imagedata"):
                    rel = child.get(f"{{{REL_NS}}}id")
                    if rel:
                        yield from flush_run_text(run_text_parts, underlined)
                        prev_was_blank = False
                        yield ("image", rel)
            yield from flush_run_text(run_text_parts, underlined)
            return
        for child in node:
            yield from walk(child)

    yield from walk(paragraph)


def _iter_blocks(container):
    for child in container:
        if child.tag == W + "p":
            yield ("p", child)
        elif child.tag == W + "tbl":
            yield ("tbl", child)
        elif child.tag in {W + "sdt", W + "sdtContent", W + "ins", TEXTBOX}:
            yield from _iter_blocks(child)


def _render_blocks(container, render_tokens):
    # A text box has its own paragraphs (and possibly tables). Flush the
    # surrounding run first so question and solution state advances in order.
    def render_paragraph(paragraph, *, in_table=False):
        pieces, tokens = [], []
        for kind, value in _iter_paragraph_tokens(paragraph):
            if kind == "textbox":
                if tokens:
                    pieces.append(render_tokens(tokens, in_table=in_table))
                    tokens = []
                pieces.extend(_render_blocks(value, render_tokens))
            else:
                tokens.append((kind, value))
        if tokens:
            pieces.append(render_tokens(tokens, in_table=in_table))
        return "\n".join(pieces)

    for kind, elem in _iter_blocks(container):
        if kind == "p":
            yield render_paragraph(elem)
        else:
            yield from _extract_table_lines(elem, lambda p: render_paragraph(p, in_table=True))


def _paragraph_text(paragraph):
    return "\n".join(_render_blocks([paragraph], _token_text))


def _token_text(tokens, *, in_table=False):
    return "".join(value for kind, value in tokens if kind == "text")


def _escape_md_cell(text: str) -> str:
    cleaned = re.sub(r"\s*\n\s*", " ", text.strip())
    return cleaned.replace("|", "\\|")


def _table_rows_to_markdown(rows: list[list[str]]) -> list[str]:
    if not rows:
        return []
    col_count = max((len(row) for row in rows), default=0)
    if col_count < 2:
        return [cell for row in rows for cell in row if cell.strip()]
    padded = [row + [""] * (col_count - len(row)) for row in rows]
    header = "| " + " | ".join(_escape_md_cell(c) for c in padded[0]) + " |"
    separator = "| " + " | ".join("---" for _ in range(col_count)) + " |"
    body_lines = ["| " + " | ".join(_escape_md_cell(c) for c in row) + " |" for row in padded[1:]]
    return [header, separator, *body_lines]


def _extract_cell_text(tc, render_paragraph) -> str:
    parts: list[str] = []
    for child in tc:
        if child.tag == f"{{{WORD_NS}}}p":
            text = render_paragraph(child).strip()
            if text:
                parts.append(text)
        elif child.tag == f"{{{WORD_NS}}}tbl":
            for nested_tr in child.findall(f"{{{WORD_NS}}}tr"):
                nested_cells = [_extract_cell_text(nested_tc, render_paragraph) for nested_tc in nested_tr.findall(f"{{{WORD_NS}}}tc")]
                nested_row = " / ".join(c for c in nested_cells if c)
                if nested_row:
                    parts.append(nested_row)
        elif child.tag == f"{{{WORD_NS}}}sdt":
            sdt_content = child.find(f"{{{WORD_NS}}}sdtContent")
            if sdt_content is not None:
                nested = _extract_cell_text(sdt_content, render_paragraph)
                if nested:
                    parts.append(nested)
    # One-column layout tables become plain text, so keep paragraph
    # boundaries there. Markdown cells are flattened by _escape_md_cell.
    return "\n".join(parts)


def _grid_width(element, name, default):
    field = element.find(W + name) if element is not None else None
    try:
        width = int(field.get(W + "val", "")) if field is not None else default
    except ValueError:
        return default
    # Do not let a malformed span expand a tiny XML document into a huge row.
    return width if 0 <= width <= 256 else default


def _extract_table_lines(table, render_paragraph=_paragraph_text) -> list[str]:
    rows: list[list[str]] = []
    vertical = {}
    columns = len(table.findall(W + "tblGrid/" + W + "gridCol"))
    for tr in table.findall(W + "tr"):
        properties = tr.find(W + "trPr")
        cells = [""] * _grid_width(properties, "gridBefore", 0)
        continued = {}
        for tc in tr.findall(W + "tc"):
            props = tc.find(W + "tcPr")
            merge = props.find(W + "vMerge") if props is not None else None
            mode = merge.get(W + "val", "continue") if merge is not None else None
            col = len(cells)
            continuation = mode == "continue" and col in vertical
            span = max(1, _grid_width(props, "gridSpan", vertical[col] if continuation else 1))
            if continuation or mode == "restart":
                continued[col] = span
            cells.append("" if continuation else _extract_cell_text(tc, render_paragraph))
            cells.extend([""] * (span - 1))
        vertical = continued
        cells.extend([""] * _grid_width(properties, "gridAfter", 0))
        if any(cells) or continued:
            columns = max(columns, len(cells))
            if columns * (len(rows) + 1) > 1_000_000:
                raise ValueError("Word 表格过大，请拆分文件")
            rows.append(cells)
    if rows:
        rows[0].extend([""] * (columns - len(rows[0])))
    return _table_rows_to_markdown(rows)


def extract_docx_text(content):
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            body = _document(archive).find(W + "body")
            return "\n".join(_render_blocks(body, _token_text)) if body is not None else ""
    except (zipfile.BadZipFile, KeyError, ElementTree.ParseError) as error:
        raise ValueError("无法读取 Word 文件，请确认文件为有效的 docx") from error


def _image_relationships(archive):
    try:
        info = archive.getinfo("word/_rels/document.xml.rels")
        if info.file_size > 1024 * 1024:
            return {}
        rels = ElementTree.fromstring(archive.read(info))
    except (KeyError, ElementTree.ParseError):
        return {}
    paths = {}
    for rel in rels:
        if not rel.get("Type", "").endswith("/image") or rel.get("TargetMode", "").lower() == "external":
            continue
        target = unquote(rel.get("Target", ""))
        path = posixpath.normpath(target.lstrip("/") if target.startswith("/") else posixpath.join("word", target))
        if path.startswith("word/media/"):
            paths[rel.get("Id")] = path
    return paths


def _read_asset(archive, path, remaining):
    if not path:
        return None, 0
    try:
        from PIL import Image
    except ImportError:
        return None, 0
    try:
        info = archive.getinfo(path)
        if not 0 < info.file_size <= min(remaining, MAX_IMAGE_BYTES):
            return None, 0
        data = archive.read(info)
        with Image.open(io.BytesIO(data)) as image:
            mime = RASTER_FORMATS.get(image.format)
            width, height = image.size
            if not mime or width * height > MAX_IMAGE_PIXELS:
                return None, 0
            image.verify()
    except (KeyError, OSError, ValueError, Image.DecompressionBombError):
        return None, 0
    encoded = base64.b64encode(data).decode("ascii")
    return {
        "id": f"docx_{uuid.uuid4().hex}",
        "dataUrl": f"data:{mime};base64,{encoded}",
        "mimeType": mime,
        "width": width,
        "height": height,
    }, len(data)


def extract_docx_figures(content, *, mark_missing=False):
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            body = _document(archive).find(W + "body")
            relationships = _image_relationships(archive)
            assets_by_path, question_refs, explanation_refs = {}, {}, {}
            lines = []
            in_solution = answer_section = False
            previous_number = None
            missing = seen = total_bytes = 0

            def render_tokens(tokens, *, in_table):
                nonlocal missing, seen, total_bytes, in_solution, answer_section, previous_number
                text = _token_text(tokens)
                if REFERENCE_SECTION.fullmatch(text):
                    answer_section = True
                elif QUESTION_SECTION.fullmatch(text) or CHAPTER_HEADING.match(text):
                    in_solution = answer_section = False
                    previous_number = None
                number = QUESTION_NUMBER.match(unicodedata.normalize("NFKC", text))
                if number and not answer_section and not (in_table and text.strip().isdigit()):
                    candidate = int(number[1] or number[2])
                    if not in_solution or previous_number is None or candidate == previous_number + 1 or QUESTION_CUE.search(text):
                        previous_number = candidate
                        in_solution = False
                reference = REFERENCE_START.search(text)
                marker = reference.start() + len(reference[0]) - len(reference[0].lstrip()) if reference else None
                fragments = []
                offset = 0
                for tok_kind, value in tokens:
                    if tok_kind == "text":
                        fragments.append(value)
                        offset += len(value)
                        continue
                    rel = value
                    path = relationships.get(rel)
                    if path not in assets_by_path:
                        asset, size = _read_asset(archive, path, MAX_TOTAL_IMAGE_BYTES - total_bytes)
                        assets_by_path[path] = asset
                        total_bytes += size
                    asset = assets_by_path[path]
                    if not asset:
                        missing += 1
                        if mark_missing:
                            fragments.append("【原图未读取】")
                        continue
                    seen += 1
                    ref = f"F{seen:03}"
                    # offset counts preceding text. An equal offset places this image before the marker.
                    if answer_section or in_solution or (marker is not None and offset > marker):
                        fragments.append(f"〔DOCX 参考图 {ref}〕")
                        explanation_refs[ref] = asset["id"]
                    else:
                        fragments.append(f"〔DOCX 题图 {ref}〕")
                        question_refs[ref] = asset["id"]
                if reference:
                    in_solution = True
                return "".join(fragments)

            if body is not None:
                lines.extend(_render_blocks(body, render_tokens))
    except (zipfile.BadZipFile, KeyError, ElementTree.ParseError) as error:
        raise ValueError("无法读取 Word 文件，请确认文件为有效的 docx") from error
    assets = [asset for asset in assets_by_path.values() if asset]
    return DocxFigures("\n".join(lines), assets, question_refs, explanation_refs, missing)


def _stem_anchor(text):
    text = unicodedata.normalize("NFKC", text)
    text = re.sub(r"^\s*(?:第\s*\d{1,4}\s*题|\d{1,4}[.、)])\s*", "", text)
    return re.sub(r"\s+", "", text).rstrip("。.!?;；:：")


def limit_docx_figure_claims(questions, text):
    visible = set(FIGURE_MARKER.findall(text))
    for question in questions:
        question["figureRefs"] = [ref for ref in question.get("figureRefs", []) if ref in visible]
        for target, field in [(question, "stem"), (question, "raw"), *[(option, "text") for option in question["options"]]]:
            target[field] = FIGURE_MARKER.sub(lambda match: match[0] if match[1] in visible else "", target[field])


def _prompt_text(text):
    reference = REFERENCE_START.search(text)
    return text[:reference.start()] if reference else text


def _figure_source_lines(text):
    """Only explicitly numbered prompts can change ownership inside a data table."""
    for line in text.splitlines():
        table = line.strip().startswith("|") and line.strip().endswith("|")
        cells = re.split(r"(?<!\\)\|", line.strip()[1:-1]) if table else [line]
        for cell in cells:
            clean = FIGURE_MARKER.sub("", cell).strip().replace(r"\|", "|")
            if table and (clean.isdigit() or not QUESTION_NUMBER.match(unicodedata.normalize("NFKC", clean))):
                clean = ""
            yield cell, clean


def _source_matches(lines, stems):
    """Match a flattened model stem against consecutive source paragraphs."""
    matches = []
    for i, (_, clean) in enumerate(lines):
        anchor = _stem_anchor(_prompt_text(clean))
        if anchor and len(stems.get(anchor, ())) != 1 and QUESTION_NUMBER.match(unicodedata.normalize("NFKC", clean)):
            for j in range(i + 1, min(len(lines), i + 16)):
                extra = lines[j][1]
                if (QUESTION_NUMBER.match(unicodedata.normalize("NFKC", extra)) or REFERENCE_START.search(extra)
                        or QUESTION_SECTION.fullmatch(extra) or REFERENCE_SECTION.fullmatch(extra)):
                    break
                if not extra:
                    continue
                extended = _stem_anchor("".join(row[1] for row in lines[i:j + 1]))
                if len(stems.get(extended, ())) == 1:
                    anchor = extended
                    break
        matches.append(anchor)
    return matches


def _strip_markers(text, visible):
    def replace(match):
        return f"见题图 {match[1]}" if match[1] in visible else ""

    return "\n".join(FIGURE_MARKER.sub(replace if row.lstrip().startswith("|") else "", row)
                     for row in text.split("\n")).strip()


def bind_docx_figures(questions, text, question_refs, explanation_refs=None):
    explanation_refs = explanation_refs or {}
    all_refs = {**question_refs, **explanation_refs}
    refs_in_batch = set(FIGURE_MARKER.findall(text)) & all_refs.keys()
    claimed = {}
    stems = {}
    visible_prompt = refs_in_batch & question_refs.keys()
    for index, question in enumerate(questions):
        refs = set(question.pop("figureRefs", []))
        for target, field in [(question, "stem"), (question, "raw"), *[(option, "text") for option in question["options"]]]:
            field_text = target[field]
            field_refs = FIGURE_MARKER.findall(field_text)
            refs.update(field_refs)
            cleaned = _strip_markers(field_text, visible_prompt)
            target[field] = cleaned or " / ".join(f"见题图 {ref}" for ref in field_refs if ref in question_refs and ref in refs_in_batch) or "题目文字待核对"
        for field in ("answer", "explanation"):
            if question.get(field):
                question[field] = FIGURE_MARKER.sub("", question[field]).strip()
        for ref in refs & visible_prompt:
            claimed.setdefault(ref, []).append(index)
        for anchor in {_stem_anchor(question["stem"]), _stem_anchor(question["stem"].split("\n")[0]),
                       _stem_anchor(question["raw"].split("\n")[0])}:
            if anchor:
                stems.setdefault(anchor, []).append(index)
    lines = list(_figure_source_lines(text))
    anchors = _source_matches(lines, stems)
    source_anchors = Counter(anchors)
    current = []
    answer_section = False
    for (line, clean), anchor in zip(lines, anchors, strict=True):
        if REFERENCE_SECTION.fullmatch(clean):
            answer_section = True
            current = []
            continue
        if QUESTION_SECTION.fullmatch(clean) or CHAPTER_HEADING.match(clean):
            answer_section = False
            current = []
            continue
        if answer_section:
            continue
        stem_text = _prompt_text(clean)
        indices = stems.get(anchor, [])
        if len(indices) == 1 and source_anchors[anchor] == 1:
            current = indices
        elif QUESTION_NUMBER.match(unicodedata.normalize("NFKC", stem_text)):
            current = []
        for ref in FIGURE_MARKER.findall(line):
            if ref in refs_in_batch and current:
                claimed[ref] = current
    by_question = {}
    for ref, indices in sorted(claimed.items(), key=lambda item: int(item[0][1:])):
        if len(indices) == 1:
            by_question.setdefault(indices[0], []).append(ref)
    ordered_refs = sorted(all_refs, key=lambda ref: int(ref[1:]))
    document_order = {asset_id: ordinal for ordinal, asset_id in enumerate(dict.fromkeys(all_refs[ref] for ref in ordered_refs))}
    for index, question in enumerate(questions):
        refs = by_question.get(index, [])
        for field, role_refs in (("figureAssetIds", question_refs), ("explanationFigureAssetIds", explanation_refs)):
            asset_ids = set(question.get(field, [])) | {role_refs[ref] for ref in refs if ref in role_refs}
            if asset_ids:
                question[field] = sorted(asset_ids, key=lambda asset_id: document_order.get(asset_id, len(document_order)))
        if question.get("figureAssetIds"):
            positions = {ref: question["figureAssetIds"].index(asset_id) + 1
                         for ref, asset_id in question_refs.items() if asset_id in question["figureAssetIds"]}
            for target, field in [(question, "stem"), (question, "raw"), *[(o, "text") for o in question["options"]]]:
                target[field] = FIGURE_OPTION.sub(
                    lambda match: f"见题图 {positions[match[1]]}" if match[1] in positions else match[0],
                    target[field],
                )
