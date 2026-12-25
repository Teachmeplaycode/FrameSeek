"""Selected composer tasks are metadata, never text the user is made to appear to have typed."""
import asyncio

import pytest
from fastapi.testclient import TestClient

from modules.export import build_markdown, build_print_html
from modules.store import SessionStore
from tests.recognition.test_screentext import make_job


@pytest.fixture
def api(tmp_path, monkeypatch):
    import app
    store = SessionStore(tmp_path / 'sessions.sqlite3')
    job = make_job(tmp_path / 'jobs' / 'command-job')
    job.id = 'command-job'
    store.create(job, 'test')
    seen, charged = [], []
    async def run(job, client, question, **options):
        seen.append({'question': question, **options})
        yield {'type': 'assistant.message.delta', 'delta': '回答正文'}
        yield {'type': 'run.completed', 'steps': 1, 'elapsed_ms': 1, 'model': 'test', 'usage': {}}
    async def evidence(events, job, question):
        async for event in events:
            yield event
    monkeypatch.setattr(app, 'store', store)
    monkeypatch.setattr(app, 'DATA_DIR', tmp_path / 'jobs')
    monkeypatch.setattr(app, 'find_job', lambda _: job)
    monkeypatch.setattr(app, 'mine', lambda _: True)
    monkeypatch.setattr(app, 'get_llm', lambda: object())
    monkeypatch.setattr(app, 'get_decider', lambda: None)
    monkeypatch.setattr(app, 'run_agent', run)
    monkeypatch.setattr(app, 'with_evidence', evidence)
    monkeypatch.setattr(app.member_service, 'charge', charged.append)
    client = TestClient(app.app)
    yield client, store, job, seen, charged
    client.close()
    store.close()


def test_command_executes_canonical_instruction_but_saves_only_user_text(api):
    client, store, job, seen, charged = api
    response = client.post('/api/agent/runs', json={'video_id': job.id, 'command': '核实',
        'question': '只核实罗尔定理的证明', 'web': False, 'papers': True})
    assert response.status_code == 200
    assert '查资料' in seen[0]['question'] and '只核实罗尔定理的证明' in seen[0]['question']
    assert seen[0]['command'] == '核实'
    question = store.messages(job.id)[0]
    assert question['content'] == '只核实罗尔定理的证明'
    assert question['command'] == '核实' and question['web'] is False and question['papers'] is True
    assert charged == ['questions']
    assert store.history(job.id)[0]['content'] == seen[0]['question']


def test_a_task_without_user_supplement_is_valid_and_stays_distinct_in_history(api):
    client, store, job, seen, _ = api
    assert client.post('/api/agent/runs', json={'video_id': job.id, 'command': '总结', 'question': ''}).status_code == 200
    assert seen[0]['question'].startswith('总结这个视频')
    saved = store.messages(job.id)[0]
    assert saved['content'] == '' and saved['command'] == '总结'
    assert store.history(job.id)[0]['content'] == seen[0]['question']


@pytest.mark.parametrize('command', ['unknown', '', 'skill.factcheck', 12])
def test_unknown_command_is_rejected_before_charging_or_writing(api, command):
    client, store, job, seen, charged = api
    assert client.post('/api/agent/runs', json={'video_id': job.id, 'command': command, 'question': '用户文字'}).status_code == 422
    assert not seen and not charged and not store.messages(job.id)


def test_legacy_question_is_unchanged_and_does_not_pass_a_new_keyword(api):
    client, store, job, seen, _ = api
    assert client.post('/api/agent/runs', json={'video_id': job.id, 'question': '自己输入的普通问题'}).status_code == 200
    assert seen[0]['question'] == '自己输入的普通问题' and 'command' not in seen[0]
    assert store.messages(job.id)[0]['content'] == '自己输入的普通问题'


def test_stage_observations_replay_but_do_not_replace_the_saved_answer(api, monkeypatch):
    import app
    client, store, job, _, _ = api

    async def answer(*args, **kwargs):
        for delta in ("阶段", "发现"):
            yield {"type": "assistant.observation.delta", "id": "read-1", "title": "首批发现", "delta": delta}
        yield {"type": "assistant.observation.completed", "id": "read-1", "status": "done"}
        yield {"type": "assistant.message.delta", "delta": "最后汇总"}
        yield {"type": "run.completed", "steps": 2, "elapsed_ms": 1, "model": "test", "usage": {}}

    monkeypatch.setattr(app, "run_agent", answer)
    response = client.post("/api/agent/runs", json={"video_id": job.id, "question": "拆解工作流"})
    assert response.status_code == 200
    assert response.text.index("assistant.observation.delta") < response.text.index("assistant.message.delta")
    saved = store.messages(job.id)[1]
    assert saved["content"] == "最后汇总"
    assert saved["events"][0]["delta"] == "阶段发现"
    assert store.history(job.id)[1]["content"] == "最后汇总"


@pytest.mark.parametrize('command, question', [('细看', '看01:00 到 01:05的动作'), ('慢放', '12秒到13秒'), ('慢放', '01:00 到 01:05')])
def test_user_time_does_not_keep_a_conflicting_default(command, question):
    from modules.agent.commands import compose_question
    effective = compose_question(command, question)
    assert question in effective
    assert '00:00' not in effective and '00:02' not in effective and '00:30' not in effective


def test_default_time_and_summary_plan_are_preserved():
    from modules.agent.commands import compose_question
    from modules.agent.response_plan import is_summary
    assert '00:00 到 00:30' in compose_question('细看', '')
    assert '00:00 到 00:02' in compose_question('慢放', '')
    assert is_summary(compose_question('总结', '关注几个核心概念'))
    assert compose_question(None, '  原样文字  ') == '  原样文字  '


def test_exports_label_the_task_without_inserting_template_as_user_text(api, tmp_path):
    client, store, job, _, _ = api
    client.post('/api/agent/runs', json={'video_id': job.id, 'command': '核实', 'question': '我的补充'})
    client.post('/api/agent/runs', json={'video_id': job.id, 'command': '总结', 'question': ''})
    messages = store.messages(job.id)
    md, _ = build_markdown(job.video.public(), '', messages, [], job.id, tmp_path)
    html = build_print_html(job.video.public(), '', messages, [], job.id, 'https://example.test')
    for content in (md, html):
        assert '任务：' in content and '/核实' in content and '/总结' in content and '我的补充' in content
        assert '核实视频里的主要说法是否正确' not in content


def test_gif_studio_preserves_command_metadata_without_a_template(api):
    client, store, job, _, _ = api
    response = client.post(f'/api/link-jobs/{job.id}/studio', json={'text': '', 'command': 'GIF', 'start': 1, 'end': 3})
    assert response.status_code == 200
    card = store.messages(job.id)[0]
    assert card['manual'] == 'clip' and card['request'] == '' and card['command'] == 'GIF'


@pytest.mark.parametrize('command,tool', [('科普核查','skill.factcheck')])
def test_explicit_skill_selection_is_not_taken_over_by_summary_words(tmp_path, monkeypatch, command, tool):
    from modules.agent.commands import compose_question
    from modules.agent import run
    from modules.agent.tools import ToolResult
    from tests.agent.test_tools import make_job as tool_job
    monkeypatch.setenv('INTENT_LLM_FALLBACK', 'off')
    monkeypatch.setattr(run.experience, 'kinds', lambda: [])
    async def classifier(*args, **kwargs):
        raise AssertionError('explicit skill selection should not be reclassified')
    async def stream(self, name, params):
        yield ToolResult('已完成核查', '核查完毕', data={'skill': tool.split('.')[-1]}, count=1)
    monkeypatch.setattr(run.intent, 'classify', classifier)
    monkeypatch.setattr(run.AgentTools, 'stream', stream)
    class Client:
        config = type('Config', (), {'model': 'test'})()
        async def stream(self, messages, usage, **kwargs):
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, 'stop'
            yield '核查结论。'
    async def go():
        return [event async for event in run.run_agent(tool_job(tmp_path), Client(), compose_question(command, '总结结论'), command=command)]
    events = asyncio.run(go())
    assert any(event.get('tool_name') == tool for event in events)


def test_selected_generic_verification_requires_research_without_running_health_skill(tmp_path, monkeypatch):
    from modules.agent.commands import compose_question
    from modules.agent import run
    from modules.agent.tools import ToolResult
    from modules.llm import ToolCall
    from tests.agent.test_tools import make_job as tool_job
    monkeypatch.setenv('LLM_WEB', 'on')
    monkeypatch.setattr(run.experience, 'kinds', lambda: [])
    async def no_classifier(*args, **kwargs):
        raise AssertionError('selected verification must not be reclassified or have research voted away')
    monkeypatch.setattr(run.intent, 'classify', no_classifier)
    monkeypatch.setattr(run, 'research_wanted', no_classifier)
    async def stream(self, name, params):
        assert name == 'web_search'
        yield ToolResult('已核实数学定理', '有来源', count=1)
    monkeypatch.setattr(run.AgentTools, 'stream', stream)
    class Client:
        config = type('Config', (), {'model': 'test'})()
        calls = 0
        async def stream(self, messages, usage, **kwargs):
            self.calls += 1
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, 'stop'
            if self.calls == 1:
                yield '未经核实不应直接发出的断言'
            elif self.calls == 2:
                usage.tool_calls = [ToolCall('lookup', 'web_search', {'query': '罗尔定理'})]
                usage.finish_reason = 'tool_calls'
                return
            else:
                yield '已查资料后的回答'
    async def go():
        return [e async for e in run.run_agent(tool_job(tmp_path), Client(), compose_question('核实', '罗尔定理'), command='核实')]
    events = asyncio.run(go())
    assert any(e.get('tool_name') == 'web.search' for e in events)
    assert not any(str(e.get('tool_name', '')).startswith('skill.') for e in events)
    assert ''.join(e['delta'] for e in events if e['type'] == 'assistant.message.delta') == '已查资料后的回答'


def test_look_closer_uses_the_users_seconds_for_automatic_frame_reading():
    from modules.agent.commands import compose_question
    from modules.agent.run import asked_ranges
    assert asked_ranges(compose_question('细看', '12秒到13秒的动作')) == [('00:12', '00:13')]


@pytest.mark.parametrize('command, supplement', [('时间线', '骗局出现的时间点'), ('论文', '总结这个主题的研究')])
def test_other_selected_tasks_do_not_become_unrequested_whole_video_skills(tmp_path, monkeypatch, command, supplement):
    from modules.agent import run
    from modules.agent.commands import compose_question
    from tests.agent.test_tools import make_job as tool_job
    monkeypatch.setenv('LLM_TOOLS', 'off')
    monkeypatch.setattr(run.experience, 'kinds', lambda: [])
    async def no_classifier(*args, **kwargs):
        raise AssertionError('selected task should define the route')
    monkeypatch.setattr(run.intent, 'classify', no_classifier)
    class Client:
        config = type('Config', (), {'model': 'test'})()
        async def stream(self, messages, usage, **kwargs):
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, 'stop'
            yield '回答正文'
    async def go():
        return [e async for e in run.run_agent(tool_job(tmp_path), Client(), compose_question(command, supplement), command=command)]
    events = asyncio.run(go())
    route = next(e for e in events if e['type'] == 'tool_call.output' and e['call_id'] == 'route')
    assert route['data']['kind'] == 'content'
    assert not any(str(e.get('tool_name', '')).startswith('skill.') for e in events)


def test_session_list_can_name_a_task_without_claiming_the_template_is_user_text(api):
    client, store, job, _, _ = api
    client.post('/api/agent/runs', json={'video_id': job.id, 'command': '总结', 'question': ''})
    assert store.messages(job.id)[0]['content'] == ''
    assert store.list()[0]['last_question'] == '/总结'


@pytest.mark.parametrize('seconds, clock', [('3600', '1:00:00'), ('7200', '2:00:00')])
def test_seconds_normalization_keeps_long_course_times(seconds, clock):
    from modules.agent.commands import compose_question
    from modules.agent.run import asked_ranges
    effective = compose_question('细看', f'{seconds}秒到{int(seconds)+5}秒')
    assert asked_ranges(effective)[0][0] == clock


def test_single_seconds_point_is_ready_for_automatic_frame_reading():
    from modules.agent.commands import compose_question
    from modules.agent.run import asked_ranges
    ranges = asked_ranges(compose_question('细看', '看100秒的按钮'))
    assert [(float(a), float(b)) for a, b in ranges] == [(90, 110)]
    # The entire expression denotes 100 seconds, never a second point at 40.
    compound = asked_ranges(compose_question('细看', '看1分40秒的按钮'))
    assert [(float(a), float(b)) for a, b in compound] == [(90, 110)]


@pytest.mark.parametrize('text, start, end', [
    ('一分零八秒时画面右下角有点小，把那一块放大给我看。', 68, None),
    ('看1分40秒的按钮', 100, None),
    ('第 50 秒到第 54 秒', 50, 54),
    ('四分之一倍速播放 01:15 至 01:21', 75, 81),
    ('第六十八秒', 68, None),
    ('第 一 分 零八 秒 至 第 １ 分 １２．５ 秒', 68, 72.5),
    ('０１：０８．５ ～ ０１：１２', 68.5, 72),
    ('第５０至第５４秒', 50, 54),
    ('从 00:58 到 一分零二秒', 58, 62),
    ('两分钟到两分三十秒', 120, 150),
    ('一小时零二分三秒', 3723, None),
    ('一百零八秒到一百一十秒', 108, 110),
    ('第 十二点五 秒', 12.5, None),
    ('看 １分 ０８ 秒 - １分 １０ 秒', 68, 70),
    ('放大时间：１分０８秒', 68, None),
    ('指定范围:０１：１５－０１：２１', 75, 81),
    ('０１：１５－０１：２１', 75, 81),
    ('第十一秒到第十七秒', 11, 17),
    ('第零秒', 0, None),
])
def test_explicit_video_time_has_one_consistent_target(text, start, end):
    from modules.agent.commands import compose_question
    from modules.agent.run import asked_ranges, slowmo_ranges
    from modules.agent.tools import parse_time

    for command, reader, window in [('细看', asked_ranges, 10), ('慢放', slowmo_ranges, 1)]:
        effective = compose_question(command, text)
        targets = [(parse_time(a), parse_time(b)) for a, b in reader(effective)]
        expected = (start, end) if end is not None else (max(0, start - window), start + window)
        assert targets == [expected], (command, effective)


@pytest.mark.parametrize('text', ['给我看一份报告', '画面一分为二', '用四分之一倍速播放', '剪成三分之一的尺寸'])
def test_time_non_temporal_words_do_not_override_the_default(text):
    from modules.agent.commands import compose_question
    assert '00:00 到 00:30' in compose_question('细看', text)
    assert '00:00 到 00:02' in compose_question('慢放', text)


@pytest.mark.parametrize('text', ['一分六十秒', '1分75秒', '第 -4 秒', '－５秒', '00:75', '00:00:62',
                                  '１：６０', '第54秒到第50秒', '10秒到10秒', '1分40秒到0分95秒',
                                  '十十秒', '100小时', pytest.param('9' * 400 + '秒', id='overflow')])
def test_invalid_video_time_cannot_trigger_an_unrelated_sample(text):
    from modules.agent.commands import compose_question
    from modules.agent.run import asked_ranges, slowmo_ranges
    for key in ('细看', '慢放'):
        effective = compose_question(key, text)
        assert not asked_ranges(effective) and not slowmo_ranges(effective), effective


def test_compound_time_reaches_real_frame_selection_without_rewriting_history(api, tmp_path, monkeypatch):
    from contextlib import aclosing
    from types import SimpleNamespace
    from modules.agent import run
    from modules.agent.tools import AgentTools
    from tests.agent.test_tools import grabber, make_job as video_job

    client, store, job, seen, _ = api
    text = '一分零八秒时画面右下角有点小，把那一块放大给我看。'
    response = client.post('/api/agent/runs', json={'video_id': job.id, 'question': text, 'command': '细看'})
    assert response.status_code == 200
    assert store.messages(job.id)[0]['content'] == text
    assert len(seen) == 1
    effective = seen[0]['question']
    assert store.history(job.id)[0]['content'] == effective
    grab = grabber({'https://v'})
    monkeypatch.setattr(run, 'AgentTools', lambda job, **kw: AgentTools(job, grab=grab, **kw))
    model = SimpleNamespace(config=SimpleNamespace(model='test', tools_supported=True))

    async def prelook():
        async with aclosing(run.run_agent(video_job(tmp_path), model, effective, command='细看')) as events:
            async for event in events:
                if event['type'] == 'tool_call.output' and event['call_id'] == 'zoom0':
                    return event['data']

    result = asyncio.run(prelook())
    assert (result['start'], result['end']) == (58, 78)
    assert result['secs'] == [59.67, 63, 66.33, 69.67, 73, 76.33]
    assert sorted(t for _, t in grab.calls) == result['secs']


def test_process_task_adapts_to_a_pv_without_classifying_it_as_software(tmp_path, monkeypatch):
    from modules.agent import run
    from modules.agent.commands import compose_question
    from tests.agent.test_tools import make_job as tool_job
    monkeypatch.setenv('LLM_TOOLS', 'off')
    monkeypatch.setattr(run.experience, 'kinds', lambda: [])
    async def no_classifier(*args, **kwargs):
        raise AssertionError('explicit process task must not add a classification call')
    monkeypatch.setattr(run.intent, 'classify', no_classifier)
    seen = []
    class Client:
        config = type('Config', (), {'model': 'test'})()
        async def stream(self, messages, usage, **kwargs):
            seen.append(messages)
            usage.prompt_tokens, usage.completion_tokens, usage.finish_reason = 100, 10, 'stop'
            yield '开场远景建立空间，随后切到人物近景。'
    job = tool_job(tmp_path)
    job.video.title = '游戏 PV'
    async def go():
        return [e async for e in run.run_agent(job, Client(), compose_question('卡点', '关注开场分镜'), command='卡点')]
    events = asyncio.run(go())
    assert len(seen) == 1 and events[-1]['type'] == 'run.completed'
    guide = seen[0][-1]['content']
    assert '影视、PV' in guide and '景别、构图、运镜' in guide
    effective = compose_question('卡点', '关注开场分镜')
    assert '影视讲镜头' in effective and '点了哪个按钮' not in effective


def test_video_quiz_uses_current_source_and_replays_a_small_durable_result(api, monkeypatch):
    import json
    from uuid import uuid4
    import app
    from modules.agent.recovery import AgentRuns
    from tests.study.test_study_questions import FakeModel, generated, sequence

    _, store, job, ordinary_calls, _ = api
    model = FakeModel(None)
    prompts = sequence(monkeypatch, model, [
        {"tool": "read_evidence", "refs": ["E1"]},
        {"tool": "write_questions", "focus": "检查先消元后回代的顺序"}, generated(1),
    ])
    monkeypatch.setattr(app, "agent_runs", AgentRuns())
    monkeypatch.setattr(app, "get_llm", lambda: model)
    monkeypatch.setattr(app, "vision_enabled", lambda: False)
    monkeypatch.setattr(app.visitors, "enabled", lambda: False)
    job.transcript.segments[0].text = "先消元后回代"
    store.add_message(job.id, "assistant", "把解代回原式")
    # FastAPI's TestClient can exercise the loopback + origin checks as a local client.
    with TestClient(app.app, base_url="http://localhost", client=("127.0.0.1", 12345)) as client:
        request_id = str(uuid4())
        body = {"video_id": job.id, "question": "出一道选择题", "command": "出题",
                "question_count": 1, "request_id": request_id}
        response = client.post("/api/agent/runs", json=body)
        events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
        assert events[-1]["type"] == "run.completed", events
        assert any(e["type"] == "tool_call.output" and "素材" in e["stdout"] for e in events)
        assert any(e["type"] == "assistant.observation.delta" and "先消元" in e["delta"] for e in events)
        card = next(e for e in events if e["type"] == "study.quiz")
        assert "questions" not in card and card["count"] == 1
        saved = client.get(card["url"])
        assert saved.status_code == 200 and saved.json()["questions"][0]["stem"] == card["preview"][0]
        assert "先消元后回代" in saved.json()["text"] and "把解代回原式" in saved.json()["text"]
        assert client.get(card["url"], headers={"Origin": "https://example.org"}).status_code == 403
        replay = client.get(f"/api/agent/runs/{request_id}/events")
        assert card["url"] in replay.text
        assert card["url"] in client.post("/api/agent/runs", json=body).text
        assert client.get(card["url"].rsplit("/", 1)[0] + "/" + str(uuid4())).status_code == 404
        assert store.messages(job.id)[-2]["question_count"] == 1
        assert any(e.get("url") == card["url"] for e in store.messages(job.id)[-1]["events"])
        assert len(prompts) == 3 and not ordinary_calls


def test_video_quiz_enforces_study_access_before_starting(api, monkeypatch):
    import app
    client, store, job, calls, charged = api
    body = {"video_id": job.id, "question": "", "command": "出题"}
    assert client.post("/api/agent/runs", json=body).status_code == 403
    with TestClient(app.app, base_url="http://localhost", client=("127.0.0.1", 12345)) as local:
        monkeypatch.setattr(app.visitors, "enabled", lambda: False)
        assert local.post("/api/agent/runs", json={**body, "question_count": 31}).status_code == 422
        assert local.post("/api/agent/runs", json={**body, "scope": {"type": "frames", "frames": [0]}}).status_code == 422
        assert local.post("/api/agent/runs", json=body, headers={"Origin": "https://example.org"}).status_code == 403
        assert not calls and not charged and not store.messages(job.id)


def test_parallel_tools_announce_only_dispatched_work_and_cancel_before_the_next_batch(tmp_path, monkeypatch):
    from contextlib import aclosing

    from modules.agent import run
    from modules.agent.commands import compose_question
    from modules.agent.tools import ToolResult
    from modules.llm import ToolCall
    from tests.agent.test_tools import make_job as tool_job

    monkeypatch.setenv("LLM_WEB", "on")
    monkeypatch.setattr(run.experience, "kinds", lambda: [])
    launched = []

    async def search(self, name, params):
        launched.append(params["query"])
        await asyncio.sleep(0)
        return ToolResult("fixture", "fixture", count=1)

    monkeypatch.setattr(run.AgentTools, "run", search)

    class Client:
        config = type("Config", (), {"model": "test"})()
        calls = 0

        async def stream(self, messages, usage, **kwargs):
            self.calls += 1
            if self.calls == 1:
                usage.tool_calls = [ToolCall("q" + str(i), "web_search", {"query": str(i)}) for i in range(4)]
                usage.finish_reason = "tool_calls"
                return
            usage.finish_reason = "stop"
            yield "结论"

    job = tool_job(tmp_path)

    async def observe(stop):
        active, peaks = set(), []
        async with aclosing(run.run_agent(job, Client(), compose_question("核实", "罗尔定理"), command="核实")) as events:
            async for event in events:
                if event.get("tool_name") == "web.search":
                    active.add(event["call_id"])
                    peaks.append(len(active))
                if event["type"] == "tool_call.completed" and event["call_id"] in active:
                    active.remove(event["call_id"])
                    if stop:
                        break
        return peaks

    assert max(asyncio.run(observe(True))) == 2
    assert launched == ["0", "1"]
    launched.clear()
    assert max(asyncio.run(observe(False))) == 2
    assert launched == ["0", "1", "2", "3"]


@pytest.mark.parametrize('handles', [
    ['abcdef012345'],
    ['invalid-handle'],
    ['aa1122334455', 'abcdef012345'],
    ['abcdef012345', 'aa1122334455'],
    ['aa1122334455'] * 5,
])
def test_unresolved_attachments_are_not_silently_dropped_or_charged(api, monkeypatch, handles):
    import app

    client, store, job, seen, charged = api
    monkeypatch.setattr(app, 'vision_enabled', lambda: True)
    folder = app.DATA_DIR / job.id / 'attachments'
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'aa1122334455.jpg').write_bytes(b'fixture')
    response = client.post('/api/agent/runs', json={
        'video_id': job.id, 'question': '截图中的这辆车在第几秒出现？', 'images': handles,
    })
    assert 'not_available' in response.text and 'run.completed' not in response.text
    assert not seen and not charged and not store.messages(job.id)


def test_ordinary_attachments_require_ownership_and_keep_the_order(api, monkeypatch):
    import app

    client, store, job, seen, charged = api
    monkeypatch.setattr(app, 'vision_enabled', lambda: True)
    folder = app.DATA_DIR / job.id / 'attachments'
    folder.mkdir(parents=True, exist_ok=True)
    handles = ['ee1122334455', 'aa1122334455']
    paths = [folder / (handle + '.jpg') for handle in handles]
    for path in paths:
        path.write_bytes(b'fixture')
    body = {'video_id': job.id, 'question': '比较两张图', 'images': handles}
    monkeypatch.setattr(app, 'mine', lambda _: False)
    assert 'not_available' in client.post('/api/agent/runs', json=body).text
    assert not seen and not charged and not store.messages(job.id)
    monkeypatch.setattr(app, 'mine', lambda _: True)
    assert 'run.completed' in client.post('/api/agent/runs', json=body).text
    assert charged == ['questions'] and seen[0]['images'] == paths
    assert [image['id'] for image in store.messages(job.id)[0]['images']] == handles
