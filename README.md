# 帧寻 GongJ!ng? · 视频教程理解助手

Windows / 本机浏览器版：双击 `start.cmd`（先安装 Python 3.12+、Node.js 20+（含 npm）、uv、ffmpeg 和 ffprobe），配置入口在左下角「设置」，详见 [启动说明](docs/WINDOWS_LOCAL.md)

**跟着教程，卡住就截图。**

帧寻把教程视频里的画面、语音和字幕整理成可追问、可回看的学习工作台。导入视频后，可以按时间梳理操作步骤，也可以贴上自己的屏幕截图，询问「我卡在哪一步，下一步该怎么做？」；回答里的时间点可以带你回到对应画面。

网页版快速体验: https://linyi.work/zhenxun

[演示视频](#演示视频) · [功能演示](#功能演示) · [主要能力](#主要能力) · [本地启动](#跑起来) · [配置说明](#配置backendenv) · [开发与测试](#测试) · [部署文档](#部署与更多文档)

![帧寻首页：导入教程链接或本地文件](docs/screenshots/home.jpg)

## 演示视频

[![帧寻完整演示：点击播放](docs/media/zhenxun-demo-poster.jpg)](docs/media/zhenxun-demo.mp4)

**[▶ 播放完整演示（2 分 57 秒，1080p）](docs/media/zhenxun-demo.mp4)**　本地也可以打开 [视频播放页](docs/media/index.html)。

录屏拍摄于 2026-10-27 的线上版本，操作按原速播放，只剪去了等待解析或生成的时间。素材来源与处理记录见 [媒体说明](docs/media/README.md)。

## 主要能力

| 场景 | 可以做什么 |
| --- | --- |
| 跟着教程做 | 用步骤卡片梳理操作顺序、关键参数和连线，带时间戳回看；附上自己的截图提问，结合教程画面分析卡点与下一步 |
| 找回关键一秒 | 章节导航、关键帧时间轴、区间慢放和补看画面；点击回答中的时间点回看证据 |
| 整理学习笔记 | 生成并编辑图文笔记，导出 Markdown、长图，或通过浏览器打印保存 PDF |
| 追问与查证 | 按需检索语音转写、画面文字、评论与弹幕，搜索网页和论文；工具执行过程可展开查看 |
| 多种素材导入 | 视频链接、本地视频、图片与图文内容；保留会话，方便继续追问 |

B 站与视频号使用内置解析器；抖音、小红书、YouTube 等额外平台通过可选的 **alcedo** 接入，实际可用性取决于平台、登录态和网络环境。模型输出可能有误，步骤与参数需要对照原片核实。

「抄作业」节点图、脚本导出、Blender 联动、对答案及 AI 修改为实验功能，**默认关闭**；代码和测试保留。当前主流程使用步骤卡片跟做。开发验收需要恢复时，后端设置 `RECIPE_ENABLED=1`，前端启动或构建时设置 `VITE_RECIPE=1`。

## 功能演示

以下 14 段都是线上版本的真实操作录屏，按原速播放，没有声音；每段完整展示一个功能。

| | |
| --- | --- |
| **贴一个链接，自动拆帧**<br>粘贴分享链接，自动抽取关键帧、转写语音、识别画面文字 | **看到哪，问到哪**<br>直接提问；Agent 一边调用工具一边汇报进度，回答分段流式输出 |
| ![贴一个链接，自动拆帧](docs/media/gif/01-import.gif) | ![看到哪，问到哪](docs/media/gif/02-ask.gif) |
| **每句回答都有出处**<br>点回答里的时间标签，在旁边打开原片，跳到那一秒 | **证据不够，它会自己补看**<br>关键帧看不清时自己补看一段，时间轴上同步标出补看的区间 |
| ![每句回答都有出处](docs/media/gif/03-evidence.gif) | ![证据不够，它会自己补看](docs/media/gif/04-look-again.gif) |
| **视频里没有的，它会上网查**<br>问到视频以外的信息（用什么工具、模板做的）时联网检索，列出来源并说明把握 | **一句话，截成 GIF 表情包**<br>说一句时间范围，就能调整区间、帧率和尺寸，生成 GIF |
| ![视频里没有的，它会上网查](docs/media/gif/05-web-search.gif) | ![一句话，截成 GIF 表情包](docs/media/gif/06-gif.gif) |
| **步骤一直整理到视频结尾**<br>把教程整理成步骤卡，从开头一直到结尾，点时间回到那一秒 | **评论区里，谁卡在哪一步**<br>读评论区和弹幕，对到每一步上：几个人卡在这、有什么办法 |
| ![步骤一直整理到视频结尾](docs/media/gif/07-steps.gif) | ![评论区里，谁卡在哪一步](docs/media/gif/08-comments.gif) |
| **卡在这步一键提问，步骤导入笔记**<br>在某一步卡住直接提问；整理好的步骤可以一键导入笔记 | **拖一段，逐帧慢放**<br>在时间轴上拖选一段，立即逐帧慢放 |
| ![卡在这步一键提问，步骤导入笔记](docs/media/gif/09-stuck-to-notes.gif) | ![拖一段，逐帧慢放](docs/media/gif/10-replay.gif) |
| **课堂视频，整理成笔记**<br>按章节整理图文笔记，公式、板书配图，导出 Markdown 或长图 | **按镜头拆解分镜**<br>逐镜头列出时间、景别、运镜和动作 |
| ![课堂视频，整理成笔记](docs/media/gif/11-notes.gif) | ![按镜头拆解分镜](docs/media/gif/12-storyboard.gif) |
| **小红书图文帖子也能读**<br>图文帖子逐张读图，回答标出在第几张 | **手机上也一样好用**<br>手机端同样可以选帧、看步骤、整理笔记 |
| ![小红书图文帖子也能读](docs/media/gif/13-post.gif) | ![手机上也一样好用](docs/media/gif/14-phone.gif) |

演示用到的视频：Blender 小幽灵建模、数学中值定理、AI 动画打斗、抖音奶蛙、小红书九华山攻略、VS Code 配置 C/C++。

## 使用流程

1. **导入教程**：粘贴分享链接或上传文件，按需选择快速、标准或精细解析。
2. **定位问题**：浏览章节和时间轴，直接提问，或粘贴／拖入自己的屏幕截图。
3. **回看依据**：展开工具步骤，点击时间点回到原片；需要观察细节时指定区间慢放。
4. **保存成果**：整理图文笔记，导出 Markdown、长图或 PDF，继续按步骤回看与跟做。

## 跑起来

支持 macOS（Apple Silicon）和 Linux 两种环境，语音转写和画面文字识别按平台自动选择后端，也可用 `ASR_BACKEND` / `OCR_BACKEND` 手工切换（见下表）。需要 Python 3.11+、[uv](https://docs.astral.sh/uv/)、Node.js（建议 20+）和 ffmpeg：

```bash
# macOS（Apple Silicon）：brew install uv node ffmpeg
# Linux（x86_64 / aarch64）：dnf install -y python3.11+ nodejs ffmpeg  # 或 apt 等价命令
```

在 `backend/.env` 写入配置（不要提交真实密钥）。使用默认云端模型时，最小配置为：

```dotenv
DEEPSEEK_API_KEY=替换为你的密钥
```

然后在项目根目录运行：

```bash
./dev.sh          # 检查环境 → 安装依赖 → 同时启动后端和前端，打开 http://localhost:5173
./dev.sh --check  # 只检查，不启动
```

### 两个平台的识别后端

| | macOS 默认 | Linux 默认 | 手工切换 |
| --- | --- | --- | --- |
| 语音转写 | 已就绪的 Qwen3-ASR（MLX），或 mlx-whisper | 已就绪的 Qwen3-ASR（CPU），或 faster-whisper（CPU int8） | 在左下角「设置 → 云端 API → 语音转写 (ASR)」或「用途分配」选择本机或云端后端。[安装与配置](backend/README.md#本机-qwen3-asr) |
| 画面文字 | macOS Vision | RapidOCR ONNX | `OCR_BACKEND=vision` / `rapidocr` |

- Apple Silicon macOS 上，mlx-whisper 与 Vision 依赖按平台标记安装。
- Linux 上安装云端可选依赖组：`cd backend && uv sync --extra cloud`（faster-whisper + rapidocr-onnxruntime）。未安装对应依赖时，语音转写或文字识别能力会不可用，仍可使用可用的画面分析能力。
- **headless Linux（无 libGL）注意**：rapidocr-onnxruntime 声明依赖非 headless 的 `opencv-python`（要 libGL，且与项目用的 `opencv-python-headless` 都装 `cv2`，互相破坏）。pyproject 的 `[tool.uv] exclude-dependencies` 已把它从解析里排除，uv 0.12.9 本地解析与锁定已验证；无 libGL 的 openEuler aarch64 实测的是下述 pip 路径，Linux 的 uv 路径仍待部署环境验证。没有 uv 时用 `deploy/huawei/prepare.sh` 的等价 pip 序列：先装 `opencv-python-headless`，再 `--no-deps` 装 `rapidocr-onnxruntime` 并显式补上它的真实依赖（onnxruntime、numpy、Pillow、pyclipper、PyYAML、Shapely、six、tqdm）——不要先装 rapidocr 再手动卸装 opencv-python，那会同时损坏 headless 的 cv2。
- Linux 的 ASR 模型默认 `small`；下载不动 Hugging Face 时可改用 ModelScope 转换权重（见 [deploy/huawei/README.md](deploy/huawei/README.md)），设 `ASR_MODEL=/本地权重路径`。
- 云端（无本地 Ollama）问题分类由主模型在 5 秒内完成（见配置表的 `INTENT_LLM_FALLBACK`），超时才退回关键词规则。

`dev.sh` 会做这些事：

- 检查工具、`.env` 里的配置（只看有没有，不显示值）、Ollama 和决策模型；缺少必需项时停下并说明。
- 后端依赖有变化时执行 `uv sync`，前端缺依赖时执行 `npm install`。
- 8000 / 5173 上如果还跑着之前启动的本项目服务，先停掉再启动，保证运行的是最新代码；被别的程序占用则报出进程并退出，不会动它。
- 后端带 `--reload` 运行，**改代码或 `.env` 都会自动重载**；两边的日志合在一个窗口里，用 `[api]`、`[web]` 区分；Ctrl+C 两边一起停。
- 想同时跑第二份（例如测试）而不影响正在用的：`API_PORT=8011 WEB_PORT=5191 GONGJING_DATA_DIR=/某个临时目录 ./dev.sh`。

## 配置（`backend/.env`）

`.env` 已被 Git 忽略。问答限制、计费和语音转写支持 `backend/.env` 与 `backend/.env.local`。后者优先于同名文件配置，进程环境变量优先于两者。修改 `.env.local` 后，下一次问答或转写会重新读取。公网模式、访客和会员权限、数据目录等由启动进程的环境变量控制，具体见[后端配置说明](backend/README.md#配置来源)。

平台登录（B 站、腾讯元宝）不用手动复制 Cookie：点左下角「设置 → 平台账号」→「扫码登录」，用对应的 App 扫码确认即可。登录结果保存在 `backend/.env.accounts`（同样被 git 忽略、只有本机用户可读），优先于 `.env` 里的同名项；页面上只显示是否登录、账号名和到期日，不显示 Cookie 本身。单独存一个文件是因为 `dev.sh` 会在 `.env` 变化时重启后端，正在进行的回答会被打断。

| 配置 | 必需 | 作用 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 二选一 | 问答模型（默认 `deepseek-flash`，可用 `LLM_BASE_URL` / `LLM_MODEL` 换成其他 OpenAI 兼容服务） |
| `LLM_PROVIDER=ollama` | 二选一 | 改用本机 Ollama 做问答（默认 `qwen3.5:9b`），不需要 key，但慢得多 |
| `TAVILY_API_KEY` | 可选 | 联网搜索备用（首选是 DeepSeek 搜索，用同一个 `DEEPSEEK_API_KEY`），每月 1000 次免费；都没有时退到免费的 ddgs |
| `OPENALEX_API_KEY` | 建议 | 论文检索；不带 key 每天约 100 次，带免费 key 约 1000 次 |
| `YUANBAO_COOKIE` | 视频号需要 | 腾讯元宝登录态 `hy_user=…; hy_token=…`，用来解析视频号链接；会过期。**可以直接在左下角「设置 → 平台账号」里用微信扫码登录** |
| `BILIBILI_COOKIE` | 可选 | B 站登录态（`SESSDATA=…`），用来读更多评论；不配置时 B 站只给前 3 条热门评论，弹幕不需要登录。**可以在左下角「设置 → 平台账号」里用 B 站 App 扫码登录** |
| `ALCEDO_BIN` / `ALCEDO_URL` | 可选 | 额外平台解析：本地 alcedo 可执行文件或 `alcedo serve` 地址；可运行 `./scripts/install-alcedo.sh` 安装 |
| `SCREENTEXT` | 可选 | 画面文字识别（每秒一帧读出字幕和画面上的字，默认开启）；`SCREENTEXT=off` 关闭。后端见上方"两个平台的识别后端" |
| `BROWSER` | 可选 | 浏览器操作（Playwright 无头 Chromium，默认开启，跟"联网"开关走）；第一次要下载浏览器：`cd backend && uv run playwright install --only-shell chromium`；`BROWSER=off` 关闭 |
| `DECISION` / `DECISION_MODEL` | 可选 | 决策模块（本机 Ollama，默认开启、`qwen3.5:9b`）：过滤搜索结果、拦截网页注入、判断是否需要查资料；Ollama 没开时自动退回简单规则 |
| `INTENT_LLM_FALLBACK` | 可选 | 问题分类的主模型回退（默认开启）：本地决策模型不可用时，由问答主模型在 `INTENT_LLM_FALLBACK_TIMEOUT`（默认 5）秒内从六个固定类别中选一，超时或答不出才退回关键词规则；`off` 关闭。回退的 token 用量与前台等待耗时记录在路由事件里，供预算统计；耗时不含返回后继续完成的后台连接清理 |

其余配置项（转写模型、搜索引擎顺序、工具轮数等）见 [backend/README.md](backend/README.md)。

## 目录

```
dev.sh            macOS / Linux 开发环境一键检查与启动
start.py          跨平台本机浏览器版启动器（Windows 可直接双击 start.cmd）
backend/          FastAPI 后端：链接解析、抽帧、语音转写、问答与工具调用、决策模块、会话存储
  README.md       后端说明：接口、每个模块的做法与实测结果、全部配置项
front/            React + Vite 前端：导入、对话、时间轴、工作台、笔记、节点画布
desktop/          Electron 桌面端封装（macOS / Windows 安装包）
docs/
  media/          README 的演示视频与功能 GIF（来源见 docs/media/README.md）
  screenshots/    较早版本的界面截图
  design.md       最初的需求说明
  design_2.md     前端设计规范（视觉 token、组件、动效、对话界面）
deploy/           Linux、华为云与容器部署说明
scripts/          可选工具安装脚本
datas/            测试数据（解析器用例）与开发过程中导出的对话记录
```

运行时数据（抽到的帧、会话数据库 `sessions.sqlite3`）在 `backend/data/`，不进 git。

## 测试

```bash
cd backend && uv run pytest               # 后端单元测试，不联网
cd backend && uv run python scripts/check_links.py   # 用 datas/ 里的真实链接验证 B 站解析（联网）
cd front && npm run build                 # 前端构建检查
cd front && npm run test:e2e              # 前端端到端测试（Playwright）
cd backend && uv run python scripts/eval.py --judge   # 回答质量评测：29 道固定题，真实模型，约 5 分钟
cd backend && uv run python scripts/log_stats.py      # 最近 7 天的使用统计：耗时、token、工具、失败原因
```

**回答质量评测**（`backend/evals/cases.json`）：7 个真实视频（B 站 5 个、视频号 2 个）上的 29 道题，覆盖转写里的事实和时间点、细看某段画面、视频里没说的事（要说没提到而不是编造）、查资料和核实说法、关掉联网、只问选中的帧、评论区和弹幕、视频号评论读不到、浏览器、没有口播的视频。每题有自动检查（必须/不能调用哪些工具、回答里必须/不能出现什么、有没有引用时间点），加 `--judge` 时再由模型按评分标准打分。脚本自己起一个后端（数据在 `backend/data/evals`，不影响正在用的），视频只解析一次，每题不带对话历史；结果存在 `backend/data/evals/results/`，并和上一次对比通过率、耗时和 token。改提示词、换模型、调工具之后跑一遍，看有没有退步。模型评分有一定随机性，单题从 2 分掉到 1 分先看回答本身再下结论。

**日志**：后端把每次回答（耗时、token、调用了哪些工具及各自耗时、失败原因）、链接解析、抽帧、转写、扫码登录和未处理的异常写成 JSON 行，存在 `backend/data/logs/日期.jsonl`（保留 30 天），终端里同时打一行摘要。`log_stats.py` 汇总这些日志，加 `--errors` 列出最近的失败和堆栈。

前端端到端测试（`front/e2e/`）在真实的 Chromium 里操作页面，但所有 `/api` 请求都由 `e2e/mock-api.js` 在浏览器内直接应答，所以不需要启动后端、不联网、不花模型费用，结果每次都一样。覆盖：解析链接 / 本地上传 / 解析失败、回答里步骤与文字的顺序、时间点和链接、来源卡片、搜索步骤的可视化、联网开关随问题发送、`/` 命令菜单、时间轴收起与自动展开、停止、重新回答、历史会话（新旧两种保存格式）。

- 测试时禁用了 WebGL：无头浏览器里雕塑用软件渲染、每帧回读像素，会把页面拖到按钮一直无法点击；页面因此显示设计规范要求的静态替代图，这条路径也一并测到。
- 测试自己起一个 Vite（5199 端口），不影响 `./dev.sh`。第一次运行如果提示缺少浏览器：`npx playwright install chromium`。
- 失败时 `front/test-results/` 里有截图、页面快照和可回放的 trace（`npx playwright show-trace …`）。

## 部署与更多文档

- [本机浏览器版](docs/WINDOWS_LOCAL.md)：Windows / macOS / Linux 本机启动、环境准备与配置优先级。
- [桌面端说明](desktop/README.md)：Electron 桌面应用本地调试与安装包构建。
- [后端说明](backend/README.md)：API、模块实现、模型和解析配置。
- [华为云部署](deploy/huawei/README.md)：openEuler / aarch64 环境准备与识别依赖。
- [容器部署](deploy/linyi/README.md)：服务部署与运行配置。
- [前端自定义](docs/frontend-customization.md)：文案、视觉和界面配置。

前端使用 React 18、Vite、Three.js 与 GSAP；后端使用 Python、FastAPI、SQLite 和 ffmpeg，通过 SSE 推送解析与问答过程，模型接口兼容 OpenAI 协议，也支持本地 Ollama。

## 许可证

本项目自行编写的代码和文档采用 [MIT License](LICENSE)，已有单独许可或来源声明的内容除外。

第三方代码、依赖、字体、模型权重、数据集和示例媒体保留原有授权，详见 [第三方许可说明](THIRD_PARTY_NOTICES.md)。其中 React Bits 的引入版本附带 Commons Clause 限制，GSAP 使用自身许可，不能将仓库内全部内容笼统称为 MIT。
