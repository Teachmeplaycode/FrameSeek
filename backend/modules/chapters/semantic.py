"""Semantic index inside the parent chapters: sub-segments and title/quote alignment (#316).

The parent chapters of split.py stay the navigation. This module only adds to them:

* sub-segments, cut where the topic or the people change, speech pauses or the picture changes;
* one representative quote per chapter and sub-segment, taken from that span only;
* an explicit status when nothing in the span supports the title.

Everything here is pure, deterministic and offline. A vector service may be passed in as
`similarity(text, candidates) -> scores`; without it, or once it fails, the lexical rules decide.

Finding the quote's words in the transcript does not show that the quote is about the title, so
alignment compares who and what the title names instead of counting shared characters:
「荆轲刺秦王」 shares 刺秦 with 「高渐离刺秦」 but is about somebody else.
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections import Counter
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, replace

from modules.runtime import log

from . import split

SCHEMA = "semantic-1"         # bump when the rules change, so cached chapters are indexed again
VERIFIED = "verified"         # the quote is about what the title names
PENDING = "pending_evidence"  # 待补证据: the span has no usable text
CONSERVATIVE = "conservative"  # there is text, but not for this title; use conservative_title

MIN_SUBSEGMENT = 20.0   # seconds
LONG_SUBSEGMENT = 300.0  # a longer stretch is cut at its best gap even without a strong signal
MAX_SUBSEGMENTS = 12    # text sub-segments per chapter
LONG_SILENCE = 60.0     # no text for this long becomes its own sub-segment
VISUAL_STEP = 120.0     # spacing of sub-segments that only have shot changes to go by
BOUNDARY_SCORE = 1.0
RECAP_SPAN = 60.0       # a recap without a closing phrase ends after this long
MIN_COVERAGE = 0.5      # share of the title's terms the quote must contain
VECTOR_MATCH = 0.75
VECTOR_CANDIDATES = 40
MAX_TITLE = 20

Similarity = Callable[[str, Sequence[str]], Sequence[float]]

# --- vocabulary ----------------------------------------------------------------------------
# Words that say what kind of passage this is, not what it is about.
GENERIC = ("故事", "介绍", "讲解", "解说", "详解", "简介", "概述", "概览", "内容", "部分", "章节", "片段", "主题",
           "开场", "开头", "开篇", "片头", "片尾", "结尾", "结束", "总结", "回顾", "预告", "背景", "过程", "经过",
           "始末", "传奇", "传说", "分析", "说明", "演示", "教程", "步骤", "方法", "技巧", "基础", "入门", "使用",
           "设置", "操作", "流程", "关于", "如何", "怎么", "怎样", "什么是", "开始", "正片", "正文", "引言", "补充", "标题")
# (words that name the event in a title, other wordings that show the same event in speech)
EVENTS = (
    (("刺杀", "行刺", "暗杀", "刺"), ("击杀", "砸向", "扑向", "匕首")),
    (("变法", "改革", "新政"), ("新法", "变革", "法令")),
    (("之战", "大战", "战役", "会战", "决战", "伏击"), ("交战", "大败", "战败", "埋伏", "打败")),
    (("起义", "造反"), ("反叛", "起兵")),
    (("统一",), ("一统", "吞并")),
    (("合纵",), ("联合",)),
    (("连横",), ()),
    (("登基", "即位", "称帝", "继位"), ("当上皇帝", "当上国君")),
    (("迁都", "定都"), ("都城",)),
    (("会盟", "结盟"), ("盟约",)),
    (("灭",), ("灭掉", "吞并", "亡国", "灭亡")),
    (("伐", "攻"), ("攻打", "讨伐", "进攻", "出兵")),
    (("救",), ("救援", "解围")),
    (("围",), ("包围", "围困")),
    (("败",), ("击败", "打败")),
    (("杀",), ("处死", "斩", "赐死")),
)
EVENT_WORDS = sorted({w for names, _ in EVENTS for w in names if len(w) > 1}, key=len, reverse=True)
EVENT_VERBS = {w for names, _ in EVENTS for w in names if len(w) == 1}
EVIDENCE = {w: tuple(dict.fromkeys(names + more)) for names, more in EVENTS for w in names}
# Software actions separate the nouns of a tutorial title and are terms of their own.
ACTIONS = ("导入", "导出", "安装", "卸载", "配置", "建模", "渲染", "剪辑", "调色", "修复", "调试", "部署", "创建", "新建",
           "添加", "删除", "合并", "拆分", "绑定", "布线", "展开", "烘焙", "雕刻", "抠图", "录制", "下载", "上传", "启用",
           "保存", "优化", "测试", "训练", "编译", "登录", "注册")
SPLITTER = re.compile("|".join([*EVENT_WORDS, *ACTIONS]))

SURNAMES = set("赵钱孙李周吴郑王冯陈蒋沈韩杨朱秦许何吕张孔曹严魏姜谢苏潘范彭鲁马袁柳史唐薛廉费滕罗毕郝安常傅齐康"
               "伍顾孟黄穆萧尹姚邵汪毛戴宋庞熊纪屈项祝董梁杜阮贾郭梅林钟徐邱骆高夏蔡田樊胡霍卢丁邓洪崔龚程裴陆荀"
               "惠荆白蒲乔鲍蒙墨商嬴芈聂豫郦韦刘蔺")
COMPOUND = ("公孙", "司马", "诸葛", "欧阳", "上官", "夏侯", "令狐", "慕容", "尉迟", "淳于", "东方", "西门", "百里", "端木")
STATES = "秦齐楚燕韩赵魏宋鲁周郑吴越晋卫汉唐"
RULER = re.compile(f"[{STATES}][^国军朝人]{{1,2}}[王公侯君帝皇后]")  # 秦孝公
NOT_NAMES = {a + b for a in STATES for b in "国军王朝人地都兵"} | set(
    "高级 高效 高清 高光 高度 高速 高中 高低 高频 高考 高台 高兴 高手 马上 马赛 马车 马路 王宫 王国 王朝 王位 白色 白平 "
    "白模 白天 黄金 黄色 安装 安全 安卓 安排 常用 常见 常规 常常 项目 程序 程度 蒙版 蒙皮 商业 商品 商城 商家 商店 商标 "
    "周期 周围 周末 何时 许多 严重 严格 毕业 毛发 毛刺 毛病 顾客 纪录 纪念 墨水 林地 田地 钟表 孔洞 罗列 史书 史记 梅花 "
    "张开 唐诗 宋词 康复 齐全 费用 费时 洪水 胡子 夏天 熊猫".split())
TITLES_OF_RULERS = "王公侯君帝皇后"
PLACE_SUFFIX = "道城国山河关坡镇县州郡岭"
# The same person under another name; a similar-looking name never counts.
ALIASES = {"商鞅": ("卫鞅", "公孙鞅", "商君"), "秦始皇": ("嬴政", "始皇"), "秦王": ("嬴政", "始皇"),
           "秦": ("嬴政", "始皇")}

RECAP_OPEN = re.compile(r"[上下]一?[集期回]|上节课|前情|往期|(?:先|来|片头|精彩|内容)回顾|回顾一下|预告")
RECAP_LINE = re.compile(r"(?:前面|之前|刚才|前边|此前)(?:我们|已经|也|就|曾)*(?:讲|说|提|聊|介绍)(?:过|到|了)")
RECAP_CLOSE = re.compile(r"今天|本[集期]|这一?[集期]|言归正传|回到正题|正片|接下来|现在")
FLASHBACK = re.compile(r"当年|早年|回想|追溯|年前|当初|插叙|倒叙")
TOPIC_MARK = re.compile(r"^(?:接下来|下面|另外|再说|再来|话说|与此同时|下一个|第[一二三四五六七八九十\d]+|最后|首先|言归正传|回到)")
LEAD_IN = re.compile(r"^(?:[当而]年?|当初|早年|后来|于是|听说|话说|接着|然后|这时|此时|最后|公元前?\d*年|[\d]+年)+")
FILLER = re.compile(r"^(?:那么|然后|所以|就是|其实|嗯+|啊+|呃+|好的?|这个)+")
CLAUSE = re.compile(r"[\s，。！？；：、,.!?;:…—「」『』“”\"'（）()《》]+")
CJK = re.compile(r"[\u4e00-\u9fff]+")
LATIN = re.compile(r"[a-z][a-z0-9+#]*")


# --- title vs. quote -----------------------------------------------------------------------
@dataclass(frozen=True)
class Terms:
    people: tuple[str, ...] = ()   # names; the quote must contain one of them, written the same way
    topics: tuple[str, ...] = ()   # places, things, software actions
    events: tuple[str, ...] = ()
    objects: tuple[str, ...] = ()  # what a one-character verb acts on: 刺[秦]

    def __bool__(self):
        return bool(self.people or self.topics or self.events)


@dataclass(frozen=True)
class Alignment:
    level: str           # aligned · partial · none · unknown (the title names nothing to check)
    score: float = 0.0   # share of the title's terms found in the quote

    @property
    def ok(self) -> bool:
        return self.level == "aligned"


def _norm(text: str) -> str:
    return unicodedata.normalize("NFKC", str(text or "")).lower()


def _solid(text: str) -> str:
    return re.sub(r"[\W_]+", "", _norm(text))


def _person(text: str) -> bool:
    if text[:2] in COMPOUND:
        return 3 <= len(text) <= 4
    return 2 <= len(text) <= 3 and text[0] in SURNAMES and text[:2] not in NOT_NAMES


def _strip_generic(text: str) -> str:
    changed = True
    while changed and text:
        changed = False
        for word in GENERIC:
            if text.startswith(word):
                text, changed = text[len(word):], True
            elif text.endswith(word):
                text, changed = text[:-len(word)], True
    return text


def title_terms(title: str) -> Terms:
    """Who, what and which event a title names, without a tokenizer or a model."""
    people, topics, events, objects = [], [], [], []
    text = re.sub(r"第\s*[\d一二三四五六七八九十百]+\s*[章节集部回期]", " ", _norm(title))

    def noun(piece):
        piece = _strip_generic(piece)
        if len(piece) < 2:
            return
        if _person(piece) or (len(piece) in (3, 4) and piece[-1] in TITLES_OF_RULERS):
            people.append(piece)
            return
        for i in (2, 3, 4):  # 「高渐离刺秦」: a one-character verb right after a name
            if piece[i:i + 1] in EVENT_VERBS and len(piece) > i + 1 and _person(piece[:i]):
                people.append(piece[:i])
                events.append(piece[i])
                objects.append(piece[i + 1:])
                return
        ruler = RULER.match(piece)
        head = ruler.end() if ruler else 3 if piece[:2] in COMPOUND else 2
        if ruler or _person(piece[:head]):  # an event outside the vocabulary: 「孙膑减灶」
            people.append(piece[:head])
            if len(piece) >= head + 2:
                topics.append(piece[head:])
            return
        topics.append(piece)

    topics += [w for w in LATIN.findall(text) if len(w) > 1]
    for run in CJK.findall(re.sub(r"的|(?<=[\u4e00-\u9fff]{2})[和与及并](?=[\u4e00-\u9fff]{2})", " ", text)):
        cursor = 0
        for match in SPLITTER.finditer(run):
            noun(run[cursor:match.start()])
            (events if match.group() in EVIDENCE else topics).append(match.group())
            cursor = match.end()
        noun(run[cursor:])
    return Terms(*(tuple(dict.fromkeys(items)) for items in (people, topics, events, objects)))


def _grams(text: str) -> set[str]:
    return {text[i:i + 2] for i in range(len(text) - 1)}


def _has_name(name: str, text: str) -> bool:
    if any(word in text for word in (name, *ALIASES.get(name, ()))):
        return True
    if len(name) >= 3 and name[-1] in PLACE_SUFFIX:  # 马陵道 / 马陵
        return name[:-1] in text
    if len(name) >= 3 and name[0] in STATES and name[-1] in TITLES_OF_RULERS:  # 孝公, but not 晋孝公
        return re.search(f"(?<![{STATES}]){re.escape(name[1:])}", text) is not None
    return False


def _has_topic(topic: str, text: str) -> bool:
    if _has_name(topic, text):
        return True
    if len(topic) in (3, 4) and not topic.isascii() and topic[:2] in text:  # 蒙版动画 / 蒙版
        return True
    if len(topic) >= 4 and not topic.isascii():
        grams = _grams(topic)
        return len(grams & _grams(text)) >= len(grams) / 2
    return False


def _other_actor(clause: str, at: int, people: Sequence[str]) -> bool:
    """Whether the event at `at` is done by somebody the title does not name (荆轲 in 荆轲刺秦王)."""
    lead = LEAD_IN.match(clause)
    first = lead.end() if lead else 0
    rival = -1
    for begin, size in ((at - 4, 4), (at - 3, 3), (at - 2, 2), (first, 3), (first, 2)):
        if begin < 0 or begin + size > at or clause[begin - 1:begin] in tuple("那这一几每"):
            continue
        name = clause[begin:begin + size]
        if _person(name) and not any(name[:2] in p or p in name for p in people):
            rival = max(rival, begin)
    return rival >= 0 and max(clause.rfind(p, 0, at) for p in people) < rival


def _own_clauses(text: str, terms: Terms) -> list[str]:
    """Clauses that may show the title's event: those where somebody else does it are dropped."""
    clauses = [c for c in CLAUSE.split(text) if c]
    if not terms.people:
        return clauses
    names = [n for p in terms.people for n in (p, *ALIASES.get(p, ()))]
    words = [w for event in terms.events for w in EVIDENCE[event]]
    return [c for c in clauses if not any(_other_actor(c, c.find(w), names) for w in words if w in c)]


def align(title: str, text: str) -> Alignment:
    """Whether `text` is about the people, things and event that `title` names."""
    return _align(title_terms(title), _solid(title), text)


def _align(terms: Terms, solid_title: str, text: str) -> Alignment:
    if not terms:
        return Alignment("unknown")
    text = _norm(text)
    if len(solid_title) >= 3 and solid_title in _solid(text):
        return Alignment("aligned", 1.0)
    people = [p for p in terms.people if _has_name(p, text)]
    topics = [t for t in terms.topics if _has_topic(t, text)]
    own = _own_clauses(text, terms) if terms.events else []
    events = [e for e in terms.events if any(w in clause for w in EVIDENCE[e] for clause in own)]
    objects = [o for o in terms.objects if any(_has_topic(o, clause) for clause in own)]
    total = len(terms.people) + len(terms.topics) + len(terms.events) + len(terms.objects)
    score = round((len(people) + len(topics) + len(events) + len(objects)) / total, 3)
    # An event word alone (之战, 刺) fits many stories: whatever the title names must be there too.
    # And when the title explicitly names an event (商鞅变法, 高渐离刺秦), matching only the person
    # in a different event (商鞅被车裂, 高渐离击筑) must not verify the quote.
    named = people if terms.people else topics if terms.topics else events
    events_ok = (not terms.events) or bool(events)
    if named and events_ok and score >= MIN_COVERAGE:
        return Alignment("aligned", score)
    return Alignment("partial" if named else "none", score)


# --- choosing a quote within one span ------------------------------------------------------
@dataclass(frozen=True)
class Excerpt:
    start: float
    end: float
    text: str
    kind: str = "原声"
    merged: bool = False


@dataclass(frozen=True)
class Selection:
    excerpt: Excerpt | None
    status: str
    alignment: Alignment
    conservative_title: str = ""


class _Vector:
    """The optional similarity service: one failure switches it off for the rest of the build."""

    def __init__(self, call: Similarity | None):
        self.call, self.state = call, "off" if call is None else "used"

    def __call__(self, text: str, candidates: Sequence[str]) -> list[float] | None:
        if self.state != "used" or not candidates:
            return None
        try:
            scores = [float(s) for s in self.call(text, candidates)]
            if len(scores) != len(candidates):
                raise ValueError("similarity returned a different number of scores")
            return scores
        except Exception as exc:  # noqa: BLE001 — an optional service must never block the index
            log.error("chapters.semantic_vector", exc)
            self.state = "degraded"
            return None


def recap_mask(rows: Sequence[Excerpt]) -> list[bool]:
    """Rows that retell another episode or an earlier part; they do not show what this span covers."""
    mask, opened, previous_end = [], None, 0.0
    for row in rows:
        if opened is not None and (RECAP_CLOSE.search(row.text) or row.start - opened >= RECAP_SPAN
                                   or row.start - previous_end >= split.SILENCE_GAP):
            opened = None
        if RECAP_OPEN.search(row.text):
            opened = row.start
        mask.append(opened is not None or RECAP_LINE.search(row.text) is not None)
        previous_end = max(previous_end, row.end)
    return mask


def _extend(rows: Sequence[Excerpt], at: int, mask: Sequence[bool]) -> Excerpt:
    """Join the short neighbours ASR split off one sentence; never across a pause or a recap edge."""
    best = rows[at]
    if best.kind != "原声":
        return best

    def joins(left, right):
        return (rows[left].kind == rows[right].kind and mask[left] == mask[right]
                and rows[right].start - rows[left].end <= 1)

    first = last = at
    if first and joins(first - 1, first) and len(rows[first - 1].text) + len(best.text) < 75:
        first -= 1
    while last + 1 < len(rows) and last - first < 3 and joins(last, last + 1):
        if sum(len(r.text) for r in rows[first:last + 2]) > 80:
            break
        last += 1
    return replace(best, start=rows[first].start, end=rows[last].end,
                   text=" ".join(r.text for r in rows[first:last + 1]),
                   merged=first != last)


def headline(text: str) -> str:
    """A title made of the span's own words: its most telling clause, shortened."""
    clauses = [FILLER.sub("", c) for c in CLAUSE.split(str(text or "")) if c]

    def telling(clause):
        named = any(_person(clause[i:i + 2]) for i in range(len(clause) - 1)) or SPLITTER.search(clause)
        return bool(named), min(len(clause), MAX_TITLE)

    best = max(clauses, key=telling, default="")
    return best[:MAX_TITLE] + ("…" if len(best) > MAX_TITLE else "")


def select_quote(title: str, rows: Sequence[Excerpt], hint: str = "",
                 similarity: Similarity | None = None) -> Selection:
    """The best quote for `title` among `rows`, which must be the rows of one span only.

    When no row is about the title the result says so and returns what the span does talk about,
    so a caller can label it instead of presenting it as support for the title.
    """
    vector = similarity if isinstance(similarity, _Vector) else _Vector(similarity)
    terms, solid = title_terms(title), _solid(title)
    rows = [r for r in rows if _solid(r.text)]
    if not rows:
        return Selection(None, PENDING, Alignment("none" if terms else "unknown"))
    mask = recap_mask(rows)
    retells = re.search(r"回顾|前情|预告", title or "") is not None
    usable = [i for i, recap in enumerate(mask) if retells or not recap]
    recap_only = not usable
    usable = usable or list(range(len(rows)))
    context = _grams(_norm(hint))

    if terms and not recap_only:
        needles = _grams(solid) | {alias for p in terms.people for alias in ALIASES.get(p, ())}
        found = []
        for i in usable:
            lowered = _norm(rows[i].text)
            if any(n in lowered for n in needles):
                excerpt = _extend(rows, i, mask)
                own, whole = _align(terms, solid, lowered), _align(terms, solid, excerpt.text)
                if whole.ok:
                    found.append(((own.ok, not FLASHBACK.search(excerpt.text), whole.score, own.score,
                                   len(_grams(lowered) & context), min(50, len(lowered)), -i), excerpt, whole))
        if found:
            _, excerpt, alignment = max(found, key=lambda item: item[0])
            return Selection(excerpt, VERIFIED, alignment)
        # Vectors may recognise a paraphrase, but "similar" cannot replace a person the title names.
        if not terms.people:
            step = max(1, -(-len(usable) // VECTOR_CANDIDATES))
            sample = usable[::step]
            scores = vector(title, [rows[i].text for i in sample])
            if scores and max(scores) >= VECTOR_MATCH:
                best = scores.index(max(scores))
                return Selection(_extend(rows, sample[best], mask), VERIFIED, Alignment("aligned", round(scores[best], 3)))

    common = Counter(gram for i in usable for gram in _grams(_solid(rows[i].text)[:50]))
    typical = max(usable, key=lambda i: (sum(common[g] - 1 for g in _grams(_solid(rows[i].text)[:50])),
                                         min(50, len(rows[i].text)), -i))
    excerpt = _extend(rows, typical, mask)
    own_title = headline(excerpt.text)
    return Selection(excerpt, CONSERVATIVE if own_title else PENDING, _align(terms, solid, excerpt.text), own_title)


# --- sub-segments --------------------------------------------------------------------------
def _hash(*parts) -> str:
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()[:10]


def _people_in(text: str) -> set[str]:
    return {text[i:i + 2] for i in range(len(text) - 1) if text[i] in SURNAMES and text[i:i + 2] not in NOT_NAMES}


def _near(times: Sequence[float], target: float, window: float) -> bool:
    return any(abs(t - target) <= window for t in times)


def _gap_scores(rows: Sequence[Excerpt], cuts: Sequence[float], vector: _Vector) -> list[float]:
    """How strongly the talk changes before each row (index 0 is unused)."""
    norms = [_norm(r.text) for r in rows]
    grams = [_grams(_solid(n)) for n in norms]
    seen = Counter(name for n in norms for name in _people_in(n))
    people = [Counter({name for name in _people_in(n) if seen[name] > 1}) for n in norms]
    scores, reach = [0.0], 0.0
    for i in range(1, len(rows)):
        left, right = range(max(0, i - 4), i), range(i, min(len(rows), i + 4))
        a, b = set().union(*(grams[j] for j in left)), set().union(*(grams[j] for j in right))
        shift = 1 - len(a & b) / max(1, min(len(a), len(b)))
        who_a, who_b = sum((people[j] for j in left), Counter()), sum((people[j] for j in right), Counter())
        change = (1 - (who_a & who_b).total() / min(who_a.total(), who_b.total())) if who_a and who_b else 0
        reach = max(reach, rows[i - 1].end)
        pause = rows[i].start - reach
        score = .5 * shift + .8 * change
        score += .7 if pause >= split.SILENCE_GAP else .3 if pause >= 1.5 else 0
        score += .3 if _near(cuts, rows[i].start, 2) else 0
        score += .4 if TOPIC_MARK.match(norms[i]) else 0
        scores.append(score)
    # Only ask about the strongest undecided gaps, which bounds the number of vector calls.
    undecided = sorted((i for i in range(1, len(rows)) if .6 <= scores[i] < BOUNDARY_SCORE),
                       key=lambda i: (-scores[i], i))[:2 * MAX_SUBSEGMENTS]
    for i in undecided:
        near = vector(" ".join(norms[max(0, i - 4):i]), [" ".join(norms[i:i + 4])])
        scores[i] += .5 * (1 - near[0]) if near else 0
    return scores


def _visual_spans(start: float, end: float, cuts: Sequence[float]) -> list[tuple[float, float]]:
    """Cut a stretch without text at shot changes, about every two minutes."""
    count = min(MAX_SUBSEGMENTS, max(1, round((end - start) / VISUAL_STEP)))
    step, bounds = (end - start) / count, [start]
    for i in range(1, count):
        target = start + i * step
        nearest = min(cuts, key=lambda c: abs(c - target), default=None)
        if nearest is not None and abs(nearest - target) <= step / 3 and nearest - bounds[-1] >= MIN_SUBSEGMENT:
            bounds.append(nearest)
    return list(zip(bounds, [*bounds[1:], end]))


def subsegment_spans(start: float, end: float, rows: Sequence[Excerpt], cuts: Sequence[float] = (),
                     similarity: Similarity | None = None) -> list[tuple[float, float]]:
    """Cover [start, end] with sub-segments; `rows` are the rows that start inside it, in order."""
    vector = similarity if isinstance(similarity, _Vector) else _Vector(similarity)
    cuts = sorted(c for c in cuts if start < c < end)
    if not rows:
        return _visual_spans(start, end, cuts)
    # Long silences first: whatever is said around them, nothing is said there.
    blocks, spans = [], []
    opened, cursor, first = start, start, 0  # where the current block of text starts, ends, and its first row
    for i, row in enumerate(rows):
        if row.start - cursor >= LONG_SILENCE:
            if i > first:
                blocks.append((opened, cursor, first, i))
            spans += _visual_spans(cursor, row.start, cuts)
            opened, first = row.start, i
        cursor = max(cursor, min(max(row.end, row.start + 1), end))
    tail = end - cursor >= LONG_SILENCE
    blocks.append((opened, cursor if tail else end, first, len(rows)))
    if tail:
        spans += _visual_spans(cursor, end, cuts)

    scores = _gap_scores(rows, cuts, vector)
    edges = {edge for block in blocks for edge in block[:2]}
    inner: set[float] = set()
    room = MAX_SUBSEGMENTS - len(blocks)
    for a, b, lo, hi in blocks:
        def fits(i):
            return all(abs(rows[i].start - t) >= MIN_SUBSEGMENT for t in edges | inner)

        strong = sorted((i for i in range(lo + 1, hi) if scores[i] >= BOUNDARY_SCORE), key=lambda i: (-scores[i], i))
        for i in strong:
            if room > 0 and fits(i):
                inner.add(rows[i].start)
                room -= 1
        while room > 0:
            marks = sorted({a, b} | {t for t in inner if a < t < b})
            x, y = max(zip(marks, marks[1:]), key=lambda span: span[1] - span[0])
            options = [i for i in range(lo + 1, hi) if x < rows[i].start < y and fits(i)]
            if y - x <= LONG_SUBSEGMENT or not options:
                break
            middle = [i for i in options if abs(rows[i].start - (x + y) / 2) <= (y - x) / 4] or options
            inner.add(rows[max(middle, key=lambda i: (scores[i], -i))].start)
            room -= 1
        marks = sorted({a, b} | {t for t in inner if a < t < b})
        spans += list(zip(marks, marks[1:]))
    return sorted(spans)


def _overlap(a: tuple[float, float], b: tuple[float, float]) -> float:
    shared = min(a[1], b[1]) - max(a[0], b[0])
    return shared / (max(a[1], b[1]) - min(a[0], b[0])) if shared > 0 else 0.0


def _stable_ids(spans: Sequence[tuple[float, float]], old: Sequence[tuple[tuple[float, float], str]],
                prefix: str, scope: str) -> list[str]:
    """Keep the id of a span that is still mostly the same; otherwise derive one from its start."""
    ids: list[str | None] = [None] * len(spans)
    used: set[str] = set()
    pairs = sorted(((_overlap(span, before), -i, name) for i, span in enumerate(spans) for before, name in old),
                   reverse=True)
    for score, negative, name in pairs:
        if score >= .5 and ids[-negative] is None and name not in used:
            ids[-negative] = name
            used.add(name)
    for i, (start, _) in enumerate(spans):
        salt = 0
        while ids[i] is None:
            name = f"{prefix}-{_hash(scope, round(start * 1000), salt)}"
            if name not in used:
                ids[i] = name
                used.add(name)
            salt += 1
    return ids


def _quote_fields(selection: Selection) -> dict:
    quote = selection.excerpt
    return {"quote": quote.text if quote else None, "quote_start": quote.start if quote else None,
            "quote_end": quote.end if quote else None, "quote_kind": quote.kind if quote else None,
            "evidence_status": selection.status}


# --- the index stored with chapters.json ---------------------------------------------------
def timed_rows(transcript: Iterable | None, screen: Iterable | None = ()) -> list[Excerpt]:
    rows = [Excerpt(round(a, 2), round(max(a, b), 2), " ".join(text.split()), kind)
            for source, kind in ((transcript, "原声"), (screen, "画面文字"))
            for a, b, text in split._rows(source) if text.strip()]
    return sorted(rows, key=lambda r: (r.start, r.end))


def index_chapters(chapters: Sequence[dict], transcript: Iterable | None, screen: Iterable | None = (),
                   cuts: Iterable | None = (), *, previous: Sequence[dict] | None = None,
                   similarity: Similarity | None = None) -> list[dict]:
    """Copies of `chapters` with ids, a checked quote and sub-segments; start/end/title/summary stay.

    A chapter's `index_version` covers only what lies inside it, so evidence arriving elsewhere
    leaves it, its ids and its sub-segments exactly as they were in `previous`.
    """
    vector = similarity if isinstance(similarity, _Vector) else _Vector(similarity)
    rows = timed_rows(transcript, screen)
    cuts = sorted({round(float(c), 2) for c in cuts or ()})
    old = {c["id"]: c for c in previous or () if isinstance(c, dict) and c.get("id")}
    spans = [(float(c["start"]), float(c["end"])) for c in chapters]
    ids = _stable_ids(spans, [((float(c["start"]), float(c["end"])), name) for name, c in old.items()], "ch", "chapter")
    indexed = []
    for chapter, (start, end), chapter_id in zip(chapters, spans, ids):
        title, hint = str(chapter.get("title") or ""), str(chapter.get("summary") or "")
        # A row belongs to the chapter it starts in: quotes never come from a neighbour.
        local = [replace(r, end=max(r.start, min(r.end, end))) for r in rows if start <= r.start < end]
        inside = [c for c in cuts if start < c < end]

        def version():
            return f"{SCHEMA}-" + _hash(start, end, title, hint, [(r.start, r.end, r.text, r.kind) for r in local],
                                        inside, vector.state == "used")

        base = {"start": chapter["start"], "end": chapter["end"], "title": chapter.get("title", ""),
                "summary": chapter.get("summary", ""), "id": chapter_id}
        before = old.get(chapter_id, {})
        if before.get("index_version") == version():
            indexed.append({**before, **base})
            continue
        chosen = select_quote(title, local, hint, vector)
        parts = subsegment_spans(start, end, local, inside, vector)
        part_ids = _stable_ids(parts, [((s["start_sec"], s["end_sec"]), s["id"]) for s in before.get("subsegments", ())],
                               "sub", chapter_id)
        found = [select_quote(title, [r for r in local if a <= r.start < b], hint, vector) for a, b in parts]
        stamp = version()  # after the vector calls: a degraded result must not pass for a vector one
        indexed.append({**base, "index_version": stamp, **_quote_fields(chosen),
                        "conservative_title": chosen.conservative_title,
                        "subsegments": [
                            {"id": part_id, "parent_chapter_id": chapter_id, "start_sec": round(a, 2),
                             "end_sec": round(b, 2),
                             "title": headline(part.excerpt.text) if part.excerpt else "无语音和字幕的画面",
                             **_quote_fields(part), "index_version": stamp}
                            for part_id, (a, b), part in zip(part_ids, parts, found)]})
    return indexed


def attach(record: dict, transcript: Iterable | None, screen: Iterable | None = (), cuts: Iterable | None = (), *,
           previous: dict | None = None, similarity: Similarity | None = None) -> dict:
    """Add the index to a chapters record. The parent chapters survive even if indexing fails."""
    if record.get("status") != "done" or not record.get("chapters"):
        return record
    vector = _Vector(similarity)
    try:
        chapters = index_chapters(record["chapters"], transcript, screen, cuts,
                                  previous=(previous or {}).get("chapters"), similarity=vector)
    except Exception as exc:  # noqa: BLE001 — navigation must not depend on this index
        log.error("chapters.semantic", exc)
        return record
    return {**record, "chapters": chapters, "semantic": {"schema": SCHEMA, "vector": vector.state}}


# --- evaluation ----------------------------------------------------------------------------
def evaluate(samples: Iterable[dict], transcript: Iterable | None, screen: Iterable | None = ()) -> dict:
    """Score title/quote pairs on three separate questions, so one cannot stand in for another.

    A sample has start/end (the chapter), title, quote and quote_start, and may have `same_topic`,
    a person's judgement. Rates are over the samples that have a quote; None when there are none.

    * time_localization_rate: the stated time is inside the chapter and the words heard there are
      mostly those of the quote;
    * verbatim_match_rate: the quote occurs word for word somewhere in the source;
    * title_semantic_alignment_rate: align() finds that the quote is about what the title names;
      `checker_agreement_rate` says how often that agrees with `same_topic`.
    """
    rows = timed_rows(transcript, screen)
    whole = ["".join(_solid(r.text) for r in rows if r.kind == kind) for kind in ("原声", "画面文字")]
    details, pending = [], 0
    for sample in samples:
        quote = _solid(sample.get("quote"))
        if not quote:
            pending += 1
            continue
        at = float(sample["quote_start"])
        nearby = "".join(_solid(r.text) for r in rows if r.end >= at - 1 and r.start <= at + 30)
        head = _grams(quote[:20])
        checked = align(sample["title"], sample["quote"]).ok
        label = sample.get("same_topic")
        details.append({
            "title": sample["title"], "quote_start": at,
            "time_localized": (float(sample["start"]) <= at < float(sample["end"])
                               and (len(head & _grams(nearby)) >= len(head) / 2 if head else quote in nearby)),
            "verbatim": any(quote in text for text in whole),
            "title_aligned": checked,
            "checker_agrees": None if label is None else checked == bool(label)})

    def rate(key):
        values = [d[key] for d in details if d[key] is not None]
        return round(sum(values) / len(values), 4) if values else None

    return {"samples": len(details) + pending, "quoted": len(details), "pending": pending,
            "time_localization_rate": rate("time_localized"), "verbatim_match_rate": rate("verbatim"),
            "title_semantic_alignment_rate": rate("title_aligned"),
            "checker_agreement_rate": rate("checker_agrees"), "details": details}
