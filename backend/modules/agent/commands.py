"""Canonical composer tasks, separate from the user's own supplement and saved message text."""
from __future__ import annotations

import math
import re
from typing import Literal

CommandKey = Literal['总结', '时间线', '卡点', '科普核查', '核实', '论文', '细看', '慢放', 'GIF', '出题']

INSTRUCTIONS = {
    '总结': '总结这个视频的主要内容，分 3–5 点，每点注明时间点。',
    '时间线': '按时间顺序列出视频里的关键事件和画面变化，每条注明时间点。',
    '卡点': '结合我的问题和实际素材，按顺序拆解视频中的关键过程、前后衔接和容易卡住的地方，每项注明时间点。软件讲操作，课程讲推导，影视讲镜头与剪辑表达。',
    '科普核查': '用科普核查技能，逐条核查这个视频里的健康和科学说法。',
    '核实': '核实视频里的主要说法是否正确，请查资料并给出来源链接。',
    '论文': '找几篇和这个视频主题相关的学术论文，说明它们和视频内容的关系。',
    '细看': '仔细看 00:00 到 00:30 这段画面，描述具体发生了什么。',
    '慢放': '慢放复看 00:00 到 00:02，一帧一帧看清楚这段动作是怎么发生的。',
    'GIF': '我要这段的 GIF',
    '出题': '根据当前视频中的证据生成练习题。',
}
TIMED_INSTRUCTIONS = {
    '细看': '仔细看用户指定时间的画面，描述具体发生了什么。',
    '慢放': '慢放复看用户指定时间的画面，一帧一帧看清楚这段动作是怎么发生的。',
}
USER_TIME = re.compile(r'\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?|\d+(?:\.\d+)?\s*秒')
SECONDS_RANGE = re.compile(r'(\d+(?:\.\d+)?)\s*秒\s*(?:到|至|~|～|-|–|—)\s*(\d+(?:\.\d+)?)\s*秒')
SECONDS_POINT = re.compile(r'(?<![\d.])(\d+(?:\.\d+)?)\s*秒')
COMPOUND_TIME = re.compile(r'[零一二三四五六七八九十两\d.]\s*分')
FORCED_KINDS = {key: 'content' for key in INSTRUCTIONS}
FORCED_KINDS.update({'卡点': 'tutorial', '科普核查': 'science'})
RESEARCH_COMMANDS = {'核实', '论文'}
# Display-only. Retain historical labels without admitting them to the request schema.
ARCHIVED_COMMANDS = frozenset({'抄作业', '反诈识别'})
ARCHIVED_TOOLS = frozenset({'copy_result', 'check_fraud'})
ARCHIVED_HINT = '这条命令已下线。可以直接提问或选择其他任务。'
# Keep these rules in sync with lib/commands.js. Strip links *before* looking
# for a slash, so a command-like URL path is never treated as an instruction.
_ARCHIVED_CONTEXT = re.compile(
    r"""https?://[^\s，,；;。！？【】「」“”"'<>]+|\b(?:BV[\da-z]{10}|av\d+)\b|"""
    r"""【[^】]*】(?:\s*[-–—]?\s*哔哩哔哩)?|“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`""", re.I)
_ARCHIVED_INPUT = re.compile(
    r'^(?:请|麻烦)?(?:帮我|帮忙|你)?(?:(执行|调用|使用|运行|启动|打开|用)(?:一下|下)?[：:]?)?'
    r'([/／]?)(反诈识别|抄作业)(?:工具|命令|技能)?(.*)$')


def archived_request(question: str, command: str | None = None) -> bool:
    """A quoted mention or ordinary question about a risk is still an ordinary question."""
    if isinstance(command, str) and command in ARCHIVED_COMMANDS:
        return True
    if not isinstance(question, str):
        return False
    text = re.sub(r'[^\S\r\n]', '', _ARCHIVED_CONTEXT.sub(' ', question)).strip()
    for part in re.split(r'[\r\n，,。；;！？!?]', text):
        match = _ARCHIVED_INPUT.match(part)
        if match:
            verb, slash, _, tail = match.groups()
            if (slash or tail.startswith(('：', ':')) or (not tail and part == text.rstrip('。！!'))
                    or (verb and (not tail or tail.startswith(('处理', '分析', '检查', '核对', '看'))))):
                return True
    return False


def command_label(command) -> str:
    """Ignore unknown legacy metadata; new request keys are validated before reaching this point."""
    return command if isinstance(command, str) and (command in INSTRUCTIONS or command in ARCHIVED_COMMANDS) else ''


def _clock(value: str) -> str | None:
    seconds = round(float(value), 2)
    if not math.isfinite(seconds):
        return None
    hours, rest = divmod(seconds, 3600)
    minutes, second = divmod(rest, 60)
    tail = f'{int(minutes):02d}:' + f'{second:05.2f}'.rstrip('0').rstrip('.')
    return f'{int(hours)}:' + tail if hours else tail


def compose_question(command: str | None, question: str, *, web=True, papers=True) -> str:
    """The effective model request; the persistent/user-visible message keeps `question` untouched."""
    key = command_label(command)
    if key not in INSTRUCTIONS:
        return question
    instruction = (TIMED_INSTRUCTIONS[key] if key in TIMED_INSTRUCTIONS and USER_TIME.search(question)
                   else INSTRUCTIONS[key])
    if (key == "核实" and not (web or papers)) or (key == "科普核查" and not web) or (key == "论文" and not papers):
        instruction = "仅据已有素材核对用户关心的内容。说明本轮未获相应检索许可，不能外查或编造来源。"
    # view_frames' automatic reader accepts clock notation; replay already understands seconds.
    if key == '细看' and not re.search(r'\d+:\d{2}', question) and not COMPOUND_TIME.search(question):
        seconds = SECONDS_RANGE.search(question)
        if seconds:
            clocks = [_clock(seconds[1]), _clock(seconds[2])]
            if all(clocks):
                instruction += f'\n画面时间：{clocks[0]} 到 {clocks[1]}。'
        else:
            point = SECONDS_POINT.search(question)
            clock = _clock(point[1]) if point else None
            if clock:
                instruction += f'\n画面时间：{clock}。'
    supplement = question.strip()
    return instruction + ('\n\n用户补充：' + supplement if supplement else '')
