# 教程术语注入评测（#168）

评测「教程上下文注入」在真实专业软件教程上的效果：从导入信息、画面文字、步骤卡和转写里认出软件
术语，注入转写提示词与回答提示词，并在转写后做保守校正（`backend/modules/tutorials/context_terms.py`）。
本页与 #165 的识别层基线、#121 的专业软件教程集共用同一批视频与标注口径。

> **状态：脚本与口径已就绪，真实数字待补跑。** 下面的基线表在跑出真实数据前保持空白，不填写
> 任何估算或占位数字。真值（术语表）由人工标注，不随脚本生成。

## 数据

- 视频：从 #165 识别层评测集取通用片段，从 #121 取 3D / CAD / 设计视频 / 开发四类各至少 1 条，
  合计不少于 4 条专业软件教程；每段记录来源链接、分集与时间区间。
- 标注：每段一份术语真值 `golden.json`（软件名、按钮 / 菜单名、快捷键），只写「本段应当被认出并
  校正的术语」，供脚本计算召回与精确。

`urls.txt`（每行一个链接，` #ID` 后是 ID 与注释）：

```
https://www.bilibili.com/video/BV1oZ42187Pe/ #BL01   # Blender 挤出/倒角
https://www.bilibili.com/video/BV1x7DHYBE3s/ #CAD1   # AutoCAD 标注
```

`golden.json`（ID → 术语列表，或 `{"terms": [...]}`）：

```json
{ "BL01": ["BooleanModifier", "Extrude", "Bevel"], "CAD1": ["线性标注", "对象捕捉"] }
```

## 起一个不影响日常使用的测试后端

```bash
API_PORT=8011 WEB_PORT=5191 GONGJING_DATA_DIR=/tmp/zx-eval ./dev.sh
```

每次导入都会调用这个后端配置的模型；术语校正本身不额外调用模型（确定性替换）。

## 运行

```bash
cd backend
uv run python -m scripts context_terms_eval --urls urls.txt --golden golden.json \
    --out ../runs/context-terms-$(date +%F) --api http://127.0.0.1:8011
```

结果：

| 文件 | 内容 |
| --- | --- |
| `summary.csv` | 每条一行：句数、被校正句数、替换数、校正出的术语、术语召回 / 精确、耗时、失败原因。用 Excel 打开 |
| `<ID>/transcript.json` | 后端返回的逐句转写（含 `original_text` 与 `corrections`） |
| `<ID>/context.json` | 该段被校正的句子、术语集合、与真值比对的命中 / 漏检 / 误报 |
| `context-terms-<date>.md` | 上表的 Markdown 版，可粘回本页 |

## 指标口径

- **校正句数 / 替换数**：`correct_segments` 真正改动的句子数与 `from→to` 替换总数。校正只用
  「画面文字 / 步骤卡 / 导入信息」里的高置信英文术语（`SOURCE_PRIORITY >= imported`），转写来源
  的术语不参与，避免自我强化；因此这一指标衡量的是「跨来源纠错」，与 ASR 注入预算无关。
- **术语召回**：真值术语中被校正出的比例；**精确**：校正出的术语中属于真值的比例。漏检与误报
  逐条列在 `context.json`。
- **注入是否被复述**：转写里若出现整段「术语：A、B、C」式的复述，会被 `asr.clean` 过滤
  （`backend/tests/tutorials/test_context_terms.py::test_clean_filters_echoed_injected_terms`）；本页只
  做一次人工抽查，确认过滤后没有残留的注入痕迹。
- **预算对比**（可选）：术语注入提示词的预算由 `CONTEXT_TERMS_MAX_CHARS`（设置面板「教程术语注入
  预算」，默认 400）控制。用 80 与 400 各跑一轮，看 ASR 术语注入量对识别的影响；校正句数不应
  随预算变化（见上）。

## 基线（待真实数据填充）

在跑出真实数据前，本节保持占位，不预填数字。每轮需同时记录机器配置、线程配置
（`ASR_CPU_THREADS` 等）、`ASR_BACKEND` 与 `CONTEXT_TERMS_MAX_CHARS`，两轮才可比。

| 轮次 | 配置 | 视频数 | 校正句数 | 替换数 | 术语召回 | 术语精确 | 备注 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| A | `ASR_BACKEND=…`，`CONTEXT_TERMS_MAX_CHARS=80` | — | — | — | — | — | 待跑 |
| B | `ASR_BACKEND=…`，`CONTEXT_TERMS_MAX_CHARS=400` | — | — | — | — | — | 待跑 |

## 未完成项

- [ ] 选定不少于 4 条专业软件教程（#121）并写入 `urls.txt`、`golden.json`。
- [ ] 在固定机器上跑 A / B 两轮，填写上表，附 `summary.csv` 与 `context.json`。
- [ ] 人工抽查转写里没有残留的「术语：…」式注入复述。
