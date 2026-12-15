# 识别层离线评分（#165）

`backend/scripts/evaluation/eval_recognition.py` 读取已保存的转写和画面文字结果，按同一份人工标注比较不同识别配置。脚本只用 Python 标准库，不下载视频、不加载模型、不访问服务。

**进度**　已用合成输入验证评分逻辑。尚未收集 8–12 段有来源及授权记录的真实视频标注，也未运行真实识别模型。此处没有可用于比较模型的实测基线。

## 运行

在项目根目录运行以下命令。

```sh
cd backend
python -m scripts eval_recognition --gold gold.json --predictions runs/model-a --out reports/final
python -m scripts eval_recognition --gold gold.json --predictions runs/model-a --out reports/original --asr-text original
python -m pytest tests/tools/test_eval_recognition.py tests/tools/test_context_terms_eval.py
```

下面的 `gold.json` 是演示格式的虚构片段。每条 `id` 必须唯一，可含字母、数字、下划线和连字符。每段必须显式提供 `segments`、`terms` 和 `frames`。空的 `segments` 表示人工确认整段无口播，空的 `frames` 表示该段不评画面。所有时间均以裁剪后的片段起点为零，单位为秒。对同一长视频的不同区间应分别导出并重置时间。

```json
{
  "vocabulary": ["撤销"],
  "clips": [
    {
      "id": "demo",
      "segments": [{"start": 0, "end": 2, "text": "点击保存"}],
      "terms": ["保存"],
      "frames": [{"time": 1, "text": "保存"}]
    },
    {"id": "music", "segments": [], "terms": [], "frames": []}
  ]
}
```

在 `runs/model-a/` 下按片段 ID 建目录。保存以下接口的完整响应，保留 `segments` 数组。无需提供账号、媒体或运行数据库。

| 文件 | 响应来源 | 何时需要 |
| --- | --- | --- |
| `demo/transcript.json` | `GET /api/link-jobs/{job_id}/transcript` | 每段都需要，包括 `music/transcript.json` |
| `demo/screentext.json` | `GET /api/link-jobs/{job_id}/screentext` | 存在画面标注的片段 |

两种响应都使用 `{"status":"done","segments":[{"start":0,"end":2,"text":"点击保存"}]}` 这种结构。

## 与 #168 共用同一批响应

已有文件时可直接运行上面的两次离线评分。需要重新采集时，在配置好的独立后端上使用 [#168 术语评测脚本](context-terms.md)。`urls.txt` 中的 ID 要与标注一致，链接需对应整段标注。采集会导入视频并可能产生模型调用费用。附加开关仅向同一任务多发一次 GET 请求，读取已有画面文字，不发起第二次识别。

```sh
python -m scripts context_terms_eval --urls urls.txt --api http://127.0.0.1:8011 \
  --out runs/model-a --save-screentext
```

每轮联合采集使用新目录，避免把不同任务的结果混在一起。默认不读取画面文字。轮询或读取遇到 HTTP 错误时，采集脚本在汇总中标明失败并以非零退出，不将错误响应写成识别结果。

- `--asr-text final` 为默认口径，使用最终的 `text`。选择 `original` 时，仅对带有非空 `corrections` 的句子改用 `original_text`，其他句子沿用 `text`。已校正句缺少有效原文时，该段原文评分标为不完整，画面评分仍可用。此配对只测量转写后校正的效果，两组都可能已经使用 ASR 上下文提示。
- `recognition.json` 保存逐片计数、漏检和误报术语、匹配偏差及汇总。`scoring` 记录评分版本和口径，`gold_sha256` 记录标注文件原始字节摘要，`clips[].sha256` 记录该片用到的每份输入响应的文件字节摘要。未读到的文件标为 `null`。核对校正前后结果时，先确认各项 SHA-256 一致。
- `recognition.md` 列出分母和异常。评分退出码 0 表示所需响应齐全，1 表示报告已生成但有缺失或无效响应，2 表示命令参数或标注错误。

## 读懂指标

- **字错率 CER** 按有口播片段累加字符编辑距离，再除以人工标注总字数。转写和画面文字均做 Unicode NFKC 规范化、忽略大小写、移除空白和标点，保留简繁差异。不按片段平均。
- **术语召回与误报** 在所选口径的整段转写里匹配各片段 `terms` 的并集和可选的额外 `vocabulary`。每段每个术语最多计一次，英文数字边界避免将 AutoCAD 另计为 CAD。人工应列全该段口播中的词表术语。命中数除以应有数得到召回，词表内出现但该段未标注的术语记一次误报。词表之外的误识别由 CER 反映。[#168 术语校正评测](context-terms.md) 单独统计被修正过的词。
- **无口播幻觉** 单列无口播片段输出的规范化字符总数和无口播段数。
- **时间戳偏差** 用 SequenceMatcher 按顺序匹配规范化后完全相同的句子，逐对计算起点和终点绝对偏差的均值，再对匹配句取平均。拆并句、错词会降低覆盖率，比较时一起检查匹配句数和标注句数。无匹配时偏差未知。
- **画面字准确率** 每个标注时刻选出满足 `start <= time < end` 的字幕，按接口顺序拼接。对每帧计算编辑距离，最终以 1 减去总编辑数与总标注字数之比。大量插入可使结果为负。这衡量合并字幕后的效果，标注应按同样顺序记录目标文字，排除水印。
- **未知与漏检** 无适用分母时返回 `null`。完成的空数组按实际空输出计分。缺文件、错误状态、条数不符或格式损坏会保留标注分母，并让依赖该响应的整批总值为 `null`。时间偏差仍只按匹配句计算，匹配覆盖率的分母包含缺失片段。状态只接受 `done` 和 `empty`，旧版无状态响应须有明确的 `segments` 数组。

后续实测应给每段标注原始链接、时间区间、授权依据和标注版本，固定候选词表和同一批片段，对照 faster-whisper small、Paraformer 和 RapidOCR。模型版本、后端配置、机器与线程、每分钟音频或每帧耗时以及峰值内存需在采集时另行记录。离线评分用时不能代表识别耗时。
