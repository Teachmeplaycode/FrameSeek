# 识别层评测（#165）

`backend/scripts/evaluation/eval_recognition.py` 读取已保存的转写和画面文字结果，按同一份人工标注比较不同识别配置。脚本只用 Python 标准库，不下载视频、不加载模型、不访问服务。

需要从本地音频和帧图片重新识别时，使用下方的 [本机识别与计时](#本机识别与计时)。两种入口共用评分逻辑和标注格式。

**进度**　合成样本和模拟识别器已覆盖评分及采集流程。#7 的 [问答用例](../../backend/evals/cases.json) 仅能提供候选来源。#121 的专业软件步骤评测未在当前仓库提供识别标注。仍需逐段核实授权，完成人工转写、术语表和画面文字标注，才能用同一批 8–12 段、每段 1–3 分钟的素材跑出真实基线。这里没有模型实测数字。

## 已有识别结果的离线评分

在项目根目录运行以下命令。

```sh
cd backend
python -m scripts eval_recognition --gold gold.json --predictions runs/model-a --out reports/final
python -m scripts eval_recognition --gold gold.json --predictions runs/model-a --out reports/original --asr-text original
python -m pytest tests/tools/test_eval_recognition.py tests/tools/test_benchmark_recognition.py tests/tools/test_context_terms_eval.py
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

## 本机识别与计时

仅在已取得授权、已备齐本地输入和模型时手动运行。每轮用新进程和新目录，工作目录为 `backend/`。推理需要项目 `cloud` 依赖组中的 faster-whisper 和 rapidocr-onnxruntime 1.x。脚本只用本地文件，不下载模型或媒体。当前项目的 Paraformer 实现会将音频上传云端，本机命令拒绝该后端和自动回退。已有 Paraformer 响应可走上方离线评分。

1. 在标注根对象中加入字符串 `annotation_version`，给每段加 `source`。以下虚构示例仅说明结构，实际必须记录可核验的来源、授权依据和原视频起止秒数。脚本能检查字段，授权范围需要人工确认。来源链接请使用不带登录票据的公开地址。

   ```json
   {
     "url": "https://example.invalid/tutorial",
     "start": 40,
     "end": 100,
     "license": "填写具体许可条款或书面授权记录编号"
   }
   ```

2. 将每段裁成 `<media>/<id>/audio.wav`，单声道、16 kHz、16 位 PCM。无口播段也保留音轨。音频实际时长与原区间长度相差不得超过 50 毫秒。将每个标注时刻的整帧 PNG 按 `frames` 顺序放入同一目录，依次命名为 `0000.png`、`0001.png` 等。帧时间从片段起点算起，须严格递增且小于实际时长。媒体、模型和运行输出留在仓库外。
3. 指定完整的本机 CTranslate2 模型目录，含 `config.json`、`model.bin`、`tokenizer.json`、`vocabulary.txt`。对照 small 时可按 [部署校验清单](../../deploy/huawei/asr-model.sha256) 核对各文件。脚本记录文件摘要，不凭目录名推断模型大小。

```sh
ASR_BACKEND=faster-whisper OCR_BACKEND=rapidocr \
  python -m scripts benchmark_recognition --gold /path/to/gold.json \
  --media /path/to/media --model-dir /path/to/whisper-small \
  --asr-threads 4 --ocr-threads 3 --out /path/to/new-run
```

线程数默认取 `ASR_CPU_THREADS` 和 `OCR_THREADS`，未设置时分别使用 4 和 3。脚本复用项目的 CPU int8 Whisper 识别与清理，语言为中文，beam size 为 2，开启 Whisper 内部 VAD。计时覆盖 WAV 读取、转写和清理，跳过业务层前置切分、术语注入和后校正。OCR 对解码后的标注帧逐帧调用 RapidOCR，保留返回文本顺序，不用跨帧缓存、去水印或字幕合并。请勿把原始帧结果和服务合并字幕的分数直接比较。

`recognition.json` 的 `benchmark` 保存机器、依赖版本、线程、代码及 Whisper 模型摘要，另按片记录媒体摘要、音频长度、帧数和两项耗时。ASR 每分钟耗时按总转写秒数乘 60 再除以总音频秒数，OCR 每帧耗时按总识别毫秒数除以总帧数。模型初始化单列，不计入两项耗时。没有标注帧时跳过 OCR，单帧耗时为 `null`。峰值 RSS 为截至识别结束时整个进程的历史峰值，包含两种模型和输入准备，单位为 MiB。仅 Linux 和 macOS 提供该值。比较两次运行时先核对标注、逐片媒体摘要和计量范围。

`recognition.md` 汇总质量与性能。`predictions/` 可供离线脚本复算质量，画面结果仅在对应采样时刻有效。缺标注、授权字段、媒体、模型文件或使用已存在的输出目录时，命令以 2 退出。模型加载、推理或帧解码失败时以 1 退出，可能留有部分响应文件，应换新目录重跑。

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

后续实测应固定候选词表和同一批片段，对照 faster-whisper small、Paraformer 和 RapidOCR。通过服务采集时另行记录机器、模型版本、线程配置、耗时和峰值内存，单列上传与排队时间。离线评分用时不能代表识别耗时。
