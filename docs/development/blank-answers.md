# 填空题从导入到判分

普通填空题使用 `type: "blank"`。以“栈是____，队列是____”为例，题干有两个空。如果只识别出“后进先出”，直接以答案组数为分母会让答错第二空的人拿到满分。导入和判分都必须检查题干与答案能否逐空对应。

## 导入前在本机检查原稿

从仓库根目录进入 `backend`，使用 Python 3.11 及以上版本。检查不会联网、打开运行数据库或修改源文件。以下命令分别打印摘要和可供脚本读取的 JSON。

```sh
cd backend
python -m modules.study.cli inspect /path/to/题库.md
python -m modules.study.cli inspect /path/to/题库.docx --json
```

支持 UTF-8 的 TXT、MD、Markdown（可带 BOM）、DOCX、PDF 和单页图片。文件上限为 25 MiB，提取文字上限为 40 万字符。PDF 需要 PyMuPDF，图片和 Word 插图需要 Pillow，两个依赖都在后端的 `study` 可选依赖组中。读取不到的 Word 图片计入 `docx.missingFigures`。扫描识别使用 macOS Vision 或已安装的 RapidOCR ONNX（`cloud` 依赖组）。扫描结果只用于核对，CLI 不会将原件上传到模型服务。

| 报告字段 | 如何核对 |
| --- | --- |
| `repairCandidates` | 查看独立题号、独立标答、数字选项和答案表的候选编辑位置。行号从 1 开始，包含首尾行。Word 和 PDF 的行号对应提取文本，与页面上的行号可能不同。 |
| `blankWarnings` | 按 `stemLine`、`answerLine` 找到题干和标答，比较空位数 `slots` 与答案组数 `answerGroups`。仅检查填空题分区内有编号、题干和标答各占一行的明确配对，跳过代码围栏和缺答案的题目。 |
| `estimatedBatches`、`batchCharacters` | 反映修复前的分批估计。导入按约 6500 字符尝试分段，长篇阅读可以超出目标。批次数和编辑位置数都不能用来统计题数。 |

例如原文依次是“填空题”“1. 栈是____，队列是____。”“答案：后进先出”，报告会提示第 2 行有两个空，第 3 行只有一组答案。核对原稿后可用分号分隔各空的答案。没有提示只表示规则没有发现疑点，仍需人工核对复杂版面、公式与答案语义。

正常生成报告返回 0，包含疑点也返回 0。文件读取失败返回 1，错误写入标准错误流，带 `--json` 时为含 `error` 的对象。参数错误返回 2。

## 数据流

```mermaid
flowchart TD
  A[本地文件和带标记的 Word] --> B[本地解析]
  C[AI 整理] --> D[Python 归一化和局部复核]
  B --> E[按唯一题干对齐 Word 原文]
  D --> E
  B --> F[检查题干、组数与空组]
  E --> F
  G[旧题库和草稿] --> F
  F -->|不匹配| H[保留原答案，等待人工核对]
  H -->|编辑或选择建议| I[重新检查并确认]
  I -->|通过| J[可练习]
  I -->|未通过| H
  F -->|完整且无需其他核对| J
  J --> K[交卷时复查并按位置计分]
  F -->|完全没有答案| L[沿用缺答案建议、AI 判题或自评流程]
```

| 位置 | 负责的决定 |
| --- | --- |
| [后端分组](../../backend/modules/study/recall/blank_answers.py) 与 [AI 导入](../../backend/modules/study/recall/ai_import.py) | 识别题干的空位，保留原答案和来源。局部复核只写入建议，单题建议无效时保留其他题。 |
| [Word 对齐](../../front/study/src/services/importers/inspectedQuestionBank.ts) | 在题干唯一匹配时优先采用有明确题号和答案标记的原稿。只有全部模型题都能匹配时才补回可确定的漏题。 |
| [前端分组](../../front/study/src/services/questions/blankAnswers.ts) | 本地导入和离线旧题都能调用 `inspectBlankAnswer`。编辑器、答题框、练习筛选和评分复用同一判断。 |
| [核对与存储](../../front/study/src/stores/review.ts) | 编辑答案时移除过期分组及建议。修改后再次检查，确认通过才解除待核对状态。 |
| [评分](../../front/study/src/services/grading/grader.ts) 与 [AI 复核](../../front/study/src/services/judge/languageReview.ts) | 旧草稿也要复查。组数不符的题不进入自动评分分母，不会把残缺答案用作 AI 参考，仍可自评。 |

## 同一输入的判定

`answer` 保存可读答案，`blankAnswers` 的外层按空位排序，内层是同一个空的可接受答案。下表均以两空题为例。

| 输入 | 处理 |
| --- | --- |
| `后进先出；先进先出` | 两组。按顺序命中一组时本地得分为 50%。 |
| `[["读","读取"],["写"]]` | 两组。第一空接受“读”或“读取”。 |
| `[["读","读取"]]`，未给出答案原文 | 一组。不能仅凭有两个同义词推断空位顺序。 |
| `[["读","写"]]`，原文为 `读；写` | 原文逐项印证顺序，可还原为两组。 |
| `读` 或 `读；写；删` | 保留原文，分别提示一组或三组，等待核对。 |
| AI 建议 `user mode`、`读；；写`、`读；未知` | 拒绝建议。多空建议要用分号明确分组，逐组检查有效性。 |

旧题原文仍支持编号、顿号、空格等推断格式。这些分隔符也可能属于短语或公式。没有可见空位时只能参考已有分组。结构检查无法证明答案语义正确，建议需要人工确认。图片题、语言类完形填空及理工科手写题沿用各自的流程。

## 回归入口

在各子项目已安装依赖的环境，从仓库根目录分别运行。

```sh
(cd backend && python -m pytest -q tests/study/test_study_cli.py tests/study/test_study_recall_ai_import.py tests/study/test_study_recall_answer_suggestions.py)
(cd front/study && npm test -- src/services/questions/questionTypes.spec.ts src/services/parser/questionParser.spec.ts src/services/grading/grader.spec.ts src/stores/review.spec.ts src/services/importers/inspectedQuestionBank.spec.ts)
(cd front && npm run test:e2e -- e2e/study-workspace.spec.js --workers=2)
```

修改分组规则时，同时用原文、结构化分组和旧题草稿验证 Python 与 TypeScript 的判断。浏览器测试使用模拟接口，覆盖本地导入、修改、确认和判题服务不可用时的分数。
