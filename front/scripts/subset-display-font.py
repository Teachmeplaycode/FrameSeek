#!/usr/bin/env python3
"""Cut the display serif down to the headings the interface sets in it.

Noto Serif SC Black (OFL-1.1) is used for fixed headings only, 24px and larger, so a few hundred
characters are enough: every Chinese character in HEADINGS plus the basic Latin alphabet. Text that
comes from users or videos is set in the sans font. A character that is missing here falls back to
the system's Song typeface.

    curl -LO https://cdn.jsdelivr.net/npm/@expo-google-fonts/noto-serif-sc/900Black/NotoSerifSC_900Black.ttf
    uv run --with fonttools --with brotli scripts/subset-display-font.py NotoSerifSC_900Black.ttf
"""
from __future__ import annotations

import sys
from pathlib import Path

from fontTools.subset import Options, Subsetter, load_font, save_font

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "src" / "assets" / "fonts" / "display" / "frameseek-serif-sc.woff2"
FAMILY = "FrameSeek Serif SC"

HEADINGS = (
    "帧寻 以帧寻真，万物皆可寻。 "
    "首页 对话 学习 搜索 文档 设置 历史 历史会话 笔记 最近 "
    "开始新的视频分析 开始新会话 从哪里开始？ 想从哪里开始？ "
    "模型 模型与接口 账号 平台账号 外观 存储 存储空间 数据与隐私 关于 通用 快捷键 使用统计 用量 "
    "今天练什么？ 学习巩固 学习练习 学习工作台 出题 做题 知识库 个人知识库 题库 错题本 复习 "
    "使用指南 项目文档 快速开始 常见问题 工作原理 "
    "正在上传 正在解析 正在读取 解析完成 正在加载 你好 请稍候 等一下 "
    "操作步骤 时间轴 章节 字幕 工作台 原帧证据 "
    "没有找到 还没有内容 还没有会话 还没有笔记 出错了 "
    "登录 注册 欢迎回来 创建账号 "
    "一二三四五六七八九十 "
)
LATIN = "".join(chr(c) for c in range(0x20, 0x7F)) + "·—…"
PUNCTUATION = "，。、：；！？（）「」《》％"


def main() -> None:
    options = Options()
    options.flavor = "woff2"
    options.layout_features = ["kern", "liga", "palt", "halt", "chws"]
    options.hinting = False
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.notdef_outline = True
    font = load_font(sys.argv[1], options)
    characters = {c for c in HEADINGS + LATIN + PUNCTUATION if not c.isspace()} | {" "}
    subsetter = Subsetter(options)
    subsetter.populate(unicodes={ord(c) for c in characters})
    subsetter.subset(font)
    names = {1: FAMILY, 3: FAMILY, 4: FAMILY, 6: FAMILY.replace(" ", "")}
    for record in font["name"].names:
        if record.nameID in names:
            record.string = names[record.nameID]
    TARGET.parent.mkdir(parents=True, exist_ok=True)
    save_font(font, str(TARGET), options)
    print(f"{TARGET.relative_to(ROOT)}  {len(characters)} characters  {TARGET.stat().st_size} bytes")


if __name__ == "__main__":
    main()
