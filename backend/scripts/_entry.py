"""Backend tool catalogue. Keep listing and dispatch independent of model dependencies."""
import argparse
from importlib import import_module
from pathlib import Path
import runpy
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


def module_name(command: str) -> str:
    group, _ = COMMANDS[command]
    return f"scripts.{group}.{command}"


def legacy(name: str, command: str) -> None:
    """Keep old file invocations and imports, including monkeypatches, on one implementation."""
    if name == "__main__":
        runpy.run_module(module_name(command), run_name="__main__", alter_sys=True)
    else:
        sys.modules[name] = import_module(module_name(command))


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
    if not sys.argv[1:] or sys.argv[1] in ("-h", "--help"):
        parser.print_help()
        return
    command = sys.argv.pop(1)
    if command not in COMMANDS:
        parser.error(f"未知工具 {command!r}，使用 --help 查看可用命令")
    runpy.run_module(module_name(command), run_name="__main__", alter_sys=True)
