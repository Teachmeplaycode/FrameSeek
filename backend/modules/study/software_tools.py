"""Answer tools taken from professional software: node graphs, shortcuts, settings, curves, pairs.

Data only, like every block of a workbench. The browser applies the same rules
(front/study/src/services/workbench/software.ts); both read software.cases.json in their tests.
"""
from __future__ import annotations

import math
from hashlib import sha256
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, model_validator


class StrictSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


def text(limit: int):
    return Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=limit)]


class Block(StrictSpec):
    label: text(60)


def _distinct(items: list[str]) -> list[str]:
    if len(set(items)) != len(items):
        raise ValueError("duplicate item")
    return items


def names(least: int, most: int, length: int):
    return Annotated[list[text(length)], Field(min_length=least, max_length=most), AfterValidator(_distinct)]


Number = Annotated[float, Field(ge=-1_000_000, le=1_000_000, allow_inf_nan=False)]


class Node(StrictSpec):
    name: text(24)
    inputs: names(0, 6, 20)
    outputs: names(0, 6, 20)


def fitting(nodes: list[Node], links: list) -> list:
    """The links that hold: an existing output to an input that is still free, and never back in a loop."""
    known, feeds, kept = {node.name: node for node in nodes}, {}, []
    for source, output, target, socket in links:
        if (source not in known or target not in known or output not in known[source].outputs
                or socket not in known[target].inputs or socket in (wired := feeds.setdefault(target, {}))):
            continue
        behind = [source]
        for name in behind:  # Grows while everything the source depends on is collected.
            behind.extend(set(feeds.get(name, {}).values()) - set(behind))
        if target not in behind:
            wired[socket] = source
            kept.append([source, output, target, socket])
    return kept


class Nodes(Block):
    """A node graph with some wires missing. A link names node, output, node, input."""
    kind: Literal["nodes"]
    nodes: list[Node] = Field(min_length=2, max_length=10)
    links: list[Annotated[list[text(24)], Field(min_length=4, max_length=4)]] = Field(max_length=16)

    @model_validator(mode="after")
    def wired(self):
        _distinct([n.name for n in self.nodes])
        if not all(n.inputs or n.outputs for n in self.nodes):
            raise ValueError("every node needs at least one socket")
        if fitting(self.nodes, self.links) != self.links:
            raise ValueError("a link must join an existing output to a free input, without a loop")
        if not any(n.outputs for n in self.nodes) or sum(len(n.inputs) for n in self.nodes) <= len(self.links):
            raise ValueError("nothing left to connect")
        return self


class Keys(Block):
    kind: Literal["keys"]
    actions: names(1, 8, 60)


class NumberField(StrictSpec):
    type: Literal["number"]
    name: text(24)
    min: Number
    max: Number
    step: Number
    value: Number
    unit: Annotated[str, StringConstraints(strip_whitespace=True, max_length=8)]

    @model_validator(mode="after")
    def reachable(self):
        if not (self.step > 0 and self.min <= self.value <= self.max and self.min < self.max
                and math.floor((self.max - self.min) / self.step) <= 10_000):
            raise ValueError("invalid range")
        return self


class ChoiceField(StrictSpec):
    type: Literal["choice"]
    name: text(24)
    options: names(2, 8, 24)
    value: str

    @model_validator(mode="after")
    def offered(self):
        if self.value not in self.options:
            raise ValueError("the initial value must be one of the options")
        return self


class SwitchField(StrictSpec):
    type: Literal["switch"]
    name: text(24)
    value: bool


class Params(Block):
    """A panel of settings as the software shows it before the student changes anything."""
    kind: Literal["params"]
    fields: list[Annotated[NumberField | ChoiceField | SwitchField, Field(discriminator="type")]] = Field(min_length=1, max_length=10)

    @model_validator(mode="after")
    def named(self):
        _distinct([f.name for f in self.fields])
        return self


Share = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


class Curve(Block):
    kind: Literal["curve"]
    x: text(20)
    y: text(20)
    points: list[Annotated[list[Share], Field(min_length=2, max_length=2)]] = Field(min_length=2, max_length=8)

    @model_validator(mode="after")
    def ordered(self):
        across = [p[0] for p in self.points]
        if across[0] != 0 or across[-1] != 1 or any(a >= b for a, b in zip(across, across[1:])):
            raise ValueError("points must run from 0 to 1")
        return self


class Match(Block):
    kind: Literal["match"]
    left: names(2, 8, 60)
    right: names(2, 11, 60)

    @model_validator(mode="after")
    def enough(self):
        if not len(self.left) <= len(self.right) <= len(self.left) + 3:
            raise ValueError("every item on the left needs a partner")
        return self


SOFTWARE_KINDS = (Nodes, Keys, Params, Curve, Match)


def playable(block: object) -> object:
    """Leave something to do in a block the model has just written.

    It tends to hand over the solved graph as the wires to start from, to wire up sockets it never drew,
    and to list pairs in matching order. Same input, same result: a block looks alike while it is being
    written and in the finished sheet. Exercises quoted from the student's own material never come here.
    """
    if not isinstance(block, dict):
        return block
    if block.get("kind") == "match" and isinstance(block.get("right"), list):
        return {**block, "right": sorted(block["right"], key=lambda item: sha256(str(item).encode()).digest())}
    if block.get("kind") != "nodes" or not isinstance(block.get("links"), list):
        return block
    try:
        nodes = TypeAdapter(list[Node]).validate_python(block.get("nodes"))
    except ValueError:
        return block
    links = fitting(nodes, [[name.strip() for name in link] for link in block["links"]
                            if isinstance(link, list) and len(link) == 4 and all(isinstance(name, str) for name in link)])
    sources = {node.name for node in nodes if node.outputs}
    if len(sources - {link[0] for link in links}) < min(2, len(sources)):
        # Next to nothing is missing. In a long graph the first and the last wire are enough of a start.
        links = [links[0], links[-1]] if len(sources) >= 5 else []
    return {**block, "links": links}


SOFTWARE_GUIDANCE = """
练习 Blender、Photoshop、Premiere、达芬奇、Figma、Unity、ComfyUI 等专业软件的操作时，优先用下列五种工具，让学生在界面上动手，不要退化成文字题。
{"kind":"nodes","label":"连接节点","nodes":[{"name":"组输入","inputs":[],"outputs":["几何数据"]},{"name":"组输出","inputs":["几何数据"],"outputs":[]}],"links":[]} 节点图连线，2 至 10 个节点，节点名互不相同，每侧 0 至 6 个互不相同的接口。只放达到目标必需的节点。links 只写开场就已连好的线，通常给空数组，绝不能把整套解法写进去。每条写成 [起点节点, 输出接口, 终点节点, 输入接口]，名称必须与 nodes 完全一致。每个输入接口最多接一条线，不得成环。
{"kind":"keys","label":"按出快捷键","actions":["编辑模式下挤出选中的面","给选中的边倒角"]} 学生直接按键作答，1 至 8 个操作。操作里写清所处模式，不得写出按键。先逐项想好按键，只留下默认就有唯一快捷键、且含一个非修饰键的操作，没有快捷键的操作不要放进来。
{"kind":"params","label":"置换修改器","fields":[{"type":"number","name":"强度","min":-5,"max":5,"step":0.1,"value":1,"unit":"m"},{"type":"choice","name":"方向","options":["X","Y","Z","法向"],"value":"X"},{"type":"switch","name":"平滑着色","value":false}]} 参数面板，1 至 10 项，名称不同。value 是软件默认值或待纠正的错误值，不得是答案。数值项六个字段都要写，没有单位时 unit 为空字符串。
{"kind":"curve","label":"调整曲线","x":"输入亮度","y":"输出亮度","points":[[0,0],[1,1]]} 色调曲线或缓动曲线，坐标为 0 至 1 的小数，2 至 8 个点按 x 递增，首点 x 为 0，末点 x 为 1。points 是起始形状。
{"kind":"match","label":"工具与用途","left":["外滑工具","内滑工具"],"right":["移动片段并伸缩两侧","更换片段内容的起止"]} 一一配对，left 2 至 8 项，right 与 left 项数严格相等（不要加多余干扰项），次序打乱。
菜单、节点、参数一律用软件中文界面的真实名称，默认值与快捷键以默认配置为准，拿不准的不要出。
题干写清软件、初始状态和要达到的可判断的结果，只说要什么，不说怎么做：
节点题不写哪个接口接到哪里。参数题不直接报出要填的值，给出能推出它的条件，例如不写“强度设为 0.6”，写“最高处只抬起 0.3 m，中灰处保持不动”。快捷键题不出现按键名。曲线题说明暗或快慢怎么变，不给坐标。配对题不解释任何一项。"""
