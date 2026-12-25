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

macOS 更新后会继续使用已有的托管环境。安装包在 `Resources/pinyin-compat` 中附带本地转写校正所需的 pypinyin 和上游 MIT 许可。启动器把它放在托管解释器的模块查找路径末尾，已安装的模块优先。这个兼容步骤可离线运行，无需修改虚拟环境。显式选择的 Python、项目自建环境和 Windows 运行时均沿用原有启动方式。

## 学习组件存储

桌面开发版和安装版都以启动器传入的 `GONGJING_DATA_DIR` 为数据目录。开发版默认使用 `backend/data`，安装版默认使用系统应用目录下的 `data`。可以在启动前将 `GONGJING_DATA_DIR` 指向自定义目录。更改目录不会搬迁或删除原有学习记录。

Windows 只有 C 盘也可使用。桌面学习组件的设置与模型缓存位于数据目录下的 `recall`，OCR 每个任务仅在 `recall/.runtime/ocr-tmp` 内创建独立目录，处理结束后清理。旧的 `REVIEW_RUNTIME_ROOT` 和 Paddle 缓存变量不覆盖桌面路径。独立运行的 Recall 仍遵循原来的盘符限制。

## 常用命令
```bash
# 使用与 CI 一致的 Node 22，在仓库根目录安装桌面端依赖
node -v
npm --prefix desktop ci

# 首次运行桌面单测或构建前端时，先安装前端与题库解析器依赖
npm --prefix front ci
npm --prefix front/study ci

# 运行桌面运行时单测
npm --prefix desktop test

# 本地开发模式直接启动桌面窗口（需先构建 front/dist）
npm --prefix desktop run prepare:web
npm --prefix desktop run dev

# 生成应用图标（icon.png / icon.icns / icon.ico，macOS）
npm --prefix desktop run icons

# 打包 macOS 安装包（输出在 desktop/dist/）
# 如需离线提供拼音库，可先将 FRAMESEEK_PYPINYIN_WHEEL 设为 backend/uv.lock 中对应的官方 wheel 路径
npm --prefix desktop run dist:mac

# 打包 Windows NSIS 安装包（构建机需 uv 0.12.9，依赖仅使用通过锁文件哈希校验的 wheel）
npm --prefix desktop run dist:win
```

构建 macOS 安装包时，打包脚本按 `backend/uv.lock` 中的 SHA-256 校验 pypinyin 的通用 wheel，并保留原作者的完整 MIT 声明。未指定本机文件时脚本会从锁文件列出的 PyPI 官方地址获取该 wheel。设置 `UV_OFFLINE=1` 后，脚本只读取显式指定的本机 wheel。

## 开发启动前的 Electron 检查

`npm --prefix desktop run dev` 会先核对 Electron 的平台入口、运行时版本和可执行文件。macOS 还会检查 Electron Framework。只想检查安装时，可在仓库根目录执行 `node desktop/scripts/check-electron.cjs`。检查通过退出码为 0，不会打开应用。

在 macOS arm64 上，用 Node 26.8.1 安装 Electron 35.7.5 时曾复现安装脚本返回成功，但缺少 `path.txt` 和 `Electron Framework` 的情况。如果启动提示缺失文件、版本不符或出现 dyld 错误，请按以下步骤恢复。

1. 切换到 Node 22，用 `node -v` 确认当前终端版本。
2. 在当前终端取消 `ELECTRON_SKIP_BINARY_DOWNLOAD`。如设置了 `ELECTRON_OVERRIDE_DIST_PATH`，请确认它指向完整的自定义运行时，或取消该变量以恢复默认安装。
3. 在仓库根目录运行 `npm --prefix desktop ci --ignore-scripts=false`，按锁文件重装桌面端依赖并允许执行安装脚本。准备好 `front/dist` 后再运行 `npm --prefix desktop run dev`。

仅跑单测的 CI 可以跳过 Electron 二进制下载，`npm --prefix desktop test` 不需要安装 Electron。此检查只在开发启动时运行，不会修改用户数据或已打包的桌面应用。

## 跨平台 CI 打包
GitHub Actions 工作流 [.github/workflows/desktop-build.yml](../.github/workflows/desktop-build.yml) 支持手动触发（`workflow_dispatch`）或推送 `v*.*.*` 标签自动构建 macOS (`arm64`) 与 Windows (`x64`) 安装包。
