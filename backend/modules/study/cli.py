"""Offline question-bank commands. The inspector stays read-only for skills and MCP."""
import argparse
import json
import re
import sys
from pathlib import Path

from .recall import bank_intake as bank
from .bank_offline import export_bank, read_document
from .recall.bank_source import chunk_text
from .recall.formula_check import formula_issues
from .recall.blank_answers import blank_answer_warning, count_blank_slots, normalize_blank_stem_and_answers
from .recall.docx_import import CHAPTER_HEADING, FIGURE_MARKER, REFERENCE_SECTION

REPAIRS = {
    "join_detached_stems": "合并独立题号和题干",
    "join_detached_keys": "合并标答和答案",
    "normalize_numbered_options": "转换数字选项和标答",
    "split_inline_options": "拆分与题干同行的选项",
    "link_answer_table": "按题号关联答案表",
}


def _blank_warnings(lines, fenced):
    # Require a numbered stem and a single adjacent key in a known blank section.
    # Do not interpret a continuation line as a separate answer or a key table as a stem.
    rows = [(i, line.strip()) for i, line in enumerate(lines) if line.strip() and i not in fenced]
    in_blanks = False
    for pos, (i, line) in enumerate(rows):
        heading = bank.SECTION.fullmatch(line)
        if heading or CHAPTER_HEADING.match(line) or (REFERENCE_SECTION.fullmatch(line) and not bank.ANSWER.match(line)):
            in_blanks = bool(heading and heading[1] == "填空")
            continue
        if not in_blanks or pos + 1 == len(rows) or not (question := bank.NUMBER.match(line)):
            continue
        j, key = rows[pos + 1]
        match = bank.ANSWER.match(key)
        if not match or not match[1] or FIGURE_MARKER.search(key) or any(k in fenced for k in range(i + 1, j)):
            continue
        if pos + 2 < len(rows):
            following = rows[pos + 2][1]
            if not (bank.NUMBER.match(following) or bank.SECTION.fullmatch(following)
                    or CHAPTER_HEADING.match(following) or REFERENCE_SECTION.fullmatch(following)
                    or re.match(r"^(?:解析|解题思路)[:：]", following)):
                continue
        stem, groups = normalize_blank_stem_and_answers(question[2], match[1], [])
        warning = blank_answer_warning(stem, match[1], groups)
        if warning:
            yield {"question": question[1], "stemLine": i + 1, "answerLine": j + 1,
                   "slots": count_blank_slots(stem), "answerGroups": len(groups) or 1, "message": warning}


def inspect_file(path: Path) -> dict:
    extension = path.suffix.lower()
    doc = read_document(path)
    docx, inspection = doc.docx, doc.inspection
    text = doc.text
    chunks = chunk_text(text)
    fenced = inspection.fenced
    candidates = [
        {"tool": edit.tool, "startLine": edit.start + 1, "endLine": edit.stop}
        for edit in inspection.edits
    ]
    report = {
        "extension": extension, "bytes": doc.size, "characters": len(text),
        "lines": len(inspection.lines), "sections": len(inspection.sections),
        "estimatedBatches": len(chunks), "batchCharacters": [len(chunk) for chunk in chunks],
        "repairCandidates": candidates,
        "formulaWarnings": inspection.formula_warnings,
        "mathDiagnostics": formula_issues(text),
        **doc.layout(),
        "optionDiagnostics": list(bank.option_diagnostics(inspection.lines, fenced)),
        "figureDiagnostics": [
            {"line": i + 1, "questionFigures": line.count("〔DOCX 题图 "), "referenceFigures": line.count("〔DOCX 参考图 ")}
            for i, line in enumerate(inspection.lines)
            if docx and "〔DOCX 题图 " in line and "〔DOCX 参考图 " in line
        ],
        "blankWarnings": list(_blank_warnings(inspection.lines, fenced)),
    }
    if docx:
        report["docx"] = {"questionFigures": len(docx.question_refs), "referenceFigures": len(docx.explanation_refs),
                          "missingFigures": docx.missing, "annotatedLayoutEligible": inspection.fast}
    return report


def _summary(report):
    print(f"提取文本共 {report['lines']} 行，{report['characters']} 字符，识别到 {report['sections']} 个章节标题。")
    print(f"按原文预计分为 {report['estimatedBatches']} 批，批次数不代表题数。")
    if docx := report.get("docx"):
        print(f"Word 题图 {docx['questionFigures']} 处，参考图 {docx['referenceFigures']} 处，"
              f"未读取 {docx['missingFigures']} 处。")
    for item in report["optionDiagnostics"]:
        status = "已统一全角标号" if item["status"] == "normalized" else "标号不完整或重复，待核对"
        print(f"  第 {item['stemLine']} 行选项 {item['labels']}，{status}。")
    for item in report["figureDiagnostics"]:
        print(f"  第 {item['line']} 行按解答标记分开题图 {item['questionFigures']} 张和解析图 {item['referenceFigures']} 张。")
    if pdf := report.get("pdf"):
        print(f"PDF 共 {pdf['pages']} 页，双栏 {len(pdf['columnPages'])} 页，表格 {pdf['tables']} 张，矢量空位 {pdf['vectorBlanks']} 处。")
        for item in pdf["warnings"]:
            print(f"  第 {item['page']} 页  {item['message']}")
    if set(report["mathDiagnostics"]) - {"omml"}:
        print("公式分隔符或花括号可能不匹配，请按题复核。")
    for item in report["formulaWarnings"]:
        print(f"  第 {item['line']} 行有 {item['count']} 处 Word 公式待核对，请对照原件。")
    print(f"可修复位置 {len(report['repairCandidates'])} 处，未修改文件。")
    for item in report["repairCandidates"]:
        print(f"  第 {item['startLine']}–{item['endLine']} 行  {REPAIRS.get(item['tool'], item['tool'])}")
    print(f"填空疑点 {len(report['blankWarnings'])} 处（仅核对填空题分区中有独立标答的编号题）。")
    for item in report["blankWarnings"]:
        print(f"  第 {item['stemLine']} 行题干，第 {item['answerLine']} 行标答  {item['message']}")


def add_bank_actions(commands, *, standalone=False):
    for name, help_text in (
        ("inspect", "离线检查题库结构，不上传、不修改文件"),
        ("import", "从原件生成本机可导入的题库包"),
        ("repair", "从原件执行有依据的结构修复并生成新题库包"),
        ("eval", "按标注清单离线评测导入质量"),
    ):
        action = commands.add_parser(name, help=help_text)
        action.add_argument("file", type=Path, help="含 manifest.json 的目录" if name == "eval"
                            else "TXT、Markdown、DOCX 或文字层 PDF")
        if name in {"import", "repair"}:
            action.add_argument("--out", type=Path, required=True, help="新建 .frameseek.json 文件，已有文件不覆盖")
        if name == "import":
            action.add_argument("--repair", action="store_true", help="应用有原文证据的修复并复检")
        if standalone:
            action.add_argument("--json", action="store_true", help="输出 JSON 报告")


def run_action(args):
    if args.action == "inspect":
        return inspect_file(args.file)
    if args.action == "eval":
        from .bank_eval import evaluate
        return evaluate(args.file)
    return export_bank(args.file, args.out, repair=args.action == "repair" or args.repair)


def main(argv=None):
    parser = argparse.ArgumentParser(description="本地题库工具")
    add_bank_actions(parser.add_subparsers(dest="action", required=True), standalone=True)
    args = parser.parse_args(argv)
    try:
        report = run_action(args)
    except (OSError, RuntimeError, ValueError) as exc:
        message = str(exc) if isinstance(exc, ValueError) else "文件无法读写，请检查权限与文件格式"
        print(json.dumps({"error": message}) if args.json else message, file=sys.stderr)
        return 1
    if args.json or args.action == "eval":
        # Redirected Windows streams may use a legacy code page. JSON escapes round-trip losslessly.
        print(json.dumps(report, ensure_ascii=args.json, indent=None if args.json else 2),
              file=sys.stdout if report.get("passed", True) else sys.stderr)
    elif args.action == "inspect":
        _summary(report)
    else:
        print(f"已生成 {report['questionCount']} 道题，可练 {report['ready']} 道，待核对 {len(report['needsReview'])} 道。")
        print(f"应用 {len(report['repairs'])} 处修复，未定位图片 {report['unassignedFigures']} 张，未读取 {report['missingFigures']} 处。")
        if report["unmatchedNumberedLines"]:
            print("以下编号行没有匹配到题目，请对照原件：" + "、".join(map(str, report["unmatchedNumberedLines"])))
        if report["unlinkedAnswerTableLine"]:
            print(f"第 {report['unlinkedAnswerTableLine']} 行起的答案表未回填。")
        for warning in report.get("pdf", {}).get("warnings", []):
            print(f"第 {warning['page']} 页  {warning['message']}")
        for item in report["needsReview"]:
            print(f"第 {item['index']} 题  {' '.join(item['issues'])}")
    return 0 if report.get("passed", True) else 1


if __name__ == "__main__":
    raise SystemExit(main())
