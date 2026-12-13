# 帧寻实机演示

[项目首页](../../README.md) · [完整演示 MP4（2 分 57 秒）](zhenxun-demo.mp4) · [本地播放页](index.html)

以下 14 段无声 GIF 来自 2026 年 10 月的线上版本。视频中剪去了部分等待时间，界面和入口以当前版本为准。题库和错题本的操作见[本机学习指南](../WINDOWS_LOCAL.md#用视频和讲义复习)。

| 想看什么 | 打开单段录屏 |
| --- | --- |
| 导入与提问 | [导入链接](gif/01-import.gif) · [边看边问](gif/02-ask.gif) · [点时间回原片](gif/03-evidence.gif) |
| 回看操作细节 | [补看 Blender 按键顺序](gif/04-look-again.gif) · [拖选区间慢放](gif/10-replay.gif) |
| 跟做与笔记 | [生成步骤卡](gif/07-steps.gif) · [查看评论和弹幕卡点](gif/08-comments.gif) · [提问并导入笔记](gif/09-stuck-to-notes.gif) · [课堂图文笔记](gif/11-notes.gif) |
| 延伸阅读与创作 | [联网查证](gif/05-web-search.gif) · [截取 GIF](gif/06-gif.gif) · [分镜拆解](gif/12-storyboard.gif) · [图文帖](gif/13-post.gif) · [手机端](gif/14-phone.gif) |

## 素材来源与处理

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
