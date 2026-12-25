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
# The two automatic readers accept clocks. Match an entire endpoint before
# looking for seconds, or "1分40秒" accidentally turns into a point at 40s.
_WIDTH = str.maketrans('０１２３４５６７８９：．－', '0123456789:.-')
_DIGITS = str.maketrans('零〇一二两三四五六七八九点', '001223456789.')
_DIGIT = r'[0-9零〇一二两三四五六七八九十百千]'
_NUM = _DIGIT + '+'
_VALUE = rf'{_NUM}(?:[.点]{_NUM})?'
_SEPARATOR = r'(?:到|至|~|～|-|–|—)'
_TIME = re.compile(
    rf'(?<!{_DIGIT})(?<!\.)(?:第\s*)?(?:'
    rf'(?P<clock>\d+(?::\d+){{1,3}}(?:\.\d+)?)'
    rf'|(?P<short>{_VALUE})(?=\s*{_SEPARATOR}\s*第?\s*{_VALUE}\s*秒)'
    rf'|(?P<units>(?:{_NUM}\s*小时\s*)?(?:{_NUM}\s*分(?:钟)?\s*)?{_VALUE}\s*秒(?:钟)?'
    rf'|(?:{_NUM}\s*小时\s*)?{_NUM}\s*分钟|{_NUM}\s*小时))')
_UNIT = re.compile(rf'({_VALUE})\s*(小时|分|秒)')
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
    r"""https?://[^\s，,；;。！？【】「」“”"'<>]+|(?a:\b(?:BV[\da-z]{10}|av\d+)\b)|"""
    r"""【[^】]*】(?:\s*[-–—]?\s*哔哩哔哩)?|“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`""", re.I)
_ARCHIVED_INPUT = re.compile(
    r'^(?:请|麻烦)?(?:帮我|帮忙|你)?(?:(?:直接|立即|现在|再)?(执行|调用|使用|运行|启动|打开|用)'
    r'(?:一下|一次|下)?(?:(?:(?:以下|下面|这条|这个)的?)?(?:旧|老)?(?:命令|指令|工具|技能))?[：:]?)?'
    r'([/／]?)(反诈识别|抄作业)(?:工具|命令|技能)?(.*)$')
# Only a second slash can introduce another command. Expression analysis runs locally.
_COMMAND_CHAIN = re.compile(
    r'^(?:[/／](?:' + '|'.join(map(re.escape, (*INSTRUCTIONS, '表情分析'))) + r')[：:]?)+(?=[/／])', re.I)


def archived_request(question: str, command: str | None = None) -> bool:
    """A quoted mention or ordinary question about a risk is still an ordinary question."""
    if isinstance(command, str) and command in ARCHIVED_COMMANDS:
        return True
    if not isinstance(question, str):
        return False
    text = re.sub(r'[^\S\r\n]', '', _ARCHIVED_CONTEXT.sub(' ', question)).strip()
    for part in re.split(r'[\r\n，,。；;！？!?]', text):
        match = _ARCHIVED_INPUT.match(_COMMAND_CHAIN.sub('', part))
        if match:
            verb, slash, _, tail = match.groups()
            if (slash or tail.startswith(('：', ':')) or (not tail and part == text.rstrip('。！!'))
                    or (verb and (not tail or tail.startswith(('处理', '分析', '检查', '核对', '看'))))):
                return True
    return False


def command_label(command) -> str:
    """Ignore unknown legacy metadata; new request keys are validated before reaching this point."""
    return command if isinstance(command, str) and (command in INSTRUCTIONS or command in ARCHIVED_COMMANDS) else ''


def _number(text: str) -> float:
    digits = text.translate(_DIGITS)
    if not re.search('[十百千]', digits):
        return float(digits)
    parts = re.fullmatch(r'(?:([1-9])千)?(?:([1-9])百)?0?(?:([1-9]?)十)?(\d)?(\.\d+)?', digits)
    if not parts:
        raise ValueError('invalid numeral')
    thousands, hundreds, tens, ones, fraction = parts.groups()
    return (int(thousands or 0) * 1000 + int(hundreds or 0) * 100
            + (10 if tens == '' else int(tens or 0) * 10) + int(ones or 0) + float(fraction or 0))


def _time_value(match: re.Match) -> float:
    if clock := match['clock']:
        if not re.fullmatch(r'\d+:[0-5]\d(?::[0-5]\d)?(?:\.\d+)?', clock):
            raise ValueError('invalid clock')
        value = 0.0
        for piece in clock.split(':'):
            value = value * 60 + float(piece)
    elif match['short']:  # Shared unit, e.g. 第50到第54秒.
        value = _number(match['short'])
    else:
        parts = {unit: _number(n) for n, unit in _UNIT.findall(match['units'])}
        h, m, s = (parts.get(unit, 0) for unit in ('小时', '分', '秒'))
        if ('小时' in parts and m >= 60) or (len(parts) > 1 and s >= 60):
            raise ValueError('invalid compound timestamp')
        value = h * 3600 + m * 60 + s
    # run.TIME accepts at most two digits in the hours field.
    if not math.isfinite(value) or round(value, 2) >= 100 * 3600:
        raise ValueError('timestamp out of range')
    return round(value, 2)


def _clock(seconds: float) -> str:
    hours, rest = divmod(seconds, 3600)
    minutes, second = divmod(rest, 60)
    tail = f'{int(minutes):02d}:' + f'{second:05.2f}'.rstrip('0').rstrip('.')
    return f'{int(hours)}:' + tail if hours else tail


def _timed_request(key: str, text: str) -> tuple[str, str]:
    # Only the effective model input is normalized. The saved draft remains verbatim.
    source = text.translate(_WIDTH)
    chunks = []
    previous, offset = None, 0
    for match in _TIME.finditer(source):
        before = source[offset:match.start()].strip()
        paired = previous is not None and re.fullmatch(_SEPARATOR, before)
        try:
            value = _time_value(match)
            if (paired and value <= previous) or (not paired and before.endswith(('-', '−', '负'))):
                raise ValueError('negative or reversed time')
        except ValueError:
            return '请先向用户确认有效的视频时间，结束时间要晚于开始时间。不要猜测或默认从片头取样。', ''
        chunks.append((source if paired else text)[offset:match.start()])
        chunks.append(_clock(value))
        previous, offset = value, match.end()
    if not chunks:
        return INSTRUCTIONS[key], text
    chunks.append(text[offset:])
    # Preserve native seconds ranges already understood verbatim by the replay reader.
    if key == '慢放' and re.fullmatch(rf'\d+(?:\.\d+)?\s*秒\s*{_SEPARATOR}\s*\d+(?:\.\d+)?\s*秒', text):
        return TIMED_INSTRUCTIONS[key], text
    return TIMED_INSTRUCTIONS[key], ''.join(chunks)


def compose_question(command: str | None, question: str, *, web=True, papers=True) -> str:
    """The effective model request; the persistent/user-visible message keeps `question` untouched."""
    key = command_label(command)
    if key not in INSTRUCTIONS:
        return question
    supplement = question.strip()
    instruction = INSTRUCTIONS[key]
    if key in TIMED_INSTRUCTIONS:
        instruction, supplement = _timed_request(key, supplement)
    if (key == "核实" and not (web or papers)) or (key == "科普核查" and not web) or (key == "论文" and not papers):
        instruction = "仅据已有素材核对用户关心的内容。说明本轮未获相应检索许可，不能外查或编造来源。"
    return instruction + ('\n\n用户补充：' + supplement if supplement else '')
