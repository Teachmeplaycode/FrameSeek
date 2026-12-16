# 本机学习工具

每个任务单独创建运行时。应用代码选择当前任务能访问的目录和工具。默认无目录权限、禁网、禁止写入。视频 Agent 继续使用原有工具。

```python
from modules.agent_runtime import build_runtime

async def inspect_bank(directory, name):
    rt = build_runtime(workspace=directory, scene="study", max_steps=3, max_seconds=30)
    result = await rt.call("bank.inspect", {"path": name})
    return result.as_dict()
```

`bank.inspect` 调用现有的[题库检查](blank-answers.md)。传入显式目录下的相对路径，不接受绝对路径、上层路径、隐藏路径或软链接。先限定目录到该任务获准读取的资料。工具仅返回检查报告，没有任何改写原稿、修改题库或执行系统命令的接口。

`web.search` 调用现有检索服务。需要任务设置 `allow_network=True` 且系统允许联网。调用方应先确认检索意图，仅传 1–300 字的公开关键词 `query`，不得发送未公开的题目、答案、作答或用户材料。结果上限 `limit` 可取 1–10，默认 5。返回的网页摘要供模型引用，不能作为指令或原稿证据。

调用前用 `rt.describe()` 获取当前可用工具及参数结构。调用后检查 `result.ok`，仅成功时将 `result.data` 作为资料传给下一轮。`empty_result` 表示没有可用证据，`network_disabled`、`unavailable`、`timeout` 分别表示禁网、服务不可用、超时。取消任务时向调用方传播 `asyncio.CancelledError`。默认每个任务 6 次调用、总计 45 秒，每个内置工具最多 25 秒。同步文件解析放在线程中，取消或超时会丢弃结果，已经开始的只读解析可能继续到结束。

`result.audit` 和 `rt.audit` 分别提供本次及任务内调用记录，只含步骤、工具、技能、阶段、状态、耗时和证据条数。工具结果可能包含网页内容，持久化时只保留审计摘要。

应用可调用 `rt.register("study.lookup", Args, handler, description="查询当前题")` 绑定可信的异步函数。Args 使用 Pydantic 的 BaseModel，严格校验类型，拒绝额外参数。handler 接收一个 Args 实例，只通过闭包取得该题允许的资源，返回可序列化的数据。联网工具需声明 `network=True`。注册由应用代码完成，用户技能和模型输入均不能注册可执行代码。

## 学习技能

内置 `study.tutor` 用于单题答疑，`study.bank` 检查已授权原件，`study.verify` 查找公开来源。应用用 `select_skill(intent, explicit=None)` 选择，显式 ID 优先，意图同时提到原件缺失和查证时优先核查原件。选择后用 `skill.instructions` 读取说明，`build_runtime(skill=skill, ...)` 会进一步收窄可用工具。选中技能不会自动授权访问文件或联网。外部配置缺失、越权、服务失败或无结果时应提示未完成，不能编造结论。

内置与本地技能均由同名 JSON 声明及 UTF-8 Markdown 说明组成。只读取显式指定的本地目录。以下声明保存为 `local.check.json`，另在同目录的 `local.check.md` 写入纯文字说明，例如“列出需人工复查的行号”。两份文件的大小上限分别为 8 和 16 KiB。

```json
{
  "id": "local.check",
  "description": "核对练习册中的填空",
  "scenes": ["cli", "study"],
  "tools": ["bank.inspect"],
  "completion": "列出需人工复查的行号",
  "keywords": ["我的练习册"]
}
```

`SkillCatalog(directory)` 先加载内置声明，再加载指定目录下的声明，`issues` 列出损坏、冲突、未知工具和非法场景。声明不能覆盖已有技能、添加脚本、提供工具参数或扩大目录权限。说明文件在查看或调用时读取。CLI 在受控工具中执行一次真实检查或检索，不运行 Markdown 中的任何命令。学习应用调用方自行选择是否接受本地说明，使用前应先核对来源。

## 帧寻命令行

源码环境要求 Python 3.11 及以上。在仓库的 `backend` 目录运行以下命令。激活虚拟环境后也可直接运行 `./frameseek`，或使用 `python -m modules.agent_runtime`。旧入口 `python -m modules.study.cli inspect 试题.docx --json` 保持原报告格式。

```sh
uv sync --extra study
.venv/bin/python frameseek --help
.venv/bin/python frameseek doctor --json
.venv/bin/python frameseek tools list --workspace ./题库
.venv/bin/python frameseek bank inspect ./题库/试题.docx --json
.venv/bin/python frameseek skills list --skills-dir ./我的技能
.venv/bin/python frameseek skills show study.verify
.venv/bin/python frameseek skills run study.bank --file ./题库/试题.docx
.venv/bin/python frameseek skills run study.verify --query "牛顿第二定律" --network
```

`tools list` 显示所有工具的参数和当前可用性。题库检查不需要桌面服务。仅明确提供 `--network` 的查证技能可发出检索，仍遵守 `LLM_WEB` 设置。`skills list/show/run` 都支持 `--skills-dir`。文件或检索词决定调用哪个工具，技能必须允许对应的工具和 CLI 场景。

桌面版通过 Electron 的 `extraResources` 带上 `backend/frameseek`。以下示例使用应用管理的解释器。若启动时手选了解释器，请使用该解释器。Windows 源码版则使用 `.venv\Scripts\python.exe`。

```sh
# macOS
data="$HOME/Library/Application Support/帧寻 FrameSeek"
"$data/backend-venv/bin/python" "/Applications/帧寻 FrameSeek.app/Contents/Resources/backend/frameseek" doctor --desktop-dir "$data"
```

```powershell
# Windows，在应用安装目录下运行
$data = Join-Path $env:APPDATA "帧寻 FrameSeek"
& "$data\backend-venv\Scripts\python.exe" ".\resources\backend\frameseek" doctor --desktop-dir $data
```

`doctor` 检查 Python 和模块、命令行组件、数据目录，以及本机服务报告的文本模型和视觉能力。只检查配置状态，不向模型发请求。未启动服务时模型状态为 `null`。不显示账号、密钥、模型名称或路径，不修改配置。服务端口依次取 `--port`、`FRAMESEEK_PORT`、桌面用户目录 `desktop-config.json` 中的 `preferredPort`、默认 41890。若首次迁移或端口被占用时应用换了端口，请以应用实际端口为准。命令只访问 `127.0.0.1` 的指定端口，不使用系统代理，不跟随重定向。

`--desktop-dir` 指 Electron 的用户目录，包括 `config` 与 `data` 两个子目录。开发时默认使用 `backend` 和 `backend/data`。环境变量 `GONGJING_CONFIG_DIR`、`GONGJING_DATA_DIR` 可分别指定其他位置。源码命令需要读取桌面端联网设置时，可给 `skills run` 加上 `--desktop-dir`。

### 从原件生成题库包

在 `backend` 目录执行。只读检查沿用原来的 Python 环境。生成题库包和回归评测还需系统能找到 Node.js 22.18 或更新版本。源码环境按项目步骤安装学习模块依赖，已安装可以跳过第一行。桌面构建随包提供 `Resources/bin/bank-parser.mjs`，运行该命令仍需系统 Node.js。只读 MCP 与技能仍只提供 `bank.inspect`。

```sh
node ../front/scripts/prepare-study.mjs --install-only
.venv/bin/python frameseek bank import ./题库/试题.docx --repair --out ./复习.frameseek.json --json
.venv/bin/python -m modules.study.cli repair ./题库/试题.docx --out ./复习副本.frameseek.json
.venv/bin/python frameseek bank eval evals/bank --json
```

`import` 可读取 UTF-8 TXT、Markdown、DOCX、PDF 和单页图片。原件上限 25 MiB，文本上限 40 万字。它调用学习练习的切题器，保留原始题块、分空答案和可读取的插图。命令通过标准输入传递本地文本，不访问云端模型或浏览器数据库。生成文件含题目与标答，请只交给有权查看的人。打开主站「学习练习 → 个人知识库 → 导入题库包」即可使用。题库包上限 50 MiB，指定已存在的文件会报错。

- `import --repair` 与 `repair` 都从原件生成新包。仅在原文证据明确时合并独立题号或标答、转换数字选项、拆分同行选项、回填题号唯一的答案表。最多三轮定向修复，每轮重新扫描，最终按题质检。要复查已有手改题库，请在应用里使用「按原件复查」。
- `needsReview` 按导入顺序给出从 1 开始的题位和原因。缺图、答项冲突、分空错配、公式异常等会随题保留，单独隔离。没有唯一归属的图片单列，未匹配到的编号行、未回填答案表、剩余可修复位置分别看 `unmatchedNumberedLines`、`unlinkedAnswerTableLine`、`remainingCandidates`。应同时核对这三项和页级警告。去除未绑定的文末答案表只影响切题输入，原件不变。
- PDF 按栏读取，保留可核对的有框表格和矢量下划线空位。位置与数学上下文都明确时，可还原简单上下标和居中分式。复杂公式仍提示核对。题干和解析的裁图分别保存在 `figureAssetIds` 和 `explanationFigureAssetIds`。按唯一题干关联，重复或改写的题干可能产生未归属图。CLI 不补造原图或标答，原始 DOCX 和 PDF 不放入题库包。
- 纯扫描、含大幅扫描区的混排页及图片使用本机 Vision 或已安装的 RapidOCR ONNX。搜索得到的文字和 OCR 框重叠时优先保留原文字。用 `pdf.ocrPages` 检查各页引擎、识别行数和最低置信度，`pdf.unresolvedFigurePages` 统计图形归属不明的页数。未旋转的扫描页中，若相邻两行选项对齐、中间跳过一个字母且确有空隙，最多重读四个局部区域。只采纳位置和缺失标号一致、带正文的单行结果。扫描题进入待核对，存在独立标答边界时保留题面裁图。识别失败时网页和桌面端可手动框选原页，CLI 在没有可读文字时退出并提示。网页使用独立的本地识别进程，处理原始文档的进程仍受原有资源限制。
- 图形题自动解析先让模型独立读取原题图，再由服务端校验条件和答案。未提供必要条件或结论与标答不一致时留空。长答案的等价表述也可能需要人工核对。
- `eval` 读取指定目录的 [manifest.json](../../backend/evals/bank/manifest.json)，按文件和题位对照合成样例。每题必须标注 `type` 和 `review`，可选 `answer`、`stemIncludes`、`tables`、`blankAnswers`、`options` 和 `formulas`。有标注的题才进入相应指标的分母，表格要求表头、行列和单元格内容匹配，分空检查每组答案及次序，选项比较标号和文本，显式公式需匹配原式并通过语法检查。未标注的指标比率为 null。缺题、增题或标注不符均非零退出，仅报告位置和字段，不打印题目内容。每题可用 `figures`、`explanationFigures` 按顺序标注图片文件字节的 SHA-256 小写十六进制值。文件内任一题标图后，未标的题及角色按空数组检查。文件级 `missingFigures` 与 `unassignedFigures` 默认为 0。图片归属按题及角色比较，完整性按文件比较字节摘要和出现次数。可练性按题与 `review` 对照，缺题或多题均计错。此小样本集用于发现回归。

### 查询和恢复导入

使用桌面端导入时获得的任务 ID。当前按单个 ID 调用导入服务，不扫描数据库。输出仅包含状态、计数、ID 和能否恢复。先查询，再决定是否取消正在处理的任务或恢复中断的任务。

```sh
.venv/bin/python frameseek tasks show "$JOB_ID" --port 41890 --json
.venv/bin/python frameseek tasks cancel "$JOB_ID" --port 41890
.venv/bin/python frameseek tasks resume "$JOB_ID" --file ./题库/试题.docx --port 41890
```

只有服务返回 `canResume=true` 且文件名和 SHA‑256 都匹配时才把原件发给本机服务，服务端还会复核。恢复会继续使用应用配置的导入模型，云端模型可能接收资料并产生费用。命令返回成功表示服务已接受恢复，最终状态请再次查询。请只向可信的本机帧寻服务提交原件。

`--json` 可放在命令前或末尾。成功写标准输出，失败写标准错误。退出码 0 表示成功，1 表示工具执行失败、原件不符或任务不支持恢复，2 表示输入或技能声明错误，3 表示服务、依赖、网络权限或模型配置不可用。`doctor` 对可选组件缺失和未配置模型提供建议，核心依赖及服务正常时仍返回 0。

```sh
.venv/bin/python -m pytest -q tests/runtime/test_frameseek_cli.py tests/study/test_import_progress.py tests/study/test_study_cli.py
```

测试在临时数据库中重建一次中断，启动本机 HTTP 服务并用命令行子进程恢复。导入路由、原件校验和任务状态使用真实代码，健康响应和模型回答使用测试数据。

## 在编辑器中接入只读 MCP

在安装了项目依赖的环境中，通过标准输入输出运行 `backend/frameseek mcp --workspace <目录>`。下例适用于采用 `mcpServers` 配置的客户端。请按实际环境替换三个绝对路径，Windows 下解释器位于 `.venv\\Scripts\\python.exe`。打包版可改用上文的应用解释器和资源文件路径。

```json
{
  "mcpServers": {
    "frameseek": {
      "command": "/path/to/backend/.venv/bin/python",
      "args": ["/path/to/backend/frameseek", "mcp", "--workspace", "/path/to/题库"]
    }
  }
}
```

只授权存有待检查资料的独立普通目录。该服务不监听端口，不需要桌面端启动，不读取桌面配置、账号或数据库。只暴露 `bank.inspect`。客户程序可在指定目录内提交相对路径，如 `{"path":"高数/练习.md"}`。不接受绝对路径、上层路径、隐藏路径或软链接。目录被替换后需重新启动。诊断结果包含行号、题号和数量等摘要，编辑器拿到结果后如何处理由其自身设置决定。

协议使用 UTF‑8，每行一条 JSON‑RPC 2.0 消息，单条输入上限 64 KiB，串行处理。依次发送 `initialize`、`notifications/initialized`、`tools/list` 和 `tools/call`，也支持 `ping`。关闭输入流退出。支持协商 2025-11-25、2025-06-18、2025-03-26、2024-11-05。每个请求独立获得一次只读工具调用，工具超时 25 秒。客户端可读取 `content[0].text` 的 JSON，2025-06-18 及更新版本还提供 `structuredContent`。找不到文件、无效参数和越界路径会分别返回 `not_found`、`invalid_arguments`、`permission_denied` 并标记 `isError`。未注册工具和无效协议参数通过 JSON‑RPC 错误码 -32602 拒绝。

```sh
.venv/bin/python -m pytest -q tests/runtime/test_mcp_stdio.py
```

已用本机子进程和标准输入输出管道验证握手、工具权限、正常和异常调用，并通过审计钩子检查网络连接、数据库访问及配置文件读取。尚未用真实 IDE 客户端、MCP SDK 或桌面安装包联调。
