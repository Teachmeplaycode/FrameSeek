"""Optional, declarative hints for the native answer workspace."""
from __future__ import annotations

import re

INTERVAL_GUIDANCE = """
当任务是给单一资源上的多个连续区间填写起点（如非抢占式进程调度、内存或磁盘分配）时，优先用一张带 interval 的 table 联动表格与图。格式示意：
{"kind":"table","label":"排程","columns":["任务","到达","耗时","开始"],"rows":[["A","0","3",null],["B","1","2",null]],"interval":{"key":"任务","length":"耗时","start":"开始","limit":6,"unit":"ms"}}
key、length、start 必须精确引用表中三个不同列名。表有 3 至 6 列、2 至 20 行，key 值唯一，length 为正整数字符串，只有起点列为 null，其余列均为已知字符串。坐标从 0 起，limit 是整数右边界（最多 1000000），覆盖所有区间和空闲时间。给出排布规则和单位。不能填出起点、终点、答案或调度顺序。其他计算结果另用 text。多资源、允许重叠、时间片、题目考画图或数据不匹配时不要用 interval。"""

ANSWER_LAYOUT_GUIDANCE = """
仅对需要特殊作答空间的 short、calculation、proof、drawing 题，可在题目对象中附加可选字段：
"answerLayout":{"components":["paper","table"],"refs":["stem"],"placement":"side"}
components 从 paper（自由书写）、table（表格）、timeline（时间轴）、drawing（画板）中选取，可组合，不重复。
refs 可省略，只能引用当前题干 stem 或当前题的题图 figure:0、figure:1 等，题图按顺序从 0 编号。placement 可省略，top 表示上下排列，side 表示左右排列。
仅按原题任务建议布局，不得增加必答要求。计算调度耗时可建议时间轴草稿，原题要求填表时建议作答表格。不得在布局内提供答案、数据、解析图、选项映射、网址、样式或代码。无合适建议时省略整个字段。
同一套练习可以混合使用不同工具。只有要求操作、补文件、构树、排序或填指定表格的开放题，才用 type="short" 并附加 "workbench":{"title":"简短标题","layout":"side","blocks":[...]}，题干仍写在 stem，保留题目原有的答案和知识点字段。普通简答沿用原格式，不加 workbench。含选项、题图、阅读材料、填空、普通计算、证明及带运行用例的编程题沿用各自原格式。
layout 可为 side 或 top。blocks 选取 1 到 7 个下列对象，按需组合，只提供原题所需的材料和可答项，不可填入答案、解析、脚本或网页。原题本身应能独立作答，整理原卷不得添加或修改操作要求、数据、模板。
- 补工程、依赖、函数或脚本用 {"kind":"files","label":"补全依赖","files":[{"name":"pom.xml","content":"含 TODO 的完整模板","editable":true}]}，文件名限字母数字及 _.-，只读文件 editable=false。工程给足框架与所需数据库表，保留数据访问层，不含口令。
- 命令操作用 {"kind":"terminal","label":"筛选日志","files":[{"name":"app.log","content":"原始记录","editable":false}]}。仅支持模拟的 ls、pwd、cat、grep 纯文本、head、tail、sort、uniq、wc -l、管道及 > 新文件。其他命令改用脚本文件。
- {"kind":"table","label":"进程","columns":["进程","等待"],"rows":[["P1",null]]}，已知条件用字符串，只有明确要求填写的格子用 null。只读数据表可与其他工具组合。
- {"kind":"tree","label":"插入节点","values":[8,3,10]} 仅用于按顺序插入二叉搜索树的互异整数。{"kind":"order","label":"排列步骤","items":["步骤乙","步骤甲"]} 按乱序给出。
- 题目还要求解释时补 {"kind":"text","label":"说明","placeholder":"写下理由"}。""" + INTERVAL_GUIDANCE

from .software_tools import SOFTWARE_GUIDANCE

DYNAMIC_UI_GUIDANCE = """
【动态生成式交互界面模式】
请根据当前资料所属学科与主题（无论是专业软件实操、计算机与编程、理工实验，还是概念原理、流程规范与行业实务），主动将适合动手交互的题目输出为 type="short" 并附加 "workbench":{"title":"简短标题","layout":"top","blocks":[...]}，不要全部退化成纯文字简答或单调选择题！
- 节点/工作流/状态流转/因果链路：用 nodes（节点连线，links 只留开场已连线或空数组，绝不把解法连完）
- 软件/系统/工具快捷键：用 keys（快捷键录入键盘）
- 参数调节/属性配置/实验变量设定：用 params（滑块、选项、开关面板，value 必须是初始值或待纠正值，绝不是答案）
- 色调/缓动/变化趋势/响应关系：用 curve（曲线调节面板）
- 概念与定义、命令与作用、部件与特性、工具与场景：用 match（配对连线，可加 1-2 个干扰项，次序打乱）
- 进程调度/内存分区/磁盘排布/区间安排：用 table 并附 interval（联动时间轴与表格）
- 流程步骤/生命周期/算法顺序：用 order（乱序步骤排序）或 nodes
- 对比归类/状态追踪/多维度填表：用 table（已知填字符串，待填用 null）
- 二叉搜索树插入：用 tree；命令行筛选统计：用 terminal；代码补全与配置：用 files；策略决策与简述依据：用 select 搭配 text。
每道带 workbench 的题仍须保留完整且清晰的 stem、answer（参考答案）、explanation（解析）、knowledgeIds 和 evidenceId，且不能在 workbench 中泄露答案。""" + SOFTWARE_GUIDANCE

_ALLOWED_TYPES = {"short", "calculation", "proof", "drawing"}
_COMPONENTS = {"paper", "table", "timeline", "drawing"}
_KEYS = {"components", "refs", "placement"}


def apply_answer_layout(question: dict, hint: object, *, unbound_figures: bool = False) -> None:
    """Discard invalid suggestions without rejecting or altering the exercise.

    DOCX references first refer to local figure markers. Revalidate against
    bound prompt assets after resolving the document and excluding solutions.
    """
    question.pop("answerLayout", None)
    if (question.get("type") not in _ALLOWED_TYPES or question.get("cloze")
            or not isinstance(hint, dict) or hint.keys() - _KEYS):
        return
    components = hint.get("components")
    if (not isinstance(components, list) or not 1 <= len(components) <= len(_COMPONENTS)
            or any(not isinstance(item, str) or item not in _COMPONENTS for item in components)
            or len(set(components)) != len(components)):
        return
    if "placement" in hint and hint["placement"] not in ("top", "side"):
        return
    figures = question.get("figureRefs" if unbound_figures else "figureAssetIds") or []
    refs = hint.get("refs", [])
    if not isinstance(refs, list) or len(refs) > 1 + len(figures):
        return
    for ref in refs:
        if ref == "stem" and question.get("stem", "").strip():
            continue
        if (not isinstance(ref, str) or not re.fullmatch(r"figure:(0|[1-9][0-9]{0,4})", ref)
                or int(ref[7:]) >= len(figures)):
            return
    if len(set(refs)) == len(refs):
        question["answerLayout"] = dict(hint)
