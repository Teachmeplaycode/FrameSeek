# 填空题从导入到判分

普通填空题使用 `type: "blank"`。以“栈是____，队列是____”为例，题干有两个空。如果只识别出“后进先出”，直接以答案组数为分母会让答错第二空的人拿到满分。导入和判分都必须检查题干与答案能否逐空对应。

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
(cd backend && python -m pytest -q tests/test_study_recall_ai_import.py tests/test_study_recall_answer_suggestions.py)
(cd front/study && npm test -- src/services/questions/questionTypes.spec.ts src/services/parser/questionParser.spec.ts src/services/grading/grader.spec.ts src/stores/review.spec.ts src/services/importers/inspectedQuestionBank.spec.ts)
(cd front && npm run test:e2e -- e2e/study-workspace.spec.js --workers=2)
```

修改分组规则时，同时用原文、结构化分组和旧题草稿验证 Python 与 TypeScript 的判断。浏览器测试使用模拟接口，覆盖本地导入、修改、确认和判题服务不可用时的分数。
