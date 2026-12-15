"""Backend tool catalogue. Keep listing and dispatch independent of model dependencies."""
import argparse
from importlib import import_module
from pathlib import Path
import runpy
import stat
import sys

# Direct file execution and "python backend/scripts" place scripts/ on sys.path.
# Keep scripts a namespace package so the repository's scripts.launcher_processes
# remains visible when the server and the desktop launcher share an interpreter.
if __package__ != "scripts":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

COMMANDS = {
    "eval": ("evaluation", "视频问答与工具调用"),
    "intent_eval": ("evaluation", "意图分类"),
    "factcheck_eval": ("evaluation", "科普核验"),
    "step_eval": ("evaluation", "教程步骤卡"),
    "context_terms_eval": ("evaluation", "教程术语与纠错"),
    "eval_recognition": ("evaluation", "离线转写与画面文字评分"),
    "benchmark_recognition": ("evaluation", "本地 CPU 识别基线"),
    "eval_study_verification": ("evaluation", "离线试题核验基准"),
    "vg_gui_bench": ("evaluation", "VG-GUI-Bench 下一步操作"),
    "bench": ("motionbench", "视频动作基准与报告"),
    "ablate": ("motionbench", "逐条经验消融"),
    "calibrate": ("motionbench", "动作读数校准"),
    "experience": ("motionbench", "从训练记录提取经验"),
    "blender_catalog": ("preparation", "生成 Blender 节点目录"),
    "factcheck_draft": ("preparation", "准备待人工复核的核验题"),
    "check_links": ("operations", "核对视频链接与抽帧"),
    "log_stats": ("operations", "汇总日志与调用开销"),
}

# Freeze the compatibility surface. New commands only need a grouped implementation.
_LEGACY = """
    ablate bench benchmark_recognition blender_catalog calibrate check_links
    context_terms_eval eval eval_recognition eval_study_verification experience
    factcheck_draft factcheck_eval intent_eval log_stats step_eval vg_gui_bench
""".split()


def module_name(command: str) -> str:
    group, _ = COMMANDS[command]
    return f"scripts.{group}.{command}"


def legacy(name: str, command: str) -> None:
    """Keep old file invocations and imports, including monkeypatches, on one implementation."""
    if name == "__main__":
        runpy.run_module(module_name(command), run_name="__main__", alter_sys=True)
    else:
        sys.modules[name] = import_module(module_name(command))


def install_legacy() -> int:
    """Recreate the former wrappers only on request, without replacing existing files."""
    pending = {}
    for command in _LEGACY:
        path = Path(__file__).parent / f"{command}.py"
        content = f'''"""Compatibility entry for {module_name(command)}."""
if __package__:
    from ._entry import legacy
else:
    from _entry import legacy

legacy(__name__, "{command}")
'''.encode("utf-8")
        try:
            mode = path.lstat().st_mode
        except FileNotFoundError:
            pending[path] = content
            continue
        if not stat.S_ISREG(mode) or path.read_bytes() != content:
            raise FileExistsError(f"保留已有文件，未安装旧入口：{path}")

    # Check all destinations before writing. Exclusive creation also handles races.
    for path, content in pending.items():
        with path.open("xb") as stream:
            stream.write(content)
    return len(pending)


def main() -> None:
    lines = []
    previous = ""
    for command, (group, text) in COMMANDS.items():
        if group != previous:
            lines.append(f"\n{group}")
            previous = group
        lines.append(f"  {command:25} {text}")
    parser = argparse.ArgumentParser(
        prog="python -m scripts", usage="%(prog)s <command> [options]",
        description="从仓库根目录可使用 python backend/scripts <command> [options]",
        epilog="\n".join(lines), formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--install-legacy", action="store_true", help="在本地恢复 17 个旧版脚本入口")
    if not sys.argv[1:] or sys.argv[1] in ("-h", "--help"):
        parser.print_help()
        return
    command = sys.argv.pop(1)
    if command == "--install-legacy":
        if sys.argv[1:]:
            parser.error("--install-legacy 不接受其他参数")
        try:
            count = install_legacy()
        except OSError as error:
            parser.error(str(error))
        print(f"旧版脚本入口已就绪，本次新增 {count} 个。")
        return
    if command not in COMMANDS:
        parser.error(f"未知工具 {command!r}，使用 --help 查看可用命令")
    runpy.run_module(module_name(command), run_name="__main__", alter_sys=True)
