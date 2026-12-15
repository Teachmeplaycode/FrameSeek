# VG-GUI-Bench 子集评测

量化「帧寻的模型看了教程视频之后，判断下一步该点哪里准了多少」。用的是 ECCV 2026 的 VG-GUI-Bench（[论文](https://arxiv.org/abs/2606.29445)、[代码](https://github.com/VG-GUI-TASKER/VG-GUI-TASKER)、[数据](https://huggingface.co/datasets/Aoraku/VG-GUI-Bench)），脚本是 `backend/scripts/evaluation/vg_gui_bench.py`。

## 做什么

每一步给模型：任务目标、之前做过的动作（最多 4 步，按标准答案填）、当前手机屏幕；有视频的条件下再加上从教程视频均匀抽的参考帧。模型要说出下一步动作：`CLICK(x, y)`、`SCROLL(...)`、`TYPE("...")`、`PRESS("BACK"|"HOME"|"ENTER")`、`ZOOM()`、`FINISH()`。

评分照搬上游：动作类型对得 0.3，参数对再得 0.7（点击落在标注框内，或离真实点不超过 0.14）。报告：

| 指标 | 含义 |
| --- | --- |
| accuracy | 每步得分的平均 |
| type_accuracy | 动作类型对的比例 |
| completion | 每条教程里得分大于 0 的步骤比例，再对教程取平均 |
| images_per_step | 每步送给模型的图片数 |
| pir | (有视频 − 无视频) / 无视频：视频带来的相对提升 |

论文里的参考值（Qwen3-VL-235B）：无视频 25.3%，均匀 10 帧 39.8%；Gemini-3.1-Pro 均匀 10 帧 61.7%。

## 怎么跑

```bash
cd backend
# 先不花钱跑通：固定回答 CLICK(0.5, 0.5)
uv run python -m scripts vg_gui_bench --limit 20 --out /tmp/vg-dry --dry-run
# 真跑：用 backend/.env 里帧寻的模型，两种条件跑同一批步骤
uv run python -m scripts vg_gui_bench --refs none,uniform10 --limit 50 --out /tmp/vg-run
```

- 数据第一次用时从 Hugging Face 下载到 `~/.cache/zhenxun/vg-gui-bench`，只下所选教程的屏幕和参考帧；慢的话设 `HF_ENDPOINT=https://hf-mirror.com`。
- `--limit` 是步数，按整条教程选（历史需要顺序），`--seed` 固定选哪些。
- 结果：`steps.jsonl`（每步的模型原话、解析、得分）和 `summary.json`。
- 每步一次模型调用，图片多（有视频时每步 11 张），按 `--limit` 控制花费。

## 注意

- 数据是英文 YouTube **手机**教程，帧寻主场景是中文 B 站**电脑软件**教程，数字只能说明「看视频是否帮模型找对下一步」，不等于帧寻在自家场景的表现。
- 上游评测跳过 35 条没有屏幕图的教程，这里同样跳过；个别步骤缺屏幕图时这一步不评，但仍计入后续步骤的历史。
- 模型必须能看图；用 `LLM_PROVIDER=ollama` 时要换成视觉模型。

## 第一次结果（2026-11-30，deepseek-flash，seed 0，6 条教程 62 步）

| 条件 | accuracy | type_accuracy | completion | 点击命中 | images_per_step |
| --- | --- | --- | --- | --- | --- |
| none（不看视频） | 0.620 | 0.806 | 0.812 | 31 / 44 | 1 |
| uniform10（均匀 10 帧） | 0.477 | 0.726 | 0.743 | 22 / 44 | 11 |

PIR = −0.23：**加上视频反而更差**。这个模型不看视频已经比论文里 Qwen3-VL-235B 的 25.3% 高得多，一次送 11 张图时更容易把参考帧当成当前屏幕。这个数字不能说明「帧寻看视频有帮助」；要改进的方向是少而准的参考帧（与当前屏幕最相似的几帧）而不是均匀抽帧。

模型确认能看图（2026-11-30 用一张红底白字图测试，回答「红色，7」）。第一次运行有 16 步因网络断开记为 0 分，脚本已加重试（3 次，间隔递增），上表是重跑结果。
