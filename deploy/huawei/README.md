# 华为 AI 开发者空间部署

## v0.2.0 独立 WebUI 环境（2026-12-13）

从「环境管理」进入「帧寻 FrameSeek 0.2.0」，选择「WebUI」。卡片由平台托管，使用回环端口 `17086` 和独立的读写目录 `/root/workspace/frameseek-release`。启动命令是 `bash /root/workspace/frameseek-release/launcher.sh`。后面的 `17080` 和 `platform-start.sh` 对应旧环境的源码部署方式。两套目录和启动脚本不能混用。

这次 bwrap 沙箱实际提供 Python 3.9.9，缺少 ffmpeg。已部署的卡片使用 v0.2.0 预构建网页和后端、单独的 Linux aarch64 Python 3.12.14、FFmpeg 与 FFprobe。启动脚本在解压前核对包的 SHA-256，通过 `--no-same-owner` 解包，在专用虚拟环境里按哈希安装视频与学习依赖，完成自检后启动服务。新建源码环境时先在**目标沙箱内**检查 `uname -m`、`python3 -V`、`ffmpeg -version` 和 `ffprobe -version`，再按下方源码流程准备依赖。

在已部署卡片的挂载目录中检查以下文件即可定位启动阶段。

| 文件 | 核对内容 |
| --- | --- |
| `startup.log` | 运行时校验、依赖导入、ASR 权重校验和最终监听地址 |
| `validation.log` | 临时回环服务上的 PDF 提取、网页、学习 API、抽帧、SSE 和会话保存 |
| `model-download.log` | faster-whisper small 下载与校验 |

从 WebUI 上传含语音的测试视频，再打开时间轴和「工作台 → 转写」核对实际产出。回环自检用的是无音轨视频，无法验证转写。卡片内的 `frameseek-020/private/` 存放独立配置、数据与模型缓存，请勿随项目分发。学习 API 和模型设置保留本机访问限制。未配置主模型时可以抽帧和本地转写，不能据此确认视觉问答、笔记或出题可用。演示完毕请在开发者空间关机以停止核时消耗。

## 已读取的云环境（2026-10-17）

- openEuler 22.03 LTS，Linux aarch64，7 个可用 CPU，约 12 GiB 内存，无 swap。
- `/root` 所在盘约 100 GiB，初次检查约 90 GiB 可用；平台声明 `/root` 持久化。
- Python 3.11.16、Node.js 22.23.3、npm、uv、git 已提供。PyPI 与 npm 连通性检查返回 200。
- 未找到 NVIDIA / Ascend 设备节点，也未找到 nvidia-smi / npu-smi。当前按 CPU 环境部署。
- 平台显示按核时计量，关闭标签页不会立即关机；需要时从平台执行关机。
- “环境管理 → 创建 → 手动搭建”支持 bwrap 沙箱、启动脚本、读写/只读挂载以及 Web UI 端口。页面建议使用 17000–17999。
- DevBridge 能创建公网隧道。应用含上传、会话与账户接口，在访问控制确认前不要创建公开隧道。

这些信息来自当前已打开的开发者空间；尚未读取比赛完整规则，不能据此断言外部模型 API 或评审访问方式满足赛规。

## 运行结构

浏览器 → 平台的受控服务入口 → `17080` → FastAPI API + Vite 构建产物。

- 代码：`/root/workspace/gongjing`。
- 数据：普通启动脚本默认为 `/root/gongjing-data`；本轮创建的平台卡片覆盖为 `/root/runtime/gongjing/data`。由 `GONGJING_DATA_DIR` 指定，与本机历史数据隔离。
- ASR：faster-whisper，CPU int8，默认 small、4 线程、单识别任务。首次使用需要下载模型；速度与中文效果需在云端实测。
- 当前云环境访问 Hugging Face 下载失败，改用 ModelScope 的 `pengzhendong/faster-whisper-small`，约 464 MiB，落盘到 `/root/runtime/gongjing/models/whisper-small`。平台启动脚本显式使用本地路径。
- 视频画面文字识别使用 RapidOCR ONNX。单个算子默认使用 3 个线程（`OCR_THREADS`），算子间线程数为 1。`start.sh` 另将 OpenMP 和 OpenBLAS 的默认线程数设为 2。
- Mac 原有 mlx-whisper / Vision 默认路径保留。
- 本机 Ollama 决策服务及 Playwright 浏览器工具在云启动脚本中默认关闭，待单独部署验证后开启。
- 主问答使用比赛允许且支持图片输入、工具调用与流式输出的模型服务；本项目不把平台编程助手直接当作应用模型接口。

## 准备与启动

源码包包含前后端代码、依赖清单与部署脚本。打包时排除 `backend/tests/`、`backend/evals/`、`backend/scripts/`、`front/e2e/`、`front/test/`、运行数据和本机设置。`front/study/src/` 内的 `.spec.ts` 文件仍随源码打包。

准备 Python 3.11 或更高版本、Node.js 22.18 或更高版本、npm、ffmpeg 和 ffprobe。建议使用 Python 3.12。如果没有 uv，请确认 Python 能创建带 pip 的虚拟环境。

```bash
# 本机打包，默认输出到系统临时目录（脚本会打印路径）；也可 --output /目标目录/源码包.tar.gz
python3 deploy/huawei/bundle.py   # 从 git 跟踪的 backend/、front/、deploy/huawei/ 筛选文件

# 平台资源管理器上传到 /root/workspace 后，在平台命令行运行
cd /root/workspace
tar --no-same-owner -xzf gongjing-cloud-source.tar.gz
# 系统 ffmpeg 需含 ffprobe；ARM openEuler 上使用官方系统仓库
dnf install -y ffmpeg
bash gongjing/deploy/huawei/prepare.sh
bash gongjing/deploy/huawei/download-asr.sh   # 可传目标目录；从固定 ModelScope 提交直接下载文件，校验通过后安装
# 临时调试：前台运行，退出终端即停止
bash gongjing/deploy/huawei/start.sh
curl --fail http://127.0.0.1:17080/api/health   # 另开一个终端检查
```

打包脚本保留文件权限位，将归档内的 UID 和 GID 统一设为 0，并清空用户名和组名。解压时使用 `--no-same-owner`，让文件归当前用户所有。旧包若在华为沙箱中报 `Cannot change ownership`，也可用上述命令解压到新的空目录。

`prepare.sh` 先检查所需命令，再安装视频处理和学习练习依赖。主站的 `prebuild` 会按学习工作台自己的锁文件安装依赖并构建。脚本检查 `front/dist/index.html` 和 `front/dist/study/index.html` 两个入口。公开演示模式（`PUBLIC_DEMO=1`）已开放学习页与带 `X-Study-Scope` 隔离的学习接口（文档导入/上传仍需登录正式账号，匿名写入返回 401）。

**进程守护**：不要用 `nohup … &` 长期运行，进程异常退出后不会被拉起。平台卡片使用 `platform-start.sh`，由平台负责启动与重启；普通云主机使用 `deploy/huawei/zhenxun.service`（systemd，`Restart=on-failure`，停止时给进行中的回答 45 秒收尾），用法写在文件开头。

平台卡片请使用 `platform-start.sh` 的内容作为启动脚本；它同时设置本地 ASR 权重路径与沙箱持久化数据目录。普通 `start.sh` 优先采用已下载的 `/root/runtime/gongjing/models/whisper-small` 目录；可用 `ASR_LOCAL_MODEL_DIR` 指定其他预下载目录，或用 `ASR_MODEL` 显式覆盖。没有本地目录时才使用模型名 `small`（首次转写需要访问模型源）。

### 本机 Qwen3-ASR 试用

在独立工作区测试时，可在预下载 Qwen3-ASR 0.6B 与 Qwen3 ForcedAligner 0.6B 后，显式选择本机千问。先完成常规部署准备，再安装锁定的 CPU 推理依赖：

```bash
cd /root/workspace/gongjing/backend
UV_PROJECT_ENVIRONMENT="$PWD/.venv" uv sync --frozen --python 3.12 --extra cloud --extra study --extra qwen-local-torch --no-dev --system-certs
export ASR_BACKEND=qwen-local
export ASR_CPU_THREADS=4
export QWEN_LOCAL_RUNTIME=torch
export QWEN_LOCAL_MODEL=/root/runtime/gongjing/models/qwen3-asr-0.6b
export QWEN_LOCAL_ALIGNER=/root/runtime/gongjing/models/qwen3-forcedaligner-0.6b
HF_HUB_OFFLINE=1 .venv/bin/python -c 'from modules.transcript.asr import available; assert available()'
bash ../deploy/huawei/start.sh
```

两个模型路径应指向含权重、配置和 tokenizer 文件的完整模型目录。可在可访问权重源的机器上预下载，再复制到持久化模型目录。`ASR_CPU_THREADS` 控制推理线程数。华为启动脚本默认使用 faster-whisper small。切换前应在目标机上测量速度和内存。[本机模型安装](../../backend/README.md#本机-qwen3-asr)

### 依赖解析：headless Linux 上不能让 rapidocr 拉入 opencv-python（2026-10-20 实测）

rapidocr-onnxruntime 声明依赖非 headless 的 `opencv-python`：它需要 libGL（无显示器的服务器没有），且与项目主依赖 `opencv-python-headless` 都安装 `cv2` 目录，两者共存互相破坏（后装者覆盖，卸载时又会删掉共用文件，必须强制重装才能修复）。干净 openEuler aarch64（无 libGL）上直接 `pip install rapidocr-onnxruntime` 的结果是 `import cv2` 报 `ImportError: libGL.so.1`（退出码 1，已实测复现）。

修复已固化，两条路径都不需要手动卸装：

- **有 uv 时**，`uv sync --frozen --python python3 --extra cloud --extra study --no-dev --system-certs` 安装 `backend/uv.lock` 锁定的版本。项目在 `backend/pyproject.toml` 中排除了 `opencv-python`。可用 `GONGJING_PYPI_INDEX` 或 `UV_DEFAULT_INDEX` 指定镜像源。
- **无 uv 时**，脚本在虚拟环境内用 `pip install --no-deps -r` 安装锁文件导出的固定版本，避免 RapidOCR 引入 `opencv-python`。依赖变更后，在项目根目录执行 `cd backend && uv export --frozen --extra cloud --extra study --no-dev --no-hashes --no-emit-project -o ../deploy/huawei/requirements-cloud.txt` 更新清单。

两条安装路径均使用 `start.sh` 启动服务的 `backend/.venv`。脚本只在运行 `uv sync` 时覆盖平台的 `UV_PROJECT_ENVIRONMENT`，然后检查该虚拟环境能否导入 Uvicorn、OpenCV、RapidOCR、faster-whisper、PyMuPDF（`fitz` 和 `pymupdf`）与 Pillow（`PIL.Image`）。缺少学习组件时，请重新运行 `prepare.sh`，避免只同步 `cloud` 组而移除 PDF 依赖。

2026-11-30 在干净的 Linux aarch64 容器（python:3.12-slim，无 libGL）里实测两条路径：版本与锁文件一致（如 fastapi 0.143.1、rapidocr-onnxruntime 1.4.4、opencv-python-headless 5.0.0.93），没有安装 opencv-python，`uv.lock` 未被改写，RapidOCR 识别合成文字正确。

回归保障：`backend/tests/deployment/test_cloud_deps.py` 锁定这些约束（主依赖保持 headless、cloud 组不含 opencv-python、uv exclusion 存在、`prepare.sh` 两条路径都只装锁定版本、`requirements-cloud.txt` 与 `uv export` 当前输出一致——锁更新后忘记重新导出会让测试失败）。

主模型配置项：`LLM_PROVIDER=deepseek`（本项目通用 OpenAI 兼容客户端名称）、`LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`。密钥在云端单独配置，不从本机代码包迁移；切勿写进前端或提交到仓库。先确认服务支持 `image_url` 与工具调用；仅文字模型不能承担视频画面问答。

`start.sh` 的配置从进程环境读取；后端也能读取 `backend/.env` 中的模型配置。ASR/OCR 的后端选择优先由启动进程设置。无主模型密钥时 `/api/health` 仍返回 `ok=true`、`model=null`，只代表 Web/API 已启动。

## 公网演示模式

对外开放时在启动环境里设 `PUBLIC_DEMO=1`（`backend/modules/accounts/visitors.py`）：

- 每个浏览器拿到一个签名 Cookie 里的匿名访客 ID；会话归创建它的访客，别人列不出、打不开、问不了、删不掉（返回 404）。
- 平台账号接口全部返回 403，前端隐藏「账号」按钮。
- 只能导入 `PUBLIC_PLATFORMS` 里的来源，默认 `bilibili,local`（B 站与本地上传）。
- `VISITOR_SECRET` 指定 Cookie 签名密钥；不设时自动生成并保存在数据目录的 `visitor_secret`。

本机桌面版不设这个变量，行为不变。

## 验证清单

1. `ffmpeg` / `ffprobe` 可用，能够实际编码和解码短测试视频。
2. 页面、静态资源与 `/api/health` 可访问，未知 `/api/*` 返回 404。
3. 使用合成测试视频验证上传、抽帧、SSE 进度、OCR、会话持久化。
4. 使用公开或已授权的带语音素材验证 ASR 时间戳和耗时。无语音合成视频只能验证静音处理，不能证明转写准确。
5. 接入赛规允许的主模型后，验证图片 + 转写输入、工具调用、回答时间戳及流式输出。
6. 验证平台入口的登录控制与评审访问方式，再安排分享。

本轮本地验证：29 项相关测试通过，前端 production build 通过，单端口入口的页面、API、资源及 API 404 检查通过。

## 本轮云端已验证的结果

- 平台卡片名称：GongJing 视频理解工作台，bwrap 运行时，17080 端口。启动脚本模板位于 `/root/template/gongjing/start.sh`，额外读写挂载 `/root/workspace/gongjing`。
- 已实际通过平台 WebUI 按钮，经华为登录入口打开前端，并完成合成视频上传。
- 9 秒、83 KiB 的合成视频：48/48 帧成功，OCR 读出 `GONGJING TEST 123`，会话保存成功。
- 用户明确授权后，仅迁移 DeepSeek 模型配置到云端 `backend/.env`（0600 权限），未迁移账号 Cookie。临时传输文件已移出上传目录，本机临时凭证文件已删除。
- 实际图片问答成功：界面显示约 2.8 秒、11,431 输入 token、335 输出 token。模型正确识别圆形和文字，对实际水平右移误述为“右上”，因此该测试只证明调用链可用，不能视为动作方向准确性验收通过。
- 初次 ASR 因 Hugging Face 下载不可达报 `LocalEntryNotFoundError`；已从 ModelScope 下载本地模型并更新平台启动脚本。重启后的合成素材测试中 ASR 返回 `empty`，与测试音无口播相符。尚未用真实口播验证中文转写准确率和长视频速度。
- 重启后执行 `smoke.py`，任务 `aa3145d5168d`：页面、健康接口、未知 API 的 404、上传、48/48 帧、JPEG 数据、OCR、SSE 事件及会话列表检查全部通过。OCR 字幕覆盖 0–9 秒，内容为 `GONGJING TEST 123`。云端日志：`/root/workspace/gongjing-smoke-result.log`。

ModelScope 来源：[faster-whisper-small](https://modelscope.cn/models/pengzhendong/faster-whisper-small)。在此部署中仅使用转换后的权重及分词文件。

## 托管笔记自检

在**含本次代码的源码包**里，用安装了项目依赖的 Python 3.12 从项目根目录执行以下命令。旧版 WebUI 卡片需先更新代码，不能据此前的上传验证推断新版笔记可用。

```bash
backend/.venv/bin/python deploy/huawei/smoke.py --notes
```

命令在回环地址启动临时实例，用两个临时账号分别创建同名笔记，验证匿名访问限制、跨账号拒绝、过期保存与删除、历史回看、附件隔离。重启进程后重新登录并核对正文和附件字节。成功时打印三行 PASS。临时目录随后清理。该命令不读取现有服务的会话，不连接外部模型或对象存储，也不修改正在运行的服务。它只验证当前环境的后端，不能证明重建云环境后挂载卷仍保留。

实际 WebUI 要提供网页笔记，需要独立的应用账号和持久化的数据目录。部署前确认平台访问控制、注册策略与容量，使用独立的 `GONGJING_DATA_DIR`，以 `PUBLIC_DEMO=1` 启动账号模式。登录正式账号后才会出现笔记入口。保留原单用户卡片的默认运行方式，不要在共用旧数据目录上直接切换模式。管理员需另行安排备份和恢复演练。

## 公开模式独立自检（`--public`）与部署/升级/回退流程

新版 `PUBLIC_DEMO=1` 对 `/api/videos` 与 `/api/study/recall/api/ocr/import` 要求登录后访问，不能再用旧单人模式的匿名 `smoke.py <video>` 去测运行中的公开实例。请在隔离临时实例中运行：

```bash
# 1. 公开模式完整自检（匿名拦截、双账号隔离、合成视频上传抽帧/SSE、PDF 原生文本与学习域隔离）
#    注意：--public 禁止传入 --base，避免触碰线上站点与真实数据；日志不输出 study_scope/密码/Cookie
backend/.venv/bin/python deploy/huawei/smoke.py --public /tmp/synthetic.mp4

# 2. 托管笔记双账号与重启持久化自检（保留原有 --notes）
backend/.venv/bin/python deploy/huawei/smoke.py --notes
```

- **自检范围明示**：`--public` 仅使用无音轨合成视频与合成 PDF，在临时回环进程中验证页面资源、匿名 401、账号与学习域隔离、抽帧、JPEG、SSE 与会话保存；明确打印 `ASR=none, OCR=disabled` 及 `No external models tested`，不代表外部大模型、OCR 或真实口播 ASR 已验证。
- **可复用部署 / 升级 / 回退步骤**：
  1. **打包（本机）**：`python3 deploy/huawei/bundle.py`（仅打包 git 跟踪代码，密钥、Cookie、账号配置与运行数据库一律不入包）。
  2. **备份与升级（目标机）**：解压到带版本号的新目录（`tar --no-same-owner -xzf ...`），保留旧版本目录与持久化 `GONGJING_DATA_DIR`/`GONGJING_CONFIG_DIR` 不覆盖；在新目录执行 `prepare.sh`、运行 `--public` 与 `--notes` 自检通过后，再切换软链/启动脚本指向新目录并重启守护进程。
  3. **验收（在线）**：先核对 `curl --fail http://127.0.0.1:17080/api/health`（仅检查 `ok`、`public`、`version`，勿把账号、学习域 `study_scope` 或响应中的敏感字段落盘到公共日志），再用独立测试账号核验真实口播视频转写与主模型问答。
  4. **回退**：若新版验收失败，停止服务并将启动指向切回保留的旧版本目录重启即可；升级前如涉及数据库或对象存储目录变更，先确认快照可用再回切。

## 框选寻物与索引复用

`POST /api/link-jobs/{job_id}/object-search` 沿用视频查看权限。请求只含参考帧编号、归一化选框、时间方向和保存选择。默认在当前站点检索，桌面离线可用。这个步骤无需模型密钥。后续将候选附加到提问时，沿用原有的模型设置。

1. 在已有采样帧上建立缩略图索引，指纹绑定格式版本、按时间排序的时间点和各帧文件内容。默认每个会话缓存一份。重试换帧会使旧索引失效。
2. 跳过参考画面及邻近时刻，先匹配缩略图的纹理与颜色，再对最多 12 个候选帧做局部复核，最多展示 5 个结果。检索详情显示当前请求实际筛查与复核的帧数。外观相似和坐标变化无法证明物品身份或移动事件。
3. 配置华为云 OBS 和 PostgreSQL 清单的站点，正式账号可为自己的视频勾选云端复用。鲲鹏应用用 RDS 按账号和指纹定位清单。首次保存由 EVS 留副本，私有 OBS 保存压缩的全片采样缩略图，RDS 登记大小、摘要和同步状态。复查时先核对清单与会话缓存，缓存未命中再从 OBS 取回并校验内容。断网、配额不足或校验异常时，仍可根据会话画面检索。页面会显示本次实际采用的路径。
4. 索引含可辨认的画面，按备份配额独立保存。删除源视频后如需一并清除索引，请在「备份与迁移」里移除对应的「寻物索引」图片。未勾选时不会为本次查找读写 RDS 或 OBS。不同站点之间不会传输视频或索引。

测试可在 backend 目录运行 `python -m pytest -q tests/frames/test_find_object.py tests/frames/test_cuts.py tests/agent/test_resume.py`，在 front 目录运行 `npm run test:e2e -- e2e/object-finder.spec.js`。自动化测试使用合成素材和存储替身。真实云验收另在隔离应用中进行，核对账号隔离、热缓存、清缓存后从 OBS 恢复，以及清理后的对象与数据库状态。
