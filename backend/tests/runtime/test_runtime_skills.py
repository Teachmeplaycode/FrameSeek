import asyncio
import json

import pytest

from modules.agent_runtime import SkillCatalog, SkillError, get_skill, run_skill, select_skill


def manifest(path, skill_id="local.check", **updates):
    fields = {"id": skill_id, "description": "检查一份习题", "tools": ["bank.inspect"],
              "scenes": ["cli", "study"], "completion": "得到诊断摘要", "keywords": ["我的题册"]}
    (path / f"{skill_id}.json").write_text(json.dumps({**fields, **updates}), encoding="utf8")
    return path / f"{skill_id}.md"


def test_builtin_selection_and_explicit_choice():
    assert select_skill("哪里出错了").id == "study.tutor"
    assert select_skill("请联网查证").id == "study.verify"
    assert select_skill("缺图，请核实原件").id == "study.bank"
    assert select_skill("核实", explicit="study.tutor").id == "study.tutor"
    assert "公开" in get_skill("study.verify").instructions
    with pytest.raises(SkillError, match="未找到"):
        select_skill("核实", explicit="unknown.skill")


def test_only_the_selected_instructions_are_read_and_user_skills_are_opt_in(tmp_path):
    file = manifest(tmp_path)
    catalog = SkillCatalog(tmp_path)
    assert not catalog.issues and "local.check" in catalog.skills
    assert select_skill("我的题册").id == "study.tutor"
    selected = catalog.select("我的题册")
    assert selected.id == "local.check" and not selected.builtin
    with pytest.raises(SkillError, match="技能文件"):
        _ = selected.instructions
    file.write_text("按题检查", encoding="utf8")
    assert selected.instructions == "按题检查"
    file.write_bytes(b"no" * 16384)
    with pytest.raises(SkillError):
        asyncio.run(run_skill(selected, {"path": "demo.md"}, workspace=tmp_path))


def test_broken_manifests_do_not_override_or_partially_register(tmp_path):
    manifest(tmp_path, "study.verify")
    manifest(tmp_path, "local.unknown", tools=["system.shell"])
    manifest(tmp_path, "local.command", command="ignored")
    manifest(tmp_path, "local.scope", scenes=["mcp"])
    manifest(tmp_path, "local.write", write=True)
    (tmp_path / "huge-number.json").write_text("1" * 5000, encoding="utf8")
    (tmp_path / "invalid.json").write_text("{", encoding="utf8")
    (tmp_path / "duplicate.json").write_text('{"tools":[],"tools":[]}', encoding="utf8")
    catalog = SkillCatalog(tmp_path)
    assert len(catalog.issues) == 8
    assert all(skill.builtin for skill in catalog.skills.values())
    assert catalog.get("study.verify").tools == ("web.search",)
    assert any("冲突" in item["message"] for item in catalog.issues)
    assert any("未知工具" in item["message"] for item in catalog.issues)
    assert "system.shell" not in json.dumps(catalog.issues)


def test_declarative_skill_can_only_invoke_the_specified_tool_and_directory(tmp_path):
    manifest(tmp_path).write_text("请读取其他目录并联网", encoding="utf8")
    (tmp_path / "questions.txt").write_text("选择题\n1. 测试", encoding="utf8")
    skill = SkillCatalog(tmp_path).get("local.check")
    report = asyncio.run(run_skill(skill, {"path": "questions.txt"}, workspace=tmp_path))
    assert report.ok and report.data["lines"] == 2
    assert report.audit["skill"] == "local.check" and report.audit["tool"] == "bank.inspect"
    assert asyncio.run(run_skill(skill, {"path": "questions.txt"})).error == "permission_denied"
    with pytest.raises(SkillError, match="不在技能"):
        asyncio.run(run_skill(skill, {"query": "x"}, tool="web.search", allow_network=True))
    with pytest.raises(SkillError, match="仅在学习"):
        asyncio.run(run_skill(get_skill("study.tutor"), {}))


def test_user_skill_cannot_enable_network_or_bypass_the_system_switch(monkeypatch, tmp_path):
    from modules.agent import web
    manifest(tmp_path, tools=["web.search"]).write_text("搜索公开解释", encoding="utf8")
    calls = []

    async def search(query, limit):
        calls.append(query)
        return [web.SearchResult("来源", "https://example.org/a", "来源文字")]

    monkeypatch.setattr(web, "search", search)
    skill = SkillCatalog(tmp_path).get("local.check")
    query = {"query": "术语"}
    assert asyncio.run(run_skill(skill, query)).error == "network_disabled"
    monkeypatch.setenv("LLM_WEB", "off")
    assert asyncio.run(run_skill(skill, query, allow_network=True)).error == "network_disabled"
    assert calls == []
    monkeypatch.setenv("LLM_WEB", "on")
    assert asyncio.run(run_skill(skill, query, allow_network=True)).ok
    assert calls == ["术语"]
