#!/usr/bin/env python3
"""Cut the display face down to the headings the interface sets in it.

Noto Sans SC Black (OFL-1.1) is used for fixed headings and the main action only, so a few hundred
characters are enough: every Chinese character in HEADINGS plus the basic Latin alphabet. Text that
comes from users or videos is set in the text font. A character that is missing here falls back to
the system's own sans.

    curl -LO https://cdn.jsdelivr.net/npm/@expo-google-fonts/noto-sans-sc/900Black/NotoSansSC_900Black.ttf
    uv run --with fonttools --with brotli scripts/subset-display-font.py NotoSansSC_900Black.ttf
"""
from __future__ import annotations

import sys
from pathlib import Path

from fontTools.subset import Options, Subsetter, load_font, save_font

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "src" / "assets" / "fonts" / "display" / "frameseek-sans-sc.woff2"
FAMILY = "FrameSeek Sans SC"

HEADINGS = (
    # the page itself
    "开始解析 解析链接 解析 个链接 读取图片 命中 切片 扫描 已确认 上传 解析设置 自动 蜂群 "
    "连接中断 等待重连 链接已确认 视频已确认 图片已确认 定位 证据 找到 继续 重试 停止 发送 "
    "帧寻 以帧寻真，万物皆可寻。 首页 对话 学习 搜索 文档 设置 历史 笔记 最近 "
    "开始新的视频分析 开始新会话 从哪里开始？ 想从哪里开始？ "
    "关于这段视频，你想知道什么？ 关于这组图片，你想知道什么？ 整理步骤 生成笔记 和别的教程对照 "
    "正在上传 正在上传视频 正在解析 正在解析链接 正在读取 解析完成 正在加载 你好 请稍候 等一下 "
    "操作步骤 时间轴 章节 字幕 工作台 原帧证据 没有找到 还没有内容 还没有会话 还没有笔记 出错了 "
    # settings and dialogs
    "模型 模型与接口 账号 平台账号 外观 存储 存储空间 数据与隐私 关于 通用 快捷键 使用统计 用量 动效 音效 声音 "
    "历史会话 我的 登录 注册 注册账号 欢迎回来 创建账号 使用与 API 文档 导出笔记 导出预览 笔记长图 "
    "笔记修订预览 笔记导出预览 推荐使用云端 API Key 快速开始 框选寻物 视频解析设置 权威题源池与 Anki 导入 "
    "使用指南 项目文档 快速开始 常见问题 工作原理 "
    "导入视频链接或本地文件，点击时间标签直跳原帧 注册正式账号，多设备隔离保存与云端备份 "
    "本地桌面端快速上手：去千问 AI 平台申请 API Key 在「设置 → 云端 API」填入密钥并测试连接 "
    # study
    "今天练什么？ 学习巩固 学习练习 学习工作台 出题 做题 知识库 个人知识库 我的题库 题库 错题本 复习 复盘 "
    "文档检查 导入资料出题 开始一轮练习 知识图谱 图文教程 背诵 记忆曲线 出题设置 编辑题库信息 删除题库 "
    "添加题目 出题题型 练习题型 选择题型 分 道题 "
    # generated blocks (docs/generative-ui.md)
    "步骤 参数 快捷键 节点 时间线 曲线 对照 配对 排序 找位置 填表 终端 文件 目录 写作 核查 结论 依据 "
    "一二三四五六七八九十 "
)
LATIN = "".join(chr(c) for c in range(0x20, 0x7F)) + "·—…→"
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
