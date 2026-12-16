"""Offline intake. Only the explicit CLI action may publish a new archive."""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import time
from bisect import bisect_right
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from .recall import bank_intake as bank
from .recall.bank_source import MAX_FILE_BYTES, TEXT_EXTENSIONS, extract_text
from .recall.config import IMAGE_EXTENSIONS
from .recall.visual_document import FIGURE_FIELDS, VisualDocument, read_visual_document
from .recall.docx_import import DocxFigures, FIGURE_MARKER, REFERENCE_SECTION, extract_docx_figures
from .recall.formula_check import question_math_issues

MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
ROOT = Path(__file__).resolve().parents[3]


@dataclass
class Document:
    size: int
    text: str
    inspection: bank.SourceInspection
    docx: DocxFigures | None
    pdf: VisualDocument | None

    def layout(self):
        if not self.pdf:
            return {}
        pdf = self.pdf
        return {"pdf": {"pages": pdf.pages, "columnPages": pdf.column_pages, "tables": pdf.tables,
                        "vectorBlanks": pdf.vector_blanks, "warnings": pdf.warnings,
                        "ocrPages": pdf.scans, "figureAssets": len(pdf.assets), "unresolvedFigurePages": pdf.missing}}


def read_document(path: Path, *, mark_missing=False) -> Document:
    extension = path.suffix.lower()
    if extension not in TEXT_EXTENSIONS | IMAGE_EXTENSIONS | {".pdf"}:
        raise ValueError("仅支持 .txt、.md、.markdown、.docx、.pdf 和单页图片")
    if not path.is_file():
        raise ValueError("请指定存在的普通文件")
    with path.open("rb") as source:
        content = source.read(MAX_FILE_BYTES + 1)
    if len(content) > MAX_FILE_BYTES:
        raise ValueError("文件超过 25 MiB，请拆分后检查")
    docx = extract_docx_figures(content, mark_missing=mark_missing) if extension == ".docx" else None
    pdf = read_visual_document(content, extension) if extension not in TEXT_EXTENSIONS else None
    text = docx.text if docx else pdf.text if pdf else extract_text(content, extension)
    return Document(len(content), text, bank.SourceInspection(text, allow_annotated=bool(docx)), docx, pdf)


def _parse(text: str) -> list[dict]:
    # Run the same parser and KaTeX rules as the app. No user path or source text in argv.
    node = shutil.which("node")
    if not node:
        raise ValueError("离线切题需要 Node.js 22.18 或更新版本")
    packed = ROOT / "bin" / "bank-parser.mjs"
    entry = ROOT / "front/study/scripts/bank-source.mjs"
    command = [node, packed] if packed.is_file() else [node, "--experimental-strip-types", entry]
    try:
        result = subprocess.run(command, input=text.encode(), capture_output=True, timeout=45, cwd=ROOT)
    except subprocess.TimeoutExpired:
        raise ValueError("离线切题超时，请拆分文件") from None
    if result.returncode:
        raise ValueError("无法运行学习练习切题器，请检查 Node.js 22.18+ 和 front/study 依赖")
    rows = json.loads(result.stdout)
    if not rows:
        raise ValueError("未识别到题目，请检查题号、题型分区与标答")
    return rows


def _word_lines(lines):
    # An image immediately before 解： belongs to the prompt. Keep the key at line start.
    for index, line in enumerate(lines):
        if not FIGURE_MARKER.search(line):
            continue
        prefix = re.match(r"^(?:\s*〔DOCX 题图 F\d+〕)+", line)
        if prefix and bank.ANSWER.match(line[prefix.end():]):
            line = prefix[0] + "\n" + line[prefix.end():]
        if index and (number := bank.BARE_NUMBER.fullmatch(lines[index - 1])) and prefix:
            lines[index - 1] = ""
            line = number[1] + "．" + line
        lines[index] = line


def _bind(question, docx):
    # The local parser preserves raw source blocks, so no fuzzy stem matching is needed.
    refs = FIGURE_MARKER.findall(question["raw"])
    for key, roles in zip(FIGURE_FIELDS, (docx.question_refs, docx.explanation_refs)):
        ids = list(dict.fromkeys(roles[r] for r in refs if r in roles))
        if ids:
            question[key] = ids

    def clean(text):
        return FIGURE_MARKER.sub("", text).strip()

    for field in ("raw", "stem", "answer", "explanation", "passage"):
        if question.get(field):
            question[field] = clean(question[field])

    def option_image(match):
        asset = docx.question_refs.get(match[1])
        images = question.get("figureAssetIds", [])
        return f"见题图 {images.index(asset) + 1}" if asset in images else ""

    # The text parser treats a separate diagram after a list of text choices
    # as a continuation of the last option. Its asset already belongs to the
    # question. Preserve inline, image-only and per-option references.
    options = question["options"]
    if len(options) > 1 and not any(FIGURE_MARKER.search(o["text"]) for o in options[:-1]):
        prefix, _, last_line = options[-1]["text"].rpartition("\n")
        marker = FIGURE_MARKER.fullmatch(last_line.strip())
        if marker and marker[1] in docx.question_refs and prefix.strip() and not FIGURE_MARKER.search(prefix):
            options[-1]["text"] = prefix.rstrip()

    for option in options:
        option["text"] = FIGURE_MARKER.sub(option_image, option["text"]).strip()
    if not question["stem"]:
        question["stem"] = "题目见原图" if question.get("figureAssetIds") else "题目文字待核对"


def _check(row, page_warnings):
    q = row["question"]
    issues = list(page_warnings)
    if bank.unusable_question(q["stem"], []) and not (q.get("figureAssetIds") and q["answer"]):
        issues.append("题干缺失，请对照原件。")
    if "【原图未读取】" in q["raw"]:
        issues.append("题目引用的原图无法读取。")
    if not q.get("figureAssetIds") and row.get("needsConditionImage"):
        issues.append("题干引用的图表未定位。")
    if row["incompleteOptions"] or q.get("optionNeedsReview"):
        q["optionNeedsReview"] = True
        issues.append("选项缺失或重复。")
    if not q["answer"].strip():
        issues.append("缺少标答。")
    elif not row["confirmed"] or q.get("answerNeedsReview"):
        issues.append("答案与题型、选项或空位不匹配。")
    if not q.get("answerSource") and q["answer"]:
        issues.append("未找到明确标答标记，请确认推断的答案。")
    if row["invalid"] or question_math_issues(q):
        issues.append("公式标记、结构或语法异常。")
        row["invalid"] = True
    if issues:
        q["answerNeedsReview"] = True
        q["verification"] = {"status": "needs_review", "issues": issues}
        q["warnings"] = list(dict.fromkeys([*issues, *q["warnings"]]))
    return issues


def _separate_keys(lines, fenced):
    """Never pass an unresolved tail consisting entirely of answer keys off as more questions."""
    for i in reversed(range(len(lines))):
        if i in fenced or not REFERENCE_SECTION.fullmatch(lines[i].strip()):
            continue
        tail = "\n".join(lines[i + 1:])
        if bank.TABLE_KEY.search(tail) and not bank.TABLE_KEY.sub("", tail).strip(" \n\t,，;；"):
            return i
        break
    return len(lines)


def _numbered_coverage(lines, rows, fenced, origins, *, repair):
    # The annotated parser may omit a block in a mix of keyed and unkeyed prompts.
    # Account for repeated numbers without assuming a numbering scheme across chapters.
    def anchor(line):
        return "".join(line.split())

    positions = [i for i, line in enumerate(lines) if i not in fenced and bank.NUMBER.match(line)]
    source_counts = Counter(anchor(lines[i]) for i in positions)
    seen = Counter(anchor(line) for row in rows for line in row["question"]["raw"].splitlines())
    # Insert only an isolated question before a unique, located next row. An answer
    # list, a repeated prompt or an unanchored fragment remains a line diagnostic.
    heads = [anchor(row["question"]["raw"].split("\n", 1)[0]) for row in rows]
    counts = Counter(heads)
    following = {head: i for i, head in enumerate(heads) if counts[head] == 1}
    missing, recovered = [], {}
    for i in positions:
        key = anchor(lines[i])
        if seen[key]:
            seen[key] -= 1
            continue
        next_row = following.get(anchor(lines[i + 1])) if i + 1 < len(lines) else None
        if (not repair or source_counts[key] != 1 or next_row is None or i + 1 in fenced or not lines[i].rstrip().endswith(("？", "?"))
                or source_counts[anchor(lines[i + 1])] != 1 or bank.OPTION_LABEL.search(lines[i])):
            missing.append(origins[i])
            continue
        recovered[next_row] = {"question": {"type": "short", "stem": bank.NUMBER.match(lines[i])[2],
                               "raw": lines[i], "answer": "", "answerSource": "missing", "options": [],
                               "warnings": [], "enabled": True, "confidence": 0.5},
                               "confirmed": False, "incompleteOptions": False, "invalid": False, "tables": []}
    if recovered:
        ordered = []
        for i, row in enumerate(rows):
            if i in recovered:
                ordered.append(recovered[i])
            ordered.append(row)
        rows[:] = ordered
    return missing, len(recovered)


def compile_bank(path: Path, *, repair: bool):
    doc = read_document(path, mark_missing=True)
    current = doc.inspection
    changes = []
    # Map repaired lines back to original lines, including a detached key or inserted key.
    origins = list(range(1, len(current.lines) + 1))
    if repair:
        for _ in range(3):
            if not current.edits:
                break
            lines = current.lines.copy()
            accepted = list(current.selected_edits(current.tools))
            for edit in accepted:
                changes.append({"tool": edit.tool, "startLine": origins[edit.start],
                                "endLine": origins[edit.stop - 1]})
            for edit in reversed(accepted):
                lines[edit.start:edit.stop] = edit.after
                origins[edit.start:edit.stop] = [origins[edit.start]] * len(edit.after)
            current = bank.SourceInspection("\n".join(lines))
    tail = _separate_keys(current.lines, current.fenced)
    lines = current.lines[:tail]
    if doc.docx:
        _word_lines(lines)
    text = "\n".join(lines)
    rows = _parse(text)
    missing, recovered = _numbered_coverage(lines, rows, current.fenced, origins, repair=repair)
    review = []
    questions = []
    cursor = 0
    pdf = doc.pdf
    if pdf:
        pdf.bind([row["question"] for row in rows])
    starts = [0, *(m.end() for m in re.finditer("\n", text))] if pdf and pdf.warnings else []

    def pdf_page(position):
        line = bisect_right(starts, position) - 1
        return bisect_right(pdf.page_starts, origins[line])

    source_id = hashlib.sha256(text.encode()).hexdigest()[:16]
    for index, row in enumerate(rows, 1):
        q = row["question"]
        q["id"] = f"q_{source_id}_{index}"
        warnings = []
        if pdf and pdf.warnings:
            raw = q["raw"].strip()
            offset = text.find(raw, cursor)
            if offset < 0:
                warnings.append("无法定位 PDF 原页，请对照文档。")
            else:
                cursor = offset + len(raw)
                first, last = pdf_page(offset), pdf_page(cursor - 1)
                warnings.extend(item["message"] for item in pdf.warnings if first <= item["page"] <= last)
        if doc.docx:
            _bind(q, doc.docx)
        if issues := _check(row, warnings):
            review.append({"index": index, "issues": issues})
        questions.append(q)

    assets = doc.docx.assets if doc.docx else pdf.assets if pdf else []
    attached = {a for q in questions for field in FIGURE_FIELDS for a in q.get(field, [])}
    unassigned = [a["id"] for a in assets if a["id"] not in attached]
    study = {"title": path.stem, "sourceFile": path.name, "origin": "questions",
             "questions": questions, "unassignedFigureAssetIds": unassigned}
    report = {"recoveredForReview": recovered, "unmatchedNumberedLines": missing,
              "unlinkedAnswerTableLine": origins[tail] if tail < len(origins) else None,
              "questionCount": len(questions), "ready": len(questions) - len(review), "needsReview": review,
              "repairs": changes, "remainingCandidates": len(current.edits), "assets": len(assets),
              "unassignedFigures": len(unassigned), "missingFigures": doc.docx.missing if doc.docx else pdf.missing if pdf else 0,
              **doc.layout()}
    return study, assets, report, rows


def export_bank(path: Path, output: Path, *, repair: bool):
    if output.suffix.lower() != ".json":
        raise ValueError("请用 --out 指定新的 .frameseek.json 文件")
    study, assets, report, _ = compile_bank(path, repair=repair)
    archive = {"format": "frameseek-study-bank", "version": 1, "exportedAt": int(time.time() * 1000),
               "studySet": study, "assets": assets, "intakeReport": report}
    data = json.dumps(archive, ensure_ascii=False, separators=(",", ":")).encode()
    if len(data) > MAX_ARCHIVE_BYTES:
        raise ValueError("题库超过应用的 50 MiB 限制，请拆分原件")
    try:
        stream = output.open("xb")
    except FileExistsError:
        raise ValueError("目标文件已存在，请选择新文件名") from None
    try:
        with stream:
            stream.write(data)
    except OSError:
        output.unlink(missing_ok=True)
        raise
    return report
