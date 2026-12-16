"""FrameSeek's local command line. Only explicit subcommands can access a service."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

from . import desktop
from .desktop import ClientError


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's default includes untrusted tokens (including filenames and query text).
        raise ClientError("invalid_arguments", f"命令参数无效，请运行 {self.prog} --help 查看用法", 2)


def parser():
    root = Parser(prog="frameseek", description="帧寻本机诊断、学习工具与导入任务")
    root.add_argument("--json", action="store_true", help="输出单行 JSON，可放在命令末尾")
    commands = root.add_subparsers(dest="command", required=True)
    doctor = commands.add_parser("doctor", help="检查本机依赖、服务和模型配置，不修改设置")
    tools = commands.add_parser("tools", help="查看工具范围和参数")
    tools.add_subparsers(required=True).add_parser("list").add_argument("--workspace", type=Path)
    bank = commands.add_parser("bank", help="本地题库工具")
    from modules.study.cli import add_bank_actions
    add_bank_actions(bank.add_subparsers(dest="action", required=True))
    skills = commands.add_parser("skills", help="学习技能")
    actions = skills.add_subparsers(dest="action", required=True)
    for name, help_text in (("list", "列出技能"), ("show", "查看说明"), ("run", "执行支持 CLI 的技能")):
        action = actions.add_parser(name, help=help_text)
        action.add_argument("--skills-dir", type=Path, help="附加本机声明式技能目录")
        if name != "list":
            action.add_argument("skill")
        if name == "run":
            inputs = action.add_mutually_exclusive_group(required=True)
            inputs.add_argument("--file", type=Path, help="要检查的本地题库原件")
            inputs.add_argument("--query", help="只填写可公开的检索词")
            action.add_argument("--network", action="store_true", help="允许向检索服务发送公开检索词")
            action.add_argument("--desktop-dir", type=Path, help="读取此桌面用户目录下的联网设置")
    tasks = commands.add_parser("tasks", help="通过任务 ID 查询、取消或恢复本机导入")
    jobs = tasks.add_subparsers(dest="action", required=True)
    local = [doctor]
    for name, help_text in (("show", "查询进度"), ("cancel", "取消任务"), ("resume", "核对原件并恢复任务")):
        job = jobs.add_parser(name, help=help_text)
        job.add_argument("id", help="已知的题库导入任务 ID")
        local.append(job)
        if name == "resume":
            job.add_argument("--file", required=True, type=Path, help="同名、内容一致的原件，会沿用桌面端模型设置")
    for command in local:
        command.add_argument("--port", help="本机服务实际端口")
        command.add_argument("--desktop-dir", type=Path, help="含 desktop-config.json 的桌面用户目录")
    mcp = commands.add_parser("mcp", help="在标准输入输出提供只读的本机题库检查")
    mcp.add_argument("--workspace", required=True, type=Path, help="仅授权访问此目录下的非隐藏普通文件")
    return root


def _run(args):
    if args.command in ("doctor", "tasks"):
        port, source = desktop.port_for(args.port, args.desktop_dir)
        if args.command == "doctor":
            report = desktop.doctor(port, source, args.desktop_dir)
            return report, 0 if report["ok"] else 3
        return {"ok": True, **desktop.tasks(port, args.action, args.id, getattr(args, "file", None))}, 0
    if args.command == "bank" and args.action != "inspect":
        # These user-invoked file commands are never registered as agent tools.
        from modules.study.cli import run_action
        try:
            report = run_action(args)
        except ValueError as error:
            raise ClientError("invalid_file", str(error), 1) from None
        passed = report.get("passed", True)
        return {"ok": passed, "data": report}, 0 if passed else 1
    from . import SkillCatalog, SkillError, build_runtime, run_skill
    if args.command == "tools":
        rt = build_runtime(scene="cli", workspace=args.workspace)
        return {"ok": True, "tools": rt.describe(available_only=False)}, 0
    if args.command == "bank":
        runtime = build_runtime(scene="cli", workspace=args.file.parent)
        result = asyncio.run(runtime.call("bank.inspect", {"path": args.file.name}))
    else:
        try:
            catalog = SkillCatalog(args.skills_dir)
            if args.action == "list":
                skills = [s.model_dump(mode="json") | {"builtin": s.builtin} for s in catalog.skills.values()]
                return {"ok": True, "skills": skills, "issues": catalog.issues}, 0
            skill = catalog.get(args.skill)
            if args.action == "show":
                return {"ok": True, "skill": skill.model_dump(mode="json"), "instructions": skill.instructions}, 0
            if args.file is not None:
                result = asyncio.run(run_skill(skill, {"path": args.file.name}, workspace=args.file.parent,
                                               tool="bank.inspect"))
            else:
                if args.desktop_dir or desktop.BACKEND.parent.name.lower() == "resources":
                    root = args.desktop_dir or desktop.desktop_dir()
                    os.environ.setdefault("GONGJING_CONFIG_DIR", str(root / "config"))
                result = asyncio.run(run_skill(skill, {"query": args.query}, allow_network=args.network,
                                               tool="web.search"))
        except SkillError as exc:
            raise ClientError("invalid_skill", str(exc), 2) from None
    status = 3 if result.error in {"network_disabled", "timeout", "unavailable"} else 1
    return result.as_dict(), 0 if result.ok else status


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    as_json = "--json" in argv
    try:
        args = parser().parse_args([arg for arg in argv if arg != "--json"])
        if args.command == "mcp":
            from .mcp import serve
            asyncio.run(serve(args.workspace, sys.stdin.buffer, sys.stdout.buffer))
            return 0
        data, status = _run(args)
    except ClientError as exc:
        data, status = {"ok": False, "error": exc.code, "message": exc.message}, exc.exit_code
    except ImportError:
        data, status = {"ok": False, "error": "missing_dependency", "message": desktop.INSTALL}, 3
    except (OSError, ValueError, RuntimeError):
        data, status = {"ok": False, "error": "invalid_file", "message": "请检查输入路径、文件类型和权限"}, 2
    stream = sys.stderr if status else sys.stdout
    if as_json:
        # Keep machine-readable output portable across redirected Windows code pages.
        print(json.dumps(data), file=stream)
    elif data.get("message"):
        print(data["message"], file=stream)
    elif data.get("ok") and data.get("audit", {}).get("tool") == "bank.inspect":
        from modules.study.cli import _summary
        _summary(data["data"])
    else:
        print(json.dumps(data, ensure_ascii=False, indent=2), file=stream)
    return status
