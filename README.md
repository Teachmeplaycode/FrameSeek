# 帧寻 FrameSeek · 视频教程理解助手

**跟着教程，卡住就截图。** 帧寻帮你找到可能漏掉的那几秒，把操作整理成图文步骤和笔记。学完一节课，还可以用视频或讲义出题，回到原文核对答案。

[在线体验](https://linyi.work/ZhenXun/) · [本机启动](#本机启动) · [人和 AI 怎样一起开发帧寻](docs/development/ai-collaboration.md)

在线版登录后可导入视频、提问。网页版「我的题库」如显示「同步新题库到账号」，就能在电脑导入、用手机登录同一站点和账号练习。[了解题库同步范围](docs/development/knowledge-workspace.md#网页题库跨设备同步)

## 实机演示 · 从 Blender 教程到三道练习题

**[观看 12 月新版演示（1 分 29 秒）](docs/media/frameseek-demo-2026-12.mp4)** · [下载 1080p MP4](https://github.com/Teachmeplaycode/ZhenXun-GongJing-Video-Tutorial-Helper/raw/refs/heads/main/docs/media/frameseek-demo-2026-12.mp4) · [分段目录与 10 月旧版](docs/media/README.md)

一段 25 分钟的青绿山水教程，只有背景音乐和画面字幕。跟到一半，节点树里多了两条连线，怎么找出漏掉的操作？

在时间轴上选中教程的 **09:14 和 10:17** 两帧，追问「这两帧之间新加了哪些节点？」演示中，帧寻列出两个 `Random Value` 节点，分别连到缩放和旋转。点时间标签回看原片，再输入 `/出题 3`，就能用这节课的画面练习。

| 00:09 · 主动补看，沿时间轴回看细节 | 00:35 · 从视频对话生成带图练习 |
| --- | --- |
| [![绿色边框标出补看的 Blender 教程画面](docs/media/gif/frameseek-look-dec.gif)](docs/media/frameseek-demo-2026-12.mp4) | [![输入出题命令，打开三道带截图的练习](docs/media/gif/frameseek-quiz-dec.gif)](docs/media/frameseek-demo-2026-12.mp4) |

演示从 00:46 开始展示讲义出题、AI 判题、背诵和题库导入。部分片段已加速，倍速见画面右上角。

## 从一张截图到一套练习

1. **卡住时发截图**　导入教程链接或本地视频，在提问框贴上自己的截图。上传完成后直接按 Enter，帧寻就会分析你做到哪一步、哪里不同、接下来怎么做。
2. **把步骤存进笔记**　打开步骤卡核对参数，选「导入笔记」编辑图文。可导出 Markdown、长图，或通过浏览器打印为 PDF。
3. **用刚学的内容出题**　在本机「学习练习」里选「从历史对话出题」，也可导入 PDF、Word 讲义或现成题库。对照来源核对答案，再用背诵和错题本复习。

## 帧寻怎样找画面，我们怎样验证

- **截图定位**　帧寻把关键帧、语音转写和可选的画面文字放在同一条时间轴上。收到截图后，先找相似片段，再按需放大局部或慢放。[截图定位](backend/modules/agent/locate.py) · [慢放取帧](backend/modules/frames/replay.py)
- **框选寻物**　电脑从时间轴打开，手机在「画面」里选一帧。贴着物品拖框，或点两个对角，向前、向后或在全片的采样帧中查找。点候选比较局部和前后画面，原片可用时直接跳回播放。相似画面需要人工核对，采样间隔内的短暂出现可能漏掉。[索引与隐私](deploy/huawei/README.md#框选寻物与索引复用)
- **和 AI 一起改代码**　同时发两张截图和一段慢放时，第二张图和说明曾被 16 帧画面隔开。AI 写了测试，复现并修复了问题。6 项测试全过后，我们在复审时发现，改一句提示词就可能让顺序再次出错。[第二次修复改了什么](docs/development/ai-collaboration.md#六项测试全过为什么还要改第二遍)
- **视频问答评测**　在同一批 600 道 MotionBench 选择题上，均匀采样 48 帧的正确率为 56.0%，16 帧加补看和慢放为 58.5%，再加校准后的运动测量为 62.5%。这组结果仅适用于该视频问答实验。[实验设计与结果](docs/experiments/2026-10-17-motionbench.md)

## 本机启动

准备 Python 3.12+、Node.js 20+（含 npm）、[uv](https://docs.astral.sh/uv/) 和 FFmpeg（含 ffprobe）。首次启动联网安装依赖，完成后自动打开浏览器。

| 系统 | 在仓库根目录启动 | 只检查环境和端口 |
| --- | --- | --- |
| Windows | 双击 `start.cmd` | `start.cmd --check` |
| macOS / Linux | `python3 start.py` | `python3 start.py --check` |

无需预填密钥即可打开首页。到「设置」选择云端服务或本机 Ollama。截图问答需要支持图片输入的模型，也可单独配置「独立视觉模型」。使用云端模型时，相关内容会发送给所选服务。按 Ctrl+C 停止。

[本机设置与常见问题](docs/WINDOWS_LOCAL.md) · [桌面端打包](desktop/README.md) · [开发与测试](docs/development/README.md) · [后端与模型](backend/README.md) · [华为云部署](deploy/huawei/README.md) · [容器部署](deploy/linyi/README.md)

## 许可

项目自编代码和文档采用 [MIT 许可](LICENSE)，单独声明的内容除外。第三方依赖、字体、模型、数据集与演示素材各有授权，详见[第三方许可说明](THIRD_PARTY_NOTICES.md)。
