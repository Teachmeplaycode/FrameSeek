# Windows 和本机浏览器版

保留网页服务部署方式，新增本机启动入口，默认仅监听 127.0.0.1

## 准备环境

- Python 3.12 或更高，Windows 安装时勾选 Add Python to PATH（后端虚拟环境固定使用 3.12）
- Node.js 20 或更高的 LTS 版（含 npm）
- uv：`pip install uv`
- ffmpeg / ffprobe：安装后将 bin 目录加入 PATH

Windows 双击仓库根目录的 `start.cmd`，首次安装依赖需要联网，完成后自动打开本机浏览器
macOS / Linux 使用 `python3 start.py`，均复用同一套首页和设置
如果 Windows 安全软件询问网络访问，只需要本机回环访问

## 设置模型和平台账号

点击左下角「设置」，按任务选择以下页面。

- **云端 API** 可选择模型预设，填写 API Key，分别测试文本和视觉连接。使用自定义服务时请填写 API 根地址和模型名。
- **本地 Ollama 与环境** 可检查本机运行环境、安装 Ollama 和下载模型。需要看图时，请选择支持图片输入的模型。
- **用途分配** 可分别指定问答、笔记、出题和判题使用云端还是本地模型。
- **平台账号** 可扫码登录，也可以管理已有的平台登录状态。
- **本地运行** 可调整推理方式、上下文长度和浏览器参数。

- 密钥不回传到页面，不放入 localStorage，关闭设置会丢弃未保存密钥/Cookie 并取消扫码
- 清除本地密钥只删除设置面板的覆盖项，环境变量或 .env 中的旧密钥仍可能生效

配置优先级为系统环境变量 > backend/.env.local > backend/.env.accounts > backend/.env
面板会说明来源及环境变量覆盖情况，公开演示站点不会暴露或允许改动服务器模型配置
`.env.local` 和 `.env.accounts` 只保存在本机后端目录，不要提交或分享这两个文件

Windows / Linux 安装包含 faster-whisper 和 RapidOCR，Mac 使用对应平台后端
首次语音转写可能下载 Whisper 权重，模型大小和内存取决于所选模型
也可在「设置 → 云端 API → 语音转写 (ASR)」中选择「千问 ASR（云端）」并填写按量 API Key。若要在本机运行 Qwen3-ASR，可用 `start.cmd --qwen-asr torch` 安装 CPU 依赖，再准备识别模型和 ForcedAligner。 [安装与模型下载](../backend/README.md#本机-qwen3-asr)
扫码需要 Playwright 浏览器组件，启动器会尝试安装，失败时可再次启动补装
未配置云端密钥时仍能进入首页设置，也可安装并选择本机 Ollama 模型进行问答。

## 启动和停止

```text
python start.py --check         只检查工具和端口
python start.py --no-browser    启动但不自动开浏览器
python start.py --skip-install  已安装依赖时跳过联网安装
```

Windows 同样可以在终端执行 `start.cmd --check`
正常停止使用启动窗口中的 Ctrl+C，启动器只停止自己创建的前后端进程
端口已被占用时会报错退出，不会关闭已有程序，可通过 API_PORT 和 WEB_PORT 环境变量换端口
运行数据默认在 backend/data，可用 GONGJING_DATA_DIR 指向独立目录

当前为源码一键启动版，需要预装上述工具，还不是内含 Python/Node 的免安装 exe

## 维护验收

CI 的 Windows job 使用带中文和空格的真实工作目录，检查 start.cmd、锁定依赖、ASR/OCR 导入、设置接口、本地启动、视频抽帧及退出清理
`scripts/local_launcher_smoke.py` 使用无音轨视频，验证默认关闭 OCR、上传、抽帧和退出，配置文件原值在 finally 中恢复
真实语音识别效果和各平台扫码需要独立业务验收
