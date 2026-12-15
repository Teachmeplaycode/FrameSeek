# 帧寻 FrameSeek 桌面端（Electron）

将帧寻前端构建产物（`front/dist`）与本地 FastAPI 后端（`backend/cloud_app.py`）封装为独立桌面应用，支持 macOS（`.app` / `.dmg` / `.zip`）与 Windows（NSIS `.exe` 安装包）。

## 运行原理
- 应用启动时自动挑选一个本机空闲 `127.0.0.1` 端口并拉起 `cloud_app:app`，同时以单端口提供 API、学习空间（`/study/`）和静态前端页面。
- 打包态将数据、配置与日志隔离在系统应用目录，不污染应用本体：
  - macOS：`~/Library/Application Support/帧寻 FrameSeek/`（`data/`、`config/`、`logs/`、`backend-venv/`）
  - Windows：`%APPDATA%\帧寻 FrameSeek\`
- Python 环境查找优先级：
  1. 环境变量 `FRAMESEEK_PYTHON`
  2. 在启动页「选择 Python 环境」保存的解释器路径
  3. Windows x64 安装包自带 Python 3.12 和锁定的后端、学习依赖。覆盖安装后自动跳过旧的 `backend-venv`，即使旧配置指向它也不会使用或清理它。无需另装 Python、uv 或 C++ 编译器。
  4. 开发模式下的 `backend/.venv`
  5. macOS 或开发模式下应用托管的 `userData/backend-venv`（若首次运行不存在且本机安装了 `uv`，将自动执行一次 `uv sync --no-dev` 初始化）

## 学习组件存储

桌面开发版和安装版都以启动器传入的 `GONGJING_DATA_DIR` 为数据目录。开发版默认使用 `backend/data`，安装版默认使用系统应用目录下的 `data`。可以在启动前将 `GONGJING_DATA_DIR` 指向自定义目录。更改目录不会搬迁或删除原有学习记录。

Windows 只有 C 盘也可使用。桌面学习组件的设置与模型缓存位于数据目录下的 `recall`，OCR 每个任务仅在 `recall/.runtime/ocr-tmp` 内创建独立目录，处理结束后清理。旧的 `REVIEW_RUNTIME_ROOT` 和 Paddle 缓存变量不覆盖桌面路径。独立运行的 Recall 仍遵循原来的盘符限制。

## 常用命令
```bash
# 安装桌面端依赖
npm --prefix desktop install

# 运行桌面运行时单测
npm --prefix desktop test

# 本地开发模式直接启动桌面窗口（需先构建 front/dist）
npm --prefix desktop run prepare:web
npm --prefix desktop run dev

# 生成应用图标（icon.png / icon.icns / icon.ico，macOS）
npm --prefix desktop run icons

# 打包 macOS 安装包（输出在 desktop/dist/）
npm --prefix desktop run dist:mac

# 打包 Windows NSIS 安装包（构建机需 uv 0.12.9，依赖仅使用通过锁文件哈希校验的 wheel）
npm --prefix desktop run dist:win
```

## 跨平台 CI 打包
GitHub Actions 工作流 [.github/workflows/desktop-build.yml](../.github/workflows/desktop-build.yml) 支持手动触发（`workflow_dispatch`）或推送 `v*.*.*` 标签自动构建 macOS (`arm64`) 与 Windows (`x64`) 安装包。
