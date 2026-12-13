# 帧寻实机演示

[项目首页](../../README.md) · [本机学习指南](../WINDOWS_LOCAL.md#用视频和讲义复习) · [本地分段播放页](index.html)

## 2026 年 12 月 · 从视频到练习

[![帧寻主动补看 Blender 教程中的几何节点，点击打开新版演示](frameseek-demo-2026-12.jpg)](frameseek-demo-2026-12.mp4)

**[新版完整演示](frameseek-demo-2026-12.mp4)** · 1 分 29 秒 · 1080p 60 fps · 45.1 MB · [直接下载](https://github.com/Teachmeplaycode/ZhenXun-GongJing-Video-Tutorial-Helper/raw/refs/heads/main/docs/media/frameseek-demo-2026-12.mp4)

录屏从网页版导入开始，后半段展示本机学习工作区。时间按成片取整。下载仓库后可打开本目录中的 `index.html`，点章节直接跳转。

| 演示时间 | 操作 |
| --- | --- |
| 00:00 | 粘贴 Blender 教程链接，询问山体的制作步骤 |
| 00:09 | [主动补看](gif/frameseek-look-dec.gif)，绿色边框标出新取回的画面 |
| 00:22 | 对比教程 09:14 与 10:17 的节点树，核对新增连线 |
| 00:29 | 查看步骤卡并编辑图文笔记 |
| 00:35 | [用视频出题](gif/frameseek-quiz-dec.gif)，查看三道题的原片截图 |
| 00:46 | 导入四级学习资料，提炼知识点并出题 |
| 00:53 | 请求提示，查看判题结果和解析 |
| 01:04 | 背诵后用填空检查记忆 |
| 01:16 | 导入含表格、代码和题图的现成题库 |
| 01:25 | 在知识图谱里查看掌握情况 |

成片于 2026 年 12 月 9 日导出。前半段使用 [《青绿山水全流程！几何节点+材质》](https://www.bilibili.com/video/BV1ct4y1b782/)。操作经过剪辑，右上角标明加速倍数。背景歌词曾干扰章节标题，个别引用缺少画面，部分步骤未能生成。片中保留了这些结果，关键操作请回到原片核对。

视频保留原始 H.264 画面与 AAC 音轨。封面取自 14.20 秒，首页两段 GIF 截自同一成片，详见[素材校验清单](manifest.json)。教程、题目与素材的权利归原作者，参见[第三方许可说明](../../THIRD_PARTY_NOTICES.md)。

## 2026 年 10 月 · 旧版功能演示

[旧版完整演示（2 分 57 秒）](zhenxun-demo.mp4) · [封面](zhenxun-demo-poster.jpg)

以下 14 段无声 GIF 来自 10 月 27 日的线上版本。操作按原速播放，等待时间已剪去。界面与入口以当前版本为准。

| 想看什么 | 打开单段录屏 |
| --- | --- |
| 导入与提问 | [导入链接](gif/01-import.gif) · [边看边问](gif/02-ask.gif) · [点时间回原片](gif/03-evidence.gif) |
| 回看操作细节 | [补看 Blender 按键顺序](gif/04-look-again.gif) · [拖选区间慢放](gif/10-replay.gif) |
| 跟做与笔记 | [生成步骤卡](gif/07-steps.gif) · [查看评论和弹幕卡点](gif/08-comments.gif) · [提问并导入笔记](gif/09-stuck-to-notes.gif) · [课堂图文笔记](gif/11-notes.gif) |
| 延伸阅读与创作 | [联网查证](gif/05-web-search.gif) · [截取 GIF](gif/06-gif.gif) · [分镜拆解](gif/12-storyboard.gif) · [图文帖](gif/13-post.gif) · [手机端](gif/14-phone.gif) |

### 旧版素材来源与处理

| 文件 | 来源 | 处理 |
| --- | --- | --- |
| `zhenxun-demo.mp4` | 项目作者剪辑的完整演示（2560×1440，120 fps，177 秒） | 压缩为 1080p、30 fps，保留完整时长与音轨 |
| `zhenxun-demo-poster.jpg` | 同上，第 9 秒 | 静帧 |
| `gif/01-…gif` – `gif/14-…gif` | 宣传片工程 `feat/promo-video` 的 `DemoClip01`–`DemoClip14` 合成（`out/demo3/clip-*.mp4`），每段一个功能 | 完整时长，560 px 宽、6 fps、96 色；不含音效 |

录屏于 2026-10-27 在线上站 linyi.work/ZhenXun 用 `record/record.mjs` 的 `sc-*` 场景录制，演示视频来自 `datas/yanshi.txt` 的案例；操作按原速播放，等待解析或生成的时间被剪去。

`manifest.json` 记录每个文件的来源路径与 SHA-256。处理命令：

```bash
# 完整演示
ffmpeg -i 完整了.mp4 -vf "fps=30,scale=1920:-2:flags=lanczos" -c:v libx264 -preset slow -crf 25 \
  -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart zhenxun-demo.mp4
# 每段 GIF
ffmpeg -i clip-NN.mp4 -an -vf "fps=6,scale=560:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" NN-name.gif
```
