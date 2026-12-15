# 后端工具

从仓库根目录执行 `python backend/scripts --help`，或在 `backend/` 下执行 `uv run python -m scripts --help`。需要后端依赖时使用已安装依赖的后端虚拟环境。目录帮助只加载 Python 标准库。单个工具的参数、输入输出格式和退出状态由该工具负责。

```sh
# 仓库根目录
python backend/scripts eval_recognition --help

# backend/
uv run python -m scripts benchmark_recognition --help
uv run python -m scripts log_stats --days 1
```

命令行中提供的相对路径基于当前工作目录。内置样本、默认数据目录、录像样例和评测报告路径维持原有位置。链接检查、在线模型评测或下载可能产生外部访问及费用，运行前先核对帮助和输入范围。

## 迁移对照

请将原有的 `python scripts/名称.py` 或 `python -m scripts.名称` 改成 `python -m scripts 名称`。Python 代码从对应分组导入，例如 `from scripts.evaluation import eval_recognition`。下表中的实现路径相对于 `backend/scripts/`。新增工具在所属目录编写，使用包内导入，在 [命令表](_entry.py) 登记并补充这里的说明。

| 用途 | 旧文件 | 新命令（在 backend 下） | 实现 |
| --- | --- | --- | --- |
| 视频问答与工具调用 | `eval.py` | `python -m scripts eval` | [evaluation/eval.py](evaluation/eval.py) |
| 意图分类 | `intent_eval.py` | `python -m scripts intent_eval` | [evaluation/intent_eval.py](evaluation/intent_eval.py) |
| 科普核验 | `factcheck_eval.py` | `python -m scripts factcheck_eval` | [evaluation/factcheck_eval.py](evaluation/factcheck_eval.py) |
| 教程步骤卡 | `step_eval.py` | `python -m scripts step_eval` | [evaluation/step_eval.py](evaluation/step_eval.py) |
| 教程术语与纠错 | `context_terms_eval.py` | `python -m scripts context_terms_eval` | [evaluation/context_terms_eval.py](evaluation/context_terms_eval.py) |
| 离线转写与画面文字评分 | `eval_recognition.py` | `python -m scripts eval_recognition` | [evaluation/eval_recognition.py](evaluation/eval_recognition.py) |
| 本地 CPU 识别基线 | `benchmark_recognition.py` | `python -m scripts benchmark_recognition` | [evaluation/benchmark_recognition.py](evaluation/benchmark_recognition.py) |
| 离线试题核验基准 | `eval_study_verification.py` | `python -m scripts eval_study_verification` | [evaluation/eval_study_verification.py](evaluation/eval_study_verification.py) |
| VG-GUI-Bench 下一步操作 | `vg_gui_bench.py` | `python -m scripts vg_gui_bench` | [evaluation/vg_gui_bench.py](evaluation/vg_gui_bench.py) |
| 视频动作基准与报告 | `bench.py` | `python -m scripts bench` | [motionbench/bench.py](motionbench/bench.py) |
| 逐条经验消融 | `ablate.py` | `python -m scripts ablate` | [motionbench/ablate.py](motionbench/ablate.py) |
| 动作读数校准 | `calibrate.py` | `python -m scripts calibrate` | [motionbench/calibrate.py](motionbench/calibrate.py) |
| 从训练记录提取经验 | `experience.py` | `python -m scripts experience` | [motionbench/experience.py](motionbench/experience.py) |
| 生成 Blender 节点目录 | `blender_catalog.py` | `python -m scripts blender_catalog` | [preparation/blender_catalog.py](preparation/blender_catalog.py) |
| 准备待人工复核的核验题 | `factcheck_draft.py` | `python -m scripts factcheck_draft` | [preparation/factcheck_draft.py](preparation/factcheck_draft.py) |
| 核对视频链接与抽帧 | `check_links.py` | `python -m scripts check_links` | [operations/check_links.py](operations/check_links.py) |
| 汇总日志与调用开销 | `log_stats.py` | `python -m scripts log_stats` | [operations/log_stats.py](operations/log_stats.py) |

## 恢复旧版入口

外部任务仍依赖旧文件名时，可在仓库根目录执行一次 `python backend/scripts --install-legacy`，或进入 `backend/` 执行 `python -m scripts --install-legacy`。这会在当前检出的 `backend/scripts/` 下创建表中 17 个转发文件，恢复旧版文件路径、`python -m scripts.名称` 和 `from scripts import 名称`。新旧导入指向同一个模块，修改实现只需编辑所属分组内的文件。

常规命令不会创建转发文件。安装时先检查全部目标，遇到同名目录、符号链接或内容不同的文件会停止并报告冲突。重复执行只补齐缺失入口。转发文件仅供本地兼容，迁移完外部任务后可以移除这些生成文件。

## 维护

- `evaluation/` 放不同任务的评测，`motionbench/` 维护训练、消融和校准共用的实验流程，`preparation/` 准备目录和标注，`operations/` 放运行检查。公共数据路径由 [_paths.py](_paths.py) 提供。
- 仓库根目录的 `scripts/` 保留桌面启动和 Windows 验收入口。后端的 `scripts/` 保持 Python 命名空间包，避免遮蔽 `scripts.launcher_processes`。
- 在 `backend/` 运行 `uv run python -m pytest -q tests/tools/test_script_catalog.py tests/deployment/test_launcher.py` 检查目录、旧调用、资源路径和启动器兼容性。
