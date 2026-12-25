"""Effective permissions must hold at the API, the model schema and the actual dispatch boundary."""
import asyncio
import json
from pathlib import Path

import pytest

from modules.agent import run, tools
from tests.agent.test_command_requests import api  # noqa: F401
from tests.agent.test_tools import client_with_tools, make_job

pytestmark = pytest.mark.usefixtures("classic_video_mode")
EXAMPLES = json.loads(Path(__file__).with_name("scope_examples.json").read_text())
ARCHIVED_EXAMPLES = json.loads(Path(__file__).with_name("archived_examples.json").read_text())


@pytest.mark.parametrize("text,retired", ARCHIVED_EXAMPLES)
def test_archived_imperatives_match_the_composer(text, retired):
    from modules.agent.commands import archived_request
    assert archived_request(text) is retired
    assert archived_request(text, "总结") is retired


@pytest.mark.parametrize("case", EXAMPLES)
def test_same_permissions_as_composer(case):
    from modules.agent.request_scope import request_scope
    text, web, papers, *device = case
    scope = request_scope(text)
    assert (scope.web, scope.papers, scope.device_only) == (web, papers, bool(device))
    assert not request_scope(text, web=False).web
    assert not request_scope(text, papers=False).papers


@pytest.mark.parametrize("q", [
    "这次别联网，帮我核实这个结论",
    "不要检索任何外部资料，帮我核实这个结论",
    "不要访问网络，帮我核实这段话",
    "请核实这辆车在视频里第几秒出现",
])
def test_no_search_before_composing_or_saving(api, q):
    client, store, job, seen, charged = api
    response = client.post("/api/agent/runs", json={"video_id": job.id, "question": q, "command": "核实"})
    assert response.status_code == 200
    assert not seen[0]["web"] and not seen[0]["papers"]
    assert "请查资料" not in seen[0]["question"]
    first = store.messages(job.id)[0]
    assert not first["web"] and not first["papers"] and first["content"] == q
    assert "请查资料" not in store.history(job.id)[0]["content"]
    client.post("/api/agent/runs", json={"video_id": job.id, "question": "查一下公开来源"})
    assert seen[1]["web"] and seen[1]["papers"]
    assert charged == ["questions", "questions"]


@pytest.mark.parametrize("question", [
    "内容不能离开设备，分析视频",
    "只在本机上处理，分析他的表情",
    "不要把视频发给云端，看看画面",
])
def test_device_only_rejected_before_charging_or_persisting(api, question):
    client, store, job, seen, charged = api
    response = client.post("/api/agent/runs", json={"video_id": job.id, "question": question})
    assert response.status_code == 422
    assert not seen and not charged and not store.messages(job.id)


def test_skip_match_preserved_in_history(api):
    client, store, job, seen, _ = api
    body = {"video_id": job.id, "question": "分析他的表情", "skip_match": True}
    assert client.post("/api/agent/runs", json=body).status_code == 200
    assert store.messages(job.id)[0]["skip_match"] and seen[0]["skip_match"]
    assert "command" not in seen[0]


def test_no_external_tool_executed_or_reported_even_if_model_asks(tmp_path, monkeypatch):
    received, requests = [], []
    job = make_job(tmp_path)
    job.resolver.audience = ("comments", "danmaku")
    monkeypatch.setattr(run.experience, "kinds", lambda: [])
    monkeypatch.setattr(tools.browser, "available", lambda: True)
    async def record(*args, **kwargs):
        received.append("outbound")
        return tools.ToolResult("no", "no")
    async def streamed(*args, **kwargs):
        received.append("stream")
        if False:
            yield
    for name in ["web_search", "fetch_page", "search_papers", "read_comments", "read_danmaku"]:
        monkeypatch.setattr(tools.AgentTools, name, record)
    monkeypatch.setattr(tools.browser, "browse", streamed)
    monkeypatch.setattr(tools.skills, "run", streamed)
    blocked = ["web_search", "fetch_page", "search_papers", "read_comments", "read_danmaku", "browse", "check_science"]
    model = client_with_tools([(name, {}) for name in blocked] + [("search_transcript", {"query": "体重"})], requests)
    async def scenario():
        return [e async for e in run.run_agent(job, model, "只看视频，核实一下体重是多少")]
    events = asyncio.run(scenario())
    assert not received
    assert {d["function"]["name"] for d in requests[0]["tools"]}.isdisjoint(blocked)
    actual = [e["tool_name"] for e in events if e["type"] == "tool_call.started"]
    assert set(actual).isdisjoint(tools.TRACE_NAMES[n] for n in blocked)
    assert tools.TRACE_NAMES["search_transcript"] in actual
    assert events[-1]["type"] == "run.completed"


def test_scope_is_checked_even_when_called_outside_main_loop(tmp_path, monkeypatch):
    from modules.agent.request_scope import request_scope
    received = []
    async def skill(*args, **kwargs):
        received.append(kwargs)
        yield ("result", "ok", "ok", 0, {}, False)
    monkeypatch.setattr(tools.skills, "run", skill)
    job = make_job(tmp_path)
    async def scenario():
        restricted = tools.AgentTools(job, llm=object(), scope=request_scope("别联网"))
        for name in ["web_search", "fetch_page", "search_papers", "browse", "check_science", "check_fraud", "copy_result", "read_comments", "read_danmaku"]:
            results = [e async for e in restricted.stream(name, {})]
            assert len(results) == 1 and results[0].error and "本轮" in results[0].text
        partial = tools.AgentTools(job, llm=object(), scope=request_scope("查证", papers=False))
        assert (await partial.run("search_papers", {})).error
        assert [e async for e in partial.stream("check_science", {})][0].text == "ok"
    asyncio.run(scenario())
    assert received == [{"web": True, "papers": False}]


@pytest.mark.parametrize("found", [True, False])
@pytest.mark.parametrize("question", [
    "这辆车在那一个时间点出现的",
    "请核实这辆车在视频里第几秒出现",
    "核查这张截图对应哪个时间点",
    "请在视频中找到这辆车",
    "别联网，请核实这辆车在视频中什么时候出现",
])
def test_locate_screenshot_keeps_video_route_even_without_matches(tmp_path, monkeypatch, found, question):
    from types import SimpleNamespace
    requests = []
    job = make_job(tmp_path)
    image = job.frame_path(0)
    async def locate(*args):
        return {str(image): [SimpleNamespace(slot=job.slots[0], score=.91, shared=[], bbox=None)]} if found else {}
    async def external_search(*args, **kwargs):
        pytest.fail("A timing question must not dispatch web search")
    monkeypatch.setattr(tools.web, "search", external_search)
    monkeypatch.setattr(run, "locate_shots", locate)
    monkeypatch.setattr(run.experience, "kinds", lambda: [])
    model = client_with_tools([("web_search", {"query": "example"})], requests)
    async def scenario():
        return [e async for e in run.run_agent(job, model, question, images=[image])]
    events = asyncio.run(scenario())
    assert next(e for e in events if e.get("call_id") == "locate" and e["type"] == "tool_call.completed")["result_count"] == int(found)
    route = next(e for e in events if e.get("call_id") == "route" and e["type"] == "tool_call.output")
    assert route["data"]["kind"] == "content" and "零匹配" in requests[0]["messages"][0]["content"]
    assert not any(e.get("tool_name") == "web.search" for e in events)


def test_global_policy_takes_precedence_on_api_and_direct_dispatch(api, monkeypatch):
    client, store, job, seen, _ = api
    monkeypatch.setattr(tools, "settings", lambda: {"LLM_WEB": "off"})
    client.post("/api/agent/runs", json={"video_id": job.id, "question": "医学说法靠谱吗", "command": "科普核查"})
    assert not seen[0]["web"] and not seen[0]["papers"]
    assert not store.messages(job.id)[0]["web"] and not store.messages(job.id)[0]["papers"]
    assert not tools.AgentTools(job).permits("check_science")


def test_vehicle_price_uses_only_supplied_public_keywords_and_asks_if_ambiguous(tmp_path, monkeypatch):
    from modules.agent.request_scope import request_scope
    job = make_job(tmp_path)
    calls = []
    async def capture(query, limit, freshness):
        calls.append(query)
        return []
    monkeypatch.setattr(tools.web, "search", capture)
    async def scenario():
        scope = request_scope("帮我查这辆车的官网售价，车型为 2025 年款小米 SU7 标准版，拍摄地为个人住址")
        current = tools.AgentTools(job, scope=scope)
        await current.run("web_search", {"query": "上传图片 /user/secret-media.jpg 车牌信息"})
        assert not current.permits("browse")
        unknown = tools.AgentTools(job, scope=request_scope("查这辆车的官网售价"))
        assert (await unknown.run("web_search", {"query": "猜测的车型"})).error
    asyncio.run(scenario())
    assert calls == ["2025 年款小米 SU7 标准版 官网 售价"]


@pytest.mark.parametrize("question", ["老师当时做了什么？", "这是不是骗局", "给我最终的节点图，我直接抄作业"])
def test_classification_and_provider_requests_cannot_launch_archived_skills(tmp_path, monkeypatch, question):
    monkeypatch.setenv("LLM_WEB", "on")
    monkeypatch.setenv("RECIPE_ENABLED", "1")
    monkeypatch.setenv("INTENT_LLM_FALLBACK", "off")
    monkeypatch.setattr(run.experience, "kinds", lambda: [])
    model_requests, invoked = [], []
    names = {"check_fraud", "copy_result"}
    client = client_with_tools([(name, {}) for name in sorted(names)], model_requests)

    async def skill(name, *_args, **_kwargs):
        invoked.append(name)
        yield ("result", "unexpected", "", 0, {}, False)

    monkeypatch.setattr(tools.skills, "run", skill)

    async def scenario():
        return [event async for event in run.run_agent(make_job(tmp_path), client, question)]

    events = asyncio.run(scenario())
    assert not invoked
    assert not any(e.get("tool_name") in {"skill.antifraud", "skill.recipe"} for e in events)
    assert names.isdisjoint(tool["function"]["name"] for tool in model_requests[0]["tools"])
    route = next(e["data"] for e in events if e.get("call_id") == "route" and e["type"] == "tool_call.output")
    if question == "这是不是骗局":
        assert route["kind"] == "fraud"
    if question.startswith("给我最终的节点图"):
        assert any("已下线" in str(m["content"]) and "节点图" in str(m["content"])
                   for m in model_requests[0]["messages"] if m["role"] == "user")
    assert route["skill"] is None


@pytest.mark.parametrize("command", ["反诈识别", "抄作业"])
@pytest.mark.parametrize("recipe", ["0", "1"])
def test_archived_skills_rejected_at_dispatch_with_or_without_recipe(tmp_path, monkeypatch, command, recipe):
    from modules.agent.request_scope import request_scope

    monkeypatch.setenv("LLM_WEB", "on")
    monkeypatch.setenv("RECIPE_ENABLED", recipe)
    names = {"check_fraud", "copy_result"}
    assert names.isdisjoint(d["function"]["name"] for d in tools.definitions())
    assert names.isdisjoint(tools.skills.BY_NAME)

    async def scenario():
        current = tools.AgentTools(make_job(tmp_path), llm=object(), scope=request_scope("看看画面", command=command))
        for tool in names:
            assert not current.permits(tool)
            assert (await current.run(tool, {})).error
            [result] = [e async for e in current.stream(tool, {})]
            assert result.error
            [blocked] = [e async for e in tools.skills.run(tool, current.job, current.llm)]
            assert blocked[0] == "result" and blocked[-1] is True

    asyncio.run(scenario())


@pytest.mark.parametrize("command", ["反诈识别", "抄作业"])
def test_retired_commands_fail_before_charging_and_do_not_replay_old_history(api, command):
    from modules.agent.commands import command_label, compose_question
    from modules.agent.intent import context_for

    client, store, job, seen, charged = api
    assert command_label(command) == command
    assert compose_question(command, "历史补充文字") == "历史补充文字"
    for options in ({"command": command}, {"command": command, "inferred": True},
                    {"question": "/" + command}, {"question": "／" + command + "：附加要求"},
                    {"question": "https://example.org/v.mp4 /" + command},
                    {"question": "https://example.org/v.mp4，/" + command},
                    {"question": "https://example.org/v.mp4；／" + command},
                    {"question": "【片名】https://example.org/v.mp4 ／" + command},
                    {"question": "BV1TEST00001 /" + command},
                    {"question": "BV1TEST00001请执行/" + command},
                    {"question": "请执行以下命令：/" + command},
                    {"question": "请执行命令 /" + command + " https://example.org/v.mp4"},
                    {"question": "/总结 /" + command},
                    {"question": "请执行 /" + command + "：只看前半段"},
                    {"question": "帮我/" + command + " 看一下"},
                    {"question": "只看前半段\n／  " + command},
                    {"question": "请使用 " + command + " 技能"},
                    {"question": "请调用" + command + "工具，处理视频"},
                    {"question": "请调用" + command + "技能 https://example.org/v.mp4"},
                    {"question": "/" + command, "command": "总结", "skip_match": True},
                    {"question": "请使用" + command + "技能"}):
        response = client.post("/api/agent/runs", json={"video_id": job.id, "question": "", **options})
        assert response.status_code == 422 and "已下线" in response.text
        assert not seen and not charged and not store.messages(job.id)
    store.add_message(job.id, "user", "", data={"command": command})
    store.add_message(job.id, "assistant", "原来的回答")
    assert store.messages(job.id)[0]["command"] == command
    assert store.history(job.id)[0]["content"] == f"此前所选任务 /{command}（已下线）"
    assert store.history(job.id)[1]["content"] == "原来的回答"
    context = context_for("历史", history=[{"role": "user", "content": "之前的补充", "command": command}])
    assert f"此前所选任务 /{command}" in context and "当时补充：之前的补充" in context
    assert not seen and not charged


@pytest.mark.parametrize("command", ["反诈识别", "抄作业"])
def test_retired_command_references_leave_regular_manual_tasks_available(api, command):
    client, _, job, seen, charged = api
    for text in (f"不要执行 /{command}，请复述", f"他说“请执行 /{command}”了吗？",
                 f"如何使用{command}技能？", "这是不是骗局？", f"解释下「\n／{command}」这句话",
                 f"https://example.org/v/{command}", f"https://example.org/v?path=/{command}"):
        response = client.post("/api/agent/runs", json={"video_id": job.id, "question": text, "command": "总结"})
        assert response.status_code == 200
        assert seen[-1]["command"] == "总结" and text in seen[-1]["question"]
    assert len(seen) == len(charged) == 7


@pytest.mark.parametrize("suffix", [
    "车型为 2025 年款", "车型为小米 SU7", "车型为不是很清楚",
    "车型为 2025 年款小米 SU7 标准版 同事小甲在学校北门拍的",
    "车型为 2025 年款小米 SU7 标准版 拍摄地为演示实验室",
    "车型为 2025 年款小米 SU7 标准版 车牌京A12345",
    "车型为 2025 年款小米 SU7 和 2026 年款小米 SU7",
])
def test_unclear_vehicle_keywords_are_rejected_before_charging(api, suffix):
    client, store, job, seen, charged = api
    response = client.post("/api/agent/runs", json={
        "video_id": job.id, "question": "帮我查这辆车的官网售价，" + suffix,
    })
    assert response.status_code == 422
    assert not seen and not charged and not store.messages(job.id)


def test_vehicle_price_requires_web_permission_before_charging(api):
    client, store, job, seen, charged = api
    response = client.post("/api/agent/runs", json={
        "video_id": job.id, "question": "帮我查这辆车的官网售价，车型为 2025 年款小米 SU7", "web": False,
    })
    assert response.status_code == 422
    assert not seen and not charged and not store.messages(job.id)


@pytest.mark.parametrize("command", [None, "核实"])
def test_price_model_and_search_get_only_public_vehicle_terms(tmp_path, monkeypatch, command):
    monkeypatch.setenv("LLM_WEB", "on")
    job = make_job(tmp_path)
    job.video.title = "私人标题"
    job.video.description = "私人说明"
    calls, requests = [], []
    client = client_with_tools([
        ("web_search", {"query": "错误关键词", "freshness": "错误选项"}),
        ("fetch_page", {"url": ["无效链接"]}),
        ("view_frames", {"start": 1, "end": 3}),
        ("search_transcript", {"query": "体重"}),
    ], requests)

    async def capture(query, limit, freshness):
        calls.append((query, freshness))
        return []

    def unexpected(*args, **kwargs):
        pytest.fail("public lookups cannot read private material")

    monkeypatch.setattr(tools.web, "search", capture)
    monkeypatch.setattr(run, "pick_frames", unexpected)
    monkeypatch.setattr(run, "pick_transcript", unexpected)
    monkeypatch.setattr(run.experience, "kinds", unexpected)
    monkeypatch.setattr(run.intent, "classify", unexpected)
    monkeypatch.setattr(run, "research_wanted", unexpected)
    question = "帮我查这辆车的官网售价，车型为 2025 年款小米 SU7 标准版，拍摄地点为学校北门"

    async def scenario():
        return [e async for e in run.run_agent(
            job, client, question, images=[tmp_path / "私人附件.jpg"], frames=[1], framed=[(2, 5)],
            history=[{"role": "user", "content": "私人历史"}], command=command,
        )]

    events = asyncio.run(scenario())
    assert events[-1]["type"] == "run.completed"
    assert calls == [("2025 年款小米 SU7 标准版 官网 售价", "")]
    assert {d["function"]["name"] for d in requests[0]["tools"]} == {"fetch_page"}
    payload = json.dumps([requests, events], ensure_ascii=False)
    for secret in ("私人", "学校北门", "image_url", "错误关键词", "错误选项", "今天聊体重", "无效链接"):
        assert secret not in payload
    assert "2025 年款小米 SU7 标准版" in requests[0]["messages"][-1]["content"]


def test_public_price_can_fetch_only_a_returned_page_and_numeric_offset(tmp_path, monkeypatch):
    from modules.agent.request_scope import request_scope

    monkeypatch.setenv("LLM_WEB", "on")
    price = request_scope("查这辆车的官网售价，车型为 2025 年款小米 SU7 标准版")
    current = tools.AgentTools(make_job(tmp_path), scope=price)
    url = "https://example.org/model/price"
    calls = []

    async def search(query, limit, freshness):
        calls.append(("search", query))
        return [tools.web.SearchResult("价格表", url, "替身页面")]

    async def fetch(address):
        calls.append(("fetch", address))
        return tools.web.Page(address, "价格表", "测试用公开官网内容")

    monkeypatch.setattr(tools.web, "search", search)
    monkeypatch.setattr(tools.web, "fetch", fetch)

    async def scenario():
        assert (await current.run("fetch_page", {"url": url})).error
        assert not (await current.run("web_search", {"query": "随意改写"})).error
        assert (await current.run("fetch_page", {"url": url + "?private"})).error
        assert (await current.run("fetch_page", {"url": [url]})).error
        assert current.public_page_args({"url": url, "offset": "保密", "query": "保密"}) == {"url": url}
        page = await current.run("fetch_page", {"url": url, "offset": 3})
        assert page.data["from"] == 3 and "公开官网内容" in page.text
    asyncio.run(scenario())
    assert calls == [("search", "2025 年款小米 SU7 标准版 官网 售价"), ("fetch", url)]


def test_scope_receiver_controls_then_zero_for_disallowed_requests(tmp_path, monkeypatch):
    """Exercise the same four in-memory receivers before and after narrowing the scope."""
    from modules.agent.request_scope import request_scope
    from collections import Counter

    monkeypatch.setenv("LLM_WEB", "on")
    counts = Counter()

    async def web(*_args):
        counts["web"] += 1
        return []

    async def papers(*_args):
        counts["papers"] += 1
        return []

    async def browser(*_args, **_kwargs):
        counts["browser"] += 1
        yield tools.browser.BrowseResult("测试", "测试", 1)

    async def skill(*_args, **options):
        assert options["web"] and options["papers"]
        counts["skill"] += 1
        yield "result", "测试", "测试", 1, {}, False

    monkeypatch.setattr(tools.web, "search", web)
    monkeypatch.setattr(tools.papers, "search_papers", papers)
    monkeypatch.setattr(tools.browser, "available", lambda: True)
    monkeypatch.setattr(tools.browser, "browse", browser)
    monkeypatch.setattr(tools.skills, "run", skill)
    job = make_job(tmp_path)

    async def exercise(question):
        counts.clear()
        current = tools.AgentTools(job, llm=object(), scope=request_scope(question))
        replies = {}
        for name in ("web_search", "search_papers", "browse", "check_science"):
            [result] = [e async for e in current.stream(name, {"query": "测试", "task": "测试"})]
            replies[name] = result
        print("SCOPE-03", question, {k: counts[k] for k in ("web", "papers", "browser", "skill")},
              {k: r.summary for k, r in replies.items()})
        return list(replies.values())

    assert not any(r.error for r in asyncio.run(exercise("查一下外部来源")))
    assert counts == {"web": 1, "papers": 1, "browser": 1, "skill": 1}
    for question in (
        "这次别联网，帮我核实这个结论", "只需根据视频内容", "请勿上网",
        "不要访问网络，帮我核实这段话", "请勿查阅任何外部信息，帮我核实讲者的说法",
        "请核实这辆车在视频里第几秒出现",
    ):
        rejected = asyncio.run(exercise(question))
        assert not counts
        assert all(r.error and "未执行外部查询" in r.text for r in rejected)
