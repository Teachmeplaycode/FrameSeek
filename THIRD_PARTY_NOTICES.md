# 第三方代码与资源许可说明

本项目自行编写的代码和文档采用根目录 [MIT License](LICENSE)，已有单独许可或来源声明的内容除外。第三方代码、依赖、字体、模型权重、数据集、论文和示例媒体继续适用各自许可；根目录 LICENSE 不会改变它们的授权条件。

## 仓库内保留的第三方代码与许可

| 内容 | 来源与许可 | 本地说明 |
| --- | --- | --- |
| React Bits 组件及本地适配 | [React Bits](https://github.com/DavidHDev/react-bits)，本仓库保留版本标注为 MIT + Commons Clause License Condition v1.0 | [原许可](front/src/components/react-bits/LICENSE.md)、[上游版本与本地改动](front/src/components/react-bits/SOURCE.md) |
| Guten OCR 相关组件 | [Guten OCR](https://github.com/gutenye/ocr)，MIT | [许可原文](front/public/ocr/LICENSE-GutenOCR.txt) |
| ONNX Runtime | [ONNX Runtime](https://github.com/microsoft/onnxruntime)，MIT | [许可原文](front/public/ocr/LICENSE-ONNXRuntime.txt) |
| PaddleOCR 相关内容 | [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)，Apache-2.0 | [许可原文](front/public/ocr/LICENSE-PaddleOCR.txt) |
| OpenCV 相关内容 | [OpenCV](https://github.com/opencv/opencv)，本仓库随附 Apache-2.0 许可 | [许可原文](front/public/ocr/LICENSE-OpenCV.txt) |
| 随附的 KaTeX 数学渲染组件 | [KaTeX](https://github.com/KaTeX/KaTeX)，MIT | [许可原文](backend/modules/math_render/vendor/LICENSE) |
| FrameSeek Sans SC 标题字体 | [Noto Sans SC](https://github.com/notofonts/noto-cjk) Black，© 2014–2021 Adobe，SIL OFL-1.1 | 只含界面标题用字的重命名 WOFF2 子集，由 [脚本](front/scripts/subset-display-font.py) 生成。[许可原文](front/public/fonts/FrameSeek-Sans-SC-OFL.txt) |
| FrameSeek Pixel 像素字体 | 西文 [Departure Mono](https://departuremono.com)，© 2022–2024 Helena Zhang；中文 [Fusion Pixel 12px](https://github.com/TakWolf/fusion-pixel-font)，© 2022 TakWolf。均为 SIL OFL-1.1 | 重命名 WOFF2 子集，由 [脚本](front/scripts/pixel-fonts.py) 生成。[许可原文](front/public/fonts/FrameSeek-Pixel-OFL.txt) |
| 首页 GitHub 与 Bilibili 图标 | [Simple Icons 16.0.0](https://github.com/simple-icons/simple-icons/tree/28241d80f8422eaed317ef968ad1e40b6d0d9163)，CC0-1.0 | 原始 SVG 用于指向相应平台。品牌商标归各权利方所有。[本地图标与许可](front/src/assets/social) |
| VG-GUI-Bench 的动作解析、评分规则与提示词（改写） | [VG-GUI-TASKER](https://github.com/VG-GUI-TASKER/VG-GUI-TASKER)（Fan 等，ECCV 2026），仓库 README 声明 MIT，仓库内未附 LICENSE 文件 | [backend/scripts/evaluation/vg_gui_bench.py](backend/scripts/evaluation/vg_gui_bench.py) 文件头注明来源；未复制上游其余代码 |
| 贴吧/即梦/豆包/小黑盒解析、国内平台受限冷却与 HDR BT.709 色调映射（移植改写） | [shizhen（求原图）](https://github.com/hiyufan/shizhen)，MIT | [extra_parsers.py](backend/modules/video_source/extra_parsers.py)、[cooldown.py](backend/modules/video_source/cooldown.py)、[hdr.py](backend/modules/media/hdr.py) 文件头注明来源与许可 |

React Bits 的上述许可带有额外限制，不是标准 MIT；它允许按原条款用于应用、网站或产品，同时限制组件本身的销售、再许可或再分发。具体范围以保留的许可原文为准，不能把这些文件重新标记为本项目的 MIT 代码。

## 安装时取得或单独运行的依赖

- **pypinyin** 提供中文读音和词组数据，用于本地转写校正。该包按 MIT 许可分发，安装包保留上游版权声明和许可全文。[上游仓库](https://github.com/mozillazg/python-pinyin) · [许可原文](https://github.com/mozillazg/python-pinyin/blob/master/LICENSE.txt)。

- **alcedo**：可选媒体链接解析组件，安装脚本默认固定为 0.5.0，由 CLI 或 HTTP 接入。本项目编写适配层，不将上游解析器作为自有实现。程序包中的 MIT LICENSE 与上游版权声明继续有效，安装包分发时保留。[上游仓库](https://github.com/hiyufan/alcedo)，[安装脚本](scripts/install-alcedo.sh)，[适配层](backend/modules/video_source/alcedo.py)。
- **SheetJS CFB** 用于在浏览器中读取旧版 Word 的复合文档容器。依赖 cfb 1.2.2、adler-32 和 crc-32 均采用 Apache-2.0 许可。[上游仓库](https://github.com/SheetJS/js-cfb) · [随应用分发的许可原文](front/study/public/LICENSE-SheetJS-CFB.txt)。
- **GSAP**：按安装版本附带的 GSAP 许可使用，不能因本项目采用 MIT 而将其标为 MIT。[许可页面](https://gsap.com/standard-license/)。
- **Inter、JetBrains Mono、Unbounded 字体**：由对应 `@fontsource` 包提供，包内标注 OFL-1.1。分发字体时保留实际包内的许可与版权声明。
- **其他 Python、JavaScript 依赖及 ffmpeg**：适用各自安装版本或二进制构建的许可。项目依赖声明不替代依赖包中的 LICENSE、NOTICE 或版权声明。

## 模型、资料与媒体

识别模型权重、评测数据集、论文和视频图片等素材不因被本项目使用而获得新的 MIT 授权。

帧寻的表情分析随附 [OpenCV Zoo](https://github.com/opencv/opencv_zoo/tree/48b10fa505aeb51fbd127fc60a5c660040e823b7/models) 的两份原始权重。YuNet 人脸检测采用 [MIT](front/public/expression/LICENSE-YuNet.txt)。[Progressive Teacher 表情模型目录](https://github.com/opencv/opencv_zoo/tree/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/facial_expression_recognition) 的 README 声明该目录所有文件采用 Apache-2.0，目录内未另附 LICENSE，仓库根许可与随附的 [Apache-2.0 许可](front/public/ocr/LICENSE-OpenCV.txt) 一致。[浏览器适配代码](front/src/expression/zoo.js) 参考 OpenCV 的 YuNet 解码和 OpenCV Zoo 的五点对齐与分类预处理，按 Apache-2.0 保留来源和改动声明。

表情分析的浏览器测试片段节选自 [《Tears of Steel》](https://mango.blender.org/sharing/)，(CC) Blender Foundation | mango.blender.org，采用 [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)。两段视频经裁剪拼接、缩放、静音和转码。模型与视频的固定版本、来源、具体改动及校验值见[随附声明](front/public/expression/NOTICE.txt)。

Qwen3-ASR、本机时间戳对齐模型及以下 MLX 量化版本的模型卡标注 Apache-2.0。帧寻从用户准备的模型目录读取权重。 [Qwen3-ASR 0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B) · [Qwen3 ForcedAligner 0.6B](https://huggingface.co/Qwen/Qwen3-ForcedAligner-0.6B) · [MLX ASR](https://huggingface.co/mlx-community/Qwen3-ASR-0.6B-8bit) · [MLX ForcedAligner](https://huggingface.co/mlx-community/Qwen3-ForcedAligner-0.6B-8bit)

Silero VAD ONNX 模型（[snakers4/silero-vad](https://github.com/snakers4/silero-vad)，MIT License）由可选的语音前置切分模块（`backend/modules/transcript/vad.py`）经 ONNX Runtime 加载，不随仓库分发权重。

VG-GUI-Bench 数据（[Aoraku/VG-GUI-Bench](https://huggingface.co/datasets/Aoraku/VG-GUI-Bench)，数据卡标注 MIT）由评测脚本在运行时下载到本机缓存，不随仓库分发；它基于 [MONDAY](https://huggingface.co/datasets/runamu/MONDAY) 数据集与 YouTube 教程视频，MONDAY 数据卡未标注许可，视频版权归原作者。它们的使用与再分发范围应按来源说明及实际许可分别确认。演示媒体的来源与处理记录见 [媒体说明](docs/media/README.md)。

旧版首页动画取自埃德沃德·迈布里奇（Eadweard Muybridge）1878 年 6 月 19 日拍摄的《奔马》（The Horse in Motion），美国国会图书馆藏（[cph.3a45870](https://hdl.loc.gov/loc.pnp/cph.3a45870)），公有领域。使用的扫描件来自 [维基共享资源](https://commons.wikimedia.org/wiki/File:The_Horse_in_Motion_high_res.jpg)。制作动画时对扫描件做了裁切、对齐和浮雕处理。旧版取景框展示的是降噪、统一底色后的原照片。

当前首页的 [ASCII 背景组件](front/src/components/HomeBackdrop.jsx) 调用[场景绘制代码](front/src/lib/asciiField.js)，用 WebGL 2 实时生成字符图案。

本文件列出项目中已明确识别的第三方内容及许可入口，不是所有传递依赖的完整 SBOM。制作安装包或提交材料时，应随实际包含的第三方内容保留相应许可和声明。
