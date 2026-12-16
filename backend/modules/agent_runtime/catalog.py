"""Declarative learning skills. Discover JSON metadata first and open only selected instructions."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, StringConstraints

from .builtin import build_runtime
from .runtime import NAME, Result

BUILTINS = Path(__file__).with_name("skills")
MAX_MANIFEST = 8192
MAX_INSTRUCTIONS = 16 * 1024
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=240)]


class SkillError(ValueError):
    """A displayable diagnostic that does not include file contents."""


def _read(path: Path, limit: int) -> str:
    try:
        if path.is_file() and not path.is_symlink():
            with path.open("rb") as file:
                content = file.read(limit + 1)
            if len(content) <= limit and (text := content.decode("utf-8-sig").strip()) and "\x00" not in text:
                return text
    except (OSError, UnicodeError):
        pass
    raise SkillError("技能文件缺失、超过大小限制、编码错误或不是普通文件")


def _unique(pairs):
    data = {}
    for key, value in pairs:
        if key in data:
            raise SkillError("技能声明含重复字段")
        data[key] = value
    return data


class Skill(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    id: str = Field(max_length=80, pattern="^" + NAME.pattern + "$")
    description: Label
    scenes: tuple[Literal["study", "cli"], ...] = Field(min_length=1, max_length=2)
    tools: tuple[Label, ...] = Field(min_length=1, max_length=8)
    completion: Label
    keywords: tuple[Label, ...] = Field(default=(), max_length=20)
    _instructions: Path = PrivateAttr()

    @property
    def instructions(self) -> str:
        return _read(self._instructions, MAX_INSTRUCTIONS)

    @property
    def builtin(self) -> bool:
        return self._instructions.parent == BUILTINS


class SkillCatalog:
    def __init__(self, directory: Path | None = None):
        self.skills: dict[str, Skill] = {}
        self.issues: list[dict] = []
        self._tools = {t["name"]: t for t in build_runtime().describe(available_only=False)}
        self._discover(BUILTINS)
        if directory is not None:
            self._discover(Path(directory))

    def _discover(self, root: Path):
        if not root.is_dir() or root.is_symlink():
            raise SkillError("请指定普通的本地技能目录")
        for path in sorted(root.glob("*.json")):
            try:
                skill = Skill.model_validate(json.loads(_read(path, MAX_MANIFEST), object_pairs_hook=_unique))
                if skill.id in self.skills:
                    raise SkillError("技能 ID 冲突，不能覆盖已注册的技能")
                if path.stem != skill.id:
                    raise SkillError("技能 ID 须与文件名一致")
                if len(set(skill.tools)) != len(skill.tools) or len(set(skill.scenes)) != len(skill.scenes):
                    raise SkillError("工具或场景不能重复声明")
                for name in skill.tools:
                    if name not in self._tools:
                        raise SkillError("技能引用了未知工具")
                    tool = self._tools[name]
                    if tool["write"] or not set(skill.scenes).issubset(tool["scenes"]):
                        raise SkillError("工具超出本技能允许的范围")
                skill._instructions = path.with_suffix(".md")
                self.skills[skill.id] = skill
            except SkillError as error:
                self.issues.append({"file": path.name, "message": str(error)})
            except (ValueError, RecursionError):
                self.issues.append({"file": path.name, "message": "技能声明无效，请检查字段、格式、场景和权限"})

    def get(self, skill_id: str, *, scene: str | None = None) -> Skill:
        if skill_id not in self.skills:
            raise SkillError("未找到技能，请检查技能目录和声明")
        skill = self.skills[skill_id]
        if scene and scene not in skill.scenes:
            raise SkillError("该技能不适用于当前场景")
        return skill

    def select(self, intent: str, *, explicit: str | None = None, scene: str = "study") -> Skill:
        if explicit is not None:
            return self.get(explicit, scene=scene)
        # Built-in source checks take precedence over public search when both match.
        for skill in self.skills.values():
            if scene in skill.scenes and any(word in intent for word in skill.keywords):
                return skill
        return self.get("study.tutor", scene=scene)


def get_skill(skill_id: str) -> Skill:
    return SkillCatalog().get(skill_id)


def select_skill(intent: str, explicit: str | None = None) -> Skill:
    return SkillCatalog().select(intent, explicit=explicit)


async def run_skill(skill: Skill, arguments: dict, *, workspace: Path | None = None,
                    allow_network: bool = False, tool: str | None = None) -> Result:
    """CLI dispatch. A manifest never provides the arguments, permissions or executable code."""
    if "cli" not in skill.scenes:
        raise SkillError("该技能仅在学习场景内使用")
    if tool is None:
        if len(skill.tools) != 1:
            raise SkillError("该技能包含多个工具，请明确选择一个")
        tool = skill.tools[0]
    if tool not in skill.tools:
        raise SkillError("工具不在技能允许范围内")
    # Validate the selected instructions, but never execute them or inject them into a handler.
    _ = skill.instructions
    runtime = build_runtime(scene="cli", workspace=workspace, skill=skill, allow_network=allow_network)
    return await runtime.call(tool, arguments)
