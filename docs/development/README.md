# 帧寻开发与测试

[项目首页](../../README.md) · [本机使用](../WINDOWS_LOCAL.md) · [人和 AI 的协作记录](ai-collaboration.md) · [后端接口与配置](../../backend/README.md)

## 从使用场景找代码

| 想了解的问题 | 前端入口 | 后端入口 |
| --- | --- | --- |
| 粘贴链接或上传文件后，视频怎样变成时间轴？ | [导入面板](../../front/src/stages/ImportPanel.jsx) | [导入任务](../../backend/modules/routes/import_routes.py)、[抽帧](../../backend/modules/frames/)、[语音](../../backend/modules/transcript/)、[画面文字](../../backend/modules/screentext/) |
| 只发一张截图，怎么找到对应步骤？ | [提问框](../../front/src/components/Composer.jsx) | [截图匹配](../../backend/modules/agent/locate.py)、[请求组装](../../backend/modules/agent/run.py)、[补看与慢放](../../backend/modules/agent/tools.py) |
| 如何回到原片、把步骤存进笔记？ | [步骤卡](../../front/src/components/bench/StepsTab.jsx)、[笔记](../../front/src/components/bench/NotesTab.jsx) | [来源检查](../../backend/modules/agent/evidence.py)、[笔记导出](../../backend/modules/notes/export.py) |
| 练习题用到了哪些资料？ | [学习练习](../../front/src/study/StudyWorkspace.jsx)、[资料导入](../../front/study/src/slides/ImportSlide.vue) | [题目依据](../../backend/modules/study/evidence.py)、[生成题核验](../../backend/modules/study/question_verifier.py)、[题库与复习](../../backend/modules/study/recall/) |

## 开发启动

普通使用请先看[本机启动](../../README.md#本机启动)。在 macOS 或 Linux 开发时，准备相同工具，在仓库根目录执行以下命令。

```bash
./dev.sh --check
./dev.sh
```

脚本检查环境、同步依赖并启动 FastAPI 和 Vite。默认后端端口为 8000，前端端口为 5173，支持热重载。它会尝试停止同端口的本项目旧进程。要保留正在使用的服务，可为第二份实例单独分配端口与数据目录。

```bash
API_PORT=8011 WEB_PORT=5191 GONGJING_DATA_DIR=/tmp/frameseek-dev ./dev.sh
```

- **识别依赖**　本机启动器在 Windows 和 Linux 安装 `cloud` 与 `study` 依赖组。Linux 手动启动后端时可用 `uv sync --frozen --python 3.12 --extra cloud --extra study`。无图形界面的服务器请保留锁文件里的 headless OpenCV 配置，参见 [openEuler 部署](../../deploy/huawei/README.md)。
- **问答与工具**　在「设置」选择主模型、视觉模型和语音转写服务。[配置来源](../../backend/README.md#配置来源)说明哪些选项需要进程环境变量。联网检索、浏览器和论文工具见[工具调用](../../backend/README.md#工具调用)。本机决策模型用 `DECISION` 和 `DECISION_MODEL` 配置，主模型分类回退由 `INTENT_LLM_FALLBACK` 控制。
- **实验入口**　已有 Blender 节点图的独立画布、脚本导出和联动默认关闭。需要开发验收时，同时设置后端 `RECIPE_ENABLED=1` 和前端启动或构建变量 `VITE_RECIPE=1`。前端根据 `/api/health` 的 `recipe_enabled` 和设置保存结果显示操作按钮。未包含画布的客户端只能管理本机服务，不能通过这个开关给当前版本添加画布。这两个开关都不会恢复已下线的「抄作业」命令。阅读原对话里的报告、截图提问和步骤卡均不需要开启画布。

## 先跑一组小测试

以下命令都从仓库根目录开始。第一组经过真实问答入口，用模拟模型检查截图、说明和慢放帧的顺序。第二组检查定位、回看依据和生成题核验。

```bash
(cd backend && uv run --frozen --python 3.12 --extra study python -m pytest -q tests/agent/test_zoom_attachment_order.py tests/agent/test_prelook_attachment_edges.py)
(cd backend && uv run --frozen --python 3.12 --extra study python -m pytest -q tests/deployment/test_launcher.py tests/frames/test_locate.py tests/frames/test_locate_multiscale.py tests/agent/test_evidence.py tests/frames/test_replay.py tests/study/test_study_questions.py tests/study/test_study_question_verification.py)
(cd front && node --test test/studyVideo.test.mjs test/commandPalette.test.mjs test/workspaceNavigation.test.mjs)
```

## 完整检查

以下为常用的本地检查，前端建议使用与 [CI](../../.github/workflows/ci.yml) 一致的 Node.js 22。Windows 可分别进入 `backend`、`front` 后执行括号内对应的命令。

```bash
(cd backend && uv run --frozen --python 3.12 --extra study python -m pytest -q)
(cd front && npm ci && node scripts/prepare-study.mjs --install-only)
(cd front && npm run test:unit && npm run test:study)
(cd front && npm run build && npm run check:budget)
(cd front && npx playwright install chromium && npm run test:e2e)
```

[Playwright 配置](../../front/playwright.config.js)使用独立的 5199 端口和[模拟 API](../../front/e2e/mock-api.js)，失败时可在 `front/test-results/` 查看截图与 trace。桌面端测试和打包见[桌面端说明](../../desktop/README.md)。

## 用真实内容评测

以下命令在 `backend/` 下运行。可用 `uv run python -m scripts --help` 查看[所有工具与迁移对照](../../backend/scripts/README.md)。链接检查需要网络，模型评测可能产生调用费用。测试真实链接前请确认有权使用相关素材。

| 命令 | 核对内容 |
| --- | --- |
| `uv run python -m scripts check_links` | 用样例链接检查解析器 |
| `uv run python -m scripts eval --judge` | 根据[评测题](../../backend/evals/cases.json)核对工具调用、时间引用和回答。独立实例将结果保存在 `backend/data/evals/results/` |
| `uv run python -m evals.long_video_regression --output <仓库外目录>` | [长视频离线回归](../evals/long-video-regression.md)，使用合成样例，不联网、不调用模型 |
| `uv run python -m scripts log_stats` | 汇总本地日志的耗时、用量、工具调用和失败原因。加 `--errors` 可查看异常 |

还可以按[步骤卡核对指南](../evals/step-eval.md)逐张检查操作与画面是否一致。相关记录包括 [MotionBench 视频问答](../experiments/2026-10-17-motionbench.md)、[软件教程步骤评测](../evals/vg-gui-bench.md)和[语音、画面文字识别基线](../evals/recognition-baseline.md)。

[前端自定义](../frontend-customization.md) · [演示素材](../media/README.md) · [华为云部署](../../deploy/huawei/README.md) · [容器部署](../../deploy/linyi/README.md)
