"""Create a CSV run sheet or check a completed CSV/XLSX against #356. Python 3.9+."""

import argparse
import csv
import posixpath
import re
import sys
from collections import Counter
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

GROUPS = {
    "P0": "ROUTE RETRY SCOPE CLIP SOURCE COMPAT".split(),
    "P1": "FLOW TRACE FIND UX COST".split(),
    "P2": "EVENT LONG CLOUD".split(),
}
HEAD = "编号 阶段 冒烟 输入或操作 通过条件 状态 实际结果 证据索引 环境 缺陷与复测 验证方式 素材 必留证据".split()
META = ["候选版本", "批次"]
STATES = ("未执行", "通过", "失败", "阻塞")
CATALOG = Path(__file__).with_name("cases.md")


def catalog(path=CATALOG):
    cases, counts = {}, Counter()
    stage = group = ""
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("## "):
            stage, group, _ = line[3:].split(" · ")
            if group not in GROUPS.get(stage, []) or group in counts:
                raise ValueError(f"未知或重复分组 {stage} {group}")
            counts[group] = 0
        if not line.startswith("|") or line.startswith(("| 编号 |", "| --- |")):
            continue
        fields = [value.strip() for value in line.strip("|").split("|")]
        key, smoke, method, sample, action, expected, evidence = fields
        counts[group] += 1
        if not stage or key != f"{group}-{counts[group]:02d}" or key in cases:
            raise ValueError(f"编号重复、错误或不连续 {key}")
        if not all(fields) or smoke not in ("是", "否") or (smoke == "是" and stage != "P0"):
            raise ValueError(f"{key} 存在空字段或冒烟标记错误")
        cases[key] = dict(zip(HEAD, (key, stage, smoke, action, expected, "未执行",
                                     "", "", "", "", method, sample, evidence)))
    for stage, groups in GROUPS.items():
        for group in groups:
            if not counts[group]:
                raise ValueError(f"{stage} 缺少用例组 {group}")
            if stage == "P0" and not any(k.startswith(group + "-") and v["冒烟"] == "是"
                                          for k, v in cases.items()):
                raise ValueError(f"{group} 缺少冒烟用例")
    return cases


def selected(row, stage):
    if stage == "smoke":
        return row["冒烟"] == "是"
    return row["阶段"] <= stage


def create(path, cases, build, run):
    if path.suffix.lower() != ".csv":
        raise ValueError("init 只新建 CSV，使用 Excel 模板时请另存副本")
    with path.open("x", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=HEAD + META)
        writer.writeheader()
        for row in cases.values():
            writer.writerow(dict(row, 候选版本=build, 批次=run))


def read_xlsx(path):
    # Read input cells directly. Do not rely on formula caches, row order or sheet numbers.
    with ZipFile(path) as archive:
        def xml(name):
            return ET.fromstring(archive.read(name))

        links = {x.get("Id"): x.get("Target") for x in xml("xl/_rels/workbook.xml.rels")}
        rel = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
        paths = {s.get("name"): posixpath.normpath(posixpath.join("xl", links[s.get(rel)])).lstrip("/")
                 for s in xml("xl/workbook.xml").findall(".//{*}sheet")}

        def plain(node):
            return "".join(t.text or "" for t in node.iterfind(".//{*}t"))

        strings = []
        if "xl/sharedStrings.xml" in archive.namelist():
            strings = [plain(x) for x in xml("xl/sharedStrings.xml")]

        def cells(sheet):
            for row in xml(paths[sheet]).iterfind(".//{*}sheetData/{*}row"):
                data = {}
                for cell in row.findall("{*}c"):
                    ref = cell.get("r")
                    col = ref.rstrip("0123456789")
                    if cell.find("{*}f") is not None:
                        continue
                    value = cell.findtext("{*}v") or ""
                    kind = cell.get("t")
                    if kind == "s":
                        value = strings[int(value)]
                    elif kind == "inlineStr":
                        value = plain(cell)
                    elif kind == "e":
                        raise ValueError(f"{sheet} {ref} 含错误值")
                    data[col] = value
                yield int(row.get("r")), data

        meta = dict(cells("阶段总览"))[4]
        for number, row in cells("执行清单"):
            fields = [row.get(c, "") for c in "ABCDEFGHIJKLM"]
            if number == 4 and fields != HEAD:
                raise ValueError("执行清单表头已改变")
            if number > 4 and any(fields):
                yield dict(zip(HEAD + META, fields + [meta.get("B", ""), meta.get("G", "")]))


def read_rows(path):
    if path.suffix.lower() == ".xlsx":
        yield from read_xlsx(path)
    elif path.suffix.lower() == ".csv":
        with path.open(encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            if reader.fieldnames != HEAD + META:
                raise ValueError("CSV 表头不符，请用 init 生成")
            yield from reader
    else:
        raise ValueError("只支持本方案的 CSV 或 XLSX")


def check(cases, rows, stage, build, run, root):
    root = root.resolve()
    seen, counts, errors = set(), Counter(), []
    for raw in rows:
        if None in raw or None in raw.values():
            raise ValueError("行列数不符")
        row = {k: v.strip() for k, v in raw.items()}
        key = row["编号"]
        if key not in cases or key in seen:
            raise ValueError(f"未知或重复编号 {key!r}")
        seen.add(key)
        if row["候选版本"] != build or row["批次"] != run:
            raise ValueError(f"{key} 候选版本或批次不符")
        for col in HEAD[:5] + HEAD[10:]:
            if row[col] != cases[key][col]:
                raise ValueError(f"{key} 的{col}与当前用例不符")
        if row["状态"] not in STATES:
            raise ValueError(f"{key} 状态无效")
        if not selected(cases[key], stage):
            continue
        state = row["状态"]
        if state == "通过":
            missing = [col for col in ("环境", "实际结果", "证据索引") if not row[col]]
            if missing:
                state = "缺记录"
                errors.append(f"{key} 缺少{'、'.join(missing)}")
            else:
                item = (root / row["证据索引"]).resolve()
                if (Path(row["证据索引"]).is_absolute() or root not in item.parents
                        or not item.is_file() or not item.stat().st_size):
                    state = "缺记录"
                    errors.append(f"{key} 证据文件为空、越界或不存在")
        else:
            errors.append(f"{key} {state}")
        counts[state] += 1
    absent = cases.keys() - seen
    if absent:
        raise ValueError("缺失编号 " + "、".join(sorted(absent)))
    return counts, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("catalog", help="检查分组、编号和必填列，列出累计用例数")
    for name in ("init", "check"):
        cmd = sub.add_parser(name)
        cmd.add_argument("file", type=Path)
        cmd.add_argument("--build", required=True, help="候选版本标识，须与实际版本清单对应")
        cmd.add_argument("--run", required=True, help="本轮唯一批次")
        if name == "check":
            cmd.add_argument("--stage", required=True, choices=["smoke", *GROUPS])
            cmd.add_argument("--evidence-dir", type=Path, help="证据目录，默认是结果文件所在目录")
    args = parser.parse_args()
    cases = catalog()
    if args.action == "catalog":
        for stage in ["smoke", *GROUPS]:
            print(stage, sum(selected(row, stage) for row in cases.values()))
        return 0
    for value in (args.build, args.run):
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.+-]{0,159}", value):
            raise ValueError("版本、批次请以字母或数字开头，仅使用 ASCII 字母、数字、_ . + -")
    if args.action == "init":
        create(args.file, cases, args.build, args.run)
        print(f"新建 {len(cases)} 行，全部未执行")
        return 0
    counts, errors = check(cases, read_rows(args.file), args.stage, args.build, args.run,
                           args.evidence_dir or args.file.parent)
    print(args.stage, "应验", sum(counts.values()),
          " ".join(f"{s} {counts[s]}" for s in (*STATES, "缺记录")))
    if errors:
        print("未通过记录检查\n" + "\n".join(errors))
        return 1
    print("记录齐全。仍须人工复核证据内容、红线及指标。")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, KeyError, IndexError, ValueError, BadZipFile, ET.ParseError, csv.Error) as error:
        print(f"检查中止　{error}", file=sys.stderr)
        sys.exit(2)
