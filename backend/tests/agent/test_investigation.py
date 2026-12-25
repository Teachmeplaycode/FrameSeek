"""Drive the public agent API with an isolated movie and an OpenAI-compatible test endpoint."""
import json
import subprocess
from types import SimpleNamespace

import cv2
import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.llm.client import ChatClient, LLMConfig
from modules.store import SessionStore
from modules.video_source import ResolvedVideo, Stream


@pytest.fixture
def movie(tmp_path, monkeypatch):
    import app
    root = tmp_path / 'jobs' / 'plan'
    root.mkdir(parents=True)
    path = root / 'source.mp4'
    images = [np.full((180, 320, 3), (80, 100, i * 20), np.uint8) for i in range(10)]
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgr24',
                    '-s', '320x180', '-r', '1', '-i', '-', '-pix_fmt', 'yuv420p', str(path)],
                   input=np.stack(images).tobytes(), check=True)
    video = ResolvedVideo('local', 'plan', '', '变化', 10, [Stream(str(path), {}, 'local-file')])
    job = FrameJob('plan', video, None, root, count=5)
    for slot in job.slots:
        slot.status = 'ok'
        assert cv2.imwrite(str(job.frame_path(slot.index)), images[int(slot.time)])
    store = SessionStore(tmp_path / 'sessions.sqlite3')
    store.create(job, 'test')
    monkeypatch.setattr(app, 'store', store)
    monkeypatch.setattr(app, 'agent_runs', type(app.agent_runs)())
    monkeypatch.setattr(app, 'DATA_DIR', tmp_path / 'jobs')
    monkeypatch.setitem(app.jobs, job.id, job)
    calls, replies, charges = [], [], []
    def api(request):
        assert request.url.path == '/v1/chat/completions'
        data = json.loads(request.content)
        calls.append(data)
        reply = replies.pop(0)
        text = reply(data) if callable(reply) else reply
        chunk = {'choices': [{'delta': {'content': json.dumps(text, ensure_ascii=False)}, 'finish_reason': 'stop'}],
                 'usage': {'prompt_tokens': 10, 'completion_tokens': 5}}
        return httpx.Response(200, text='data: ' + json.dumps(chunk) + '\n\ndata: [DONE]\n\n')
    llm = ChatClient(LLMConfig('http://model.invalid/v1', 'test', ''), transport=httpx.MockTransport(api))
    monkeypatch.setattr(app.member_service, 'charge', charges.append)
    monkeypatch.setattr(app, 'get_task_llm', lambda *a: llm)
    monkeypatch.setattr(app, 'vision_enabled', lambda: True)
    client = TestClient(app.app)
    try:
        yield SimpleNamespace(job=job, calls=calls, replies=replies, charges=charges, client=client, store=store)
    finally:
        client.close()
        store.close()


def request(**fields):
    return dict(video_id='plan', question='找出红箱子最后一次出现，看看之后发生了什么，整理时间线并把关键片段剪出来',
                web=False, papers=False, investigation={'order': 'last', 'context': 'after', 'clip': 'mp4'}) | fields


def ask(movie, **fields):
    response = movie.client.post('/api/agent/runs', json=request(**fields))
    assert response.status_code == 200, response.text
    return [json.loads(s[6:]) for s in response.text.splitlines() if s.startswith('data: ')]


def test_model_chooses_visual_search_and_rechecks_the_last_candidate_before_clipping(movie):
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual', 'keywords': ['红箱子']},
        {'hits': [1, 4], 'uncertain': [], 'next': 'verify'},
        {'observations': [{'id': 1, 'match': True, 'note': '红箱子放在桌上'},
                          {'id': 2, 'match': False, 'note': '桌面空了'}]},
    ])
    events = ask(movie)
    assert events[-1]['type'] == 'run.completed', events[-1]
    result = next(e for e in events if e['type'] == 'investigation.result')
    assert result['anchor'] == 7
    assert result['range'][0] < 7 < result['range'][1] <= 10
    assert result['timeline'][-1]['note'] == '桌面空了'
    assert result['timeline'][-1]['time'] > 7
    assert any(e.get('current') == 'verify' for e in events)
    assert movie.charges == ['questions']
    assert events[-1]['usage']['prompt'] == 30 and events[-1]['usage']['completion'] == 15
    assert all(not c.get('tools') for c in movie.calls)


def test_uncertain_lead_changes_the_next_search_and_false_positives_never_become_clips(movie):
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'},
        {'hits': [], 'uncertain': [2], 'next': 'neighbors'},
        {'hits': [1], 'uncertain': [], 'next': 'verify'},
        {'observations': [{'id': 1, 'match': False, 'note': '只有红色反光'}]},
    ])
    events = ask(movie)
    assert any(e.get('current') == 'review' and e.get('reason') == 'uncertain' for e in events)
    result = next(e for e in events if e['type'] == 'investigation.result')
    assert not result['range'] and not result['candidates']
    # On this 1 fps source the two genuine neighbours are 2 and 4 seconds.
    assert {2, 4} <= set(result['checked']) and all(float(t).is_integer() for t in result['checked'])
    assert '复看' in ''.join(result['warnings'])
    assert events[-1]['type'] == 'run.completed' and len(movie.calls) == 4


def test_spoken_query_uses_literal_evidence_in_the_selection_not_a_visual_guess(movie):
    movie.job.transcript = SimpleNamespace(status="done", segments=[
        SimpleNamespace(start=t, end=t+.5, text=text) for t, text in
        [(1, '红箱子'), (3, '介绍红箱子'), (4, '把它放在桌上'), (9, '搬走红箱子')]])
    movie.replies.append({'target': '红箱子', 'method': 'speech', 'keywords': ['红箱子']})
    events = ask(movie, question="找出最后一次提到红箱子的位置，整理之后的内容和时间线",
                 investigation={'start': 2, 'end': 6, 'order': 'last', 'context': 'after'})
    assert events[-1]['type'] == 'run.completed'
    result = next(e for e in events if e['type'] == 'investigation.result')
    assert result['anchor'] == 3 and [r['time'] for r in result['timeline']] == [3, 4]
    assert result['timeline'][1]['note'] == '把它放在桌上'
    assert result['channel'] == 'speech' and not result['format']
    assert len(movie.calls) == 1


def result_of(events):
    assert events[-1]['type'] == 'run.completed', events[-1]
    return next(e for e in events if e['type'] == 'investigation.result')


def test_rejected_latest_candidate_replans_to_check_an_earlier_one(movie):
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'},
        {'hits': [1, 4], 'next': 'verify'},
        {'observations': [{'id': 1, 'match': False, 'note': '只是桌面反光'}]},
        {'observations': [{'id': 1, 'match': True, 'note': '左侧有红箱子'},
                          {'id': 2, 'match': False, 'note': '桌上没有箱子'}]},
    ])
    events = ask(movie)
    assert any(e.get('current') == 'alternate' for e in events)
    report = result_of(events)
    assert report['anchor'] == 1 and report['range'][1] < 7
    assert [p['time'] for p in report['candidates']] == [1]
    assert len(movie.calls) == 4


def test_multiple_distinct_visual_hints_are_checked_and_not_silently_cut(movie):
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'},
        {'hits': [1, 4, 5], 'next': 'verify'},
        {'observations': [{'id': 1, 'match': True, 'note': '箱子在左边'},
                          {'id': 2, 'match': True, 'note': '箱子在中间'}]},
    ])
    events = ask(movie, question='找出红箱子出现的所有片段，生成时间线并剪出来',
                 investigation={'order': 'all', 'clip': 'mp4'})
    report = result_of(events)
    assert [p['time'] for p in report['candidates']] == [1, 7]
    assert report['range'] is None and not any(e.get('current') == 'clip' for e in events)
    assert any(e.get('reason') == 'choose' for e in events)
    assert len(movie.calls) == 3


def test_speech_can_guide_sampling_but_cannot_fake_visual_evidence(movie):
    movie.job.transcript = SimpleNamespace(status='done', segments=[(4.1, 4.5, '提到了红箱子'), (8, 8.7, '箱子')])
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual', 'keywords': ['箱子']},
        {'hits': [], 'next': 'gaps'}, {'hits': [], 'next': 'verify'},
    ])
    events = ask(movie, investigation={'order': 'last', 'start': 1, 'end': 6, 'clip': 'mp4'})
    report = result_of(events)
    assert any(e.get('current') == 'clues' and e['reason'] == 'hints' for e in events)
    # The 4.30 s transcript hint seeks to the next real frame at second 5.
    clue = next(e['data'] for e in events if e.get('call_id') == 'clues' and e['type'] == 'tool_call.output')
    assert clue['sampled'] == [5] and 5 in report['checked'] and 4.3 not in report['checked']
    assert all(1 <= t < 6 for t in report['checked'])
    assert report['channel'] == 'visual' and not report['range'] and not report['timeline']


def test_original_quote_is_not_replaced_by_a_model_guess(movie):
    movie.job.transcript = SimpleNamespace(status='done', segments=[(2, 2.5, '红色包'), (5, 5.5, '红箱子')])
    movie.replies.append({'target': '红色包', 'method': 'visual'})
    report = result_of(ask(movie, question='找出最后一次说到“红箱子”的片段，整理时间线'))
    assert report['channel'] == 'speech' and report['anchor'] == 5
    assert len(movie.calls) == 1


@pytest.mark.parametrize('invalid', [
    {'hits': [6]}, {'hits': [1], 'uncertain': [1]}, {'hits': [1], 'timestamp': 700},
    {'hits': [1], 'action': 'download'}, {'hits': [True]},
])
def test_only_real_frame_ids_are_accepted(movie, invalid):
    movie.replies.extend([{'target': '红箱子', 'method': 'visual'}, invalid])
    events = ask(movie)
    assert events[-1]['type'] == 'run.error'
    assert not any(e.get('current') == 'clip' or e['type'] == 'investigation.result' for e in events)


@pytest.mark.parametrize('override', [
    {'web': True}, {'papers': True}, {'skip_match': True}, {'command': '总结'}, {'images': ['bad']},
    {'scope': {'type': 'frames', 'frames': [1]}}, {'investigation': {'start': 1, 'end': 1}},
    {'investigation': {'actions': ['upload']}}, {'review': {}},
])
def test_incompatible_plans_fail_before_billing_or_inference(movie, override):
    assert movie.client.post('/api/agent/runs', json=request(**override)).status_code == 422
    assert not movie.calls and not movie.charges and not movie.store.messages('plan')


def test_sparse_outlier_between_uniform_samples_is_shortlisted_but_not_treated_as_a_match(movie):
    from modules.frames.job import Slot
    movie.job.video.duration = 2400
    movie.job.slots = [Slot(i, (i + .5) * 37.5, "ok") for i in range(64)]
    for slot in movie.job.slots:
        img = np.full((90, 160, 3), 200, np.uint8)
        if slot.index == 59:
            img[50:75, 35:60] = (0, 0, 255)
        assert cv2.imwrite(str(movie.job.frame_path(slot.index)), img)
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'}, {'hits': [], 'next': 'gaps'}, {'hits': []},
    ])
    events = ask(movie)
    report = result_of(events)
    scan = next(e['data'] for e in events if e['type'] == 'tool_call.output' and e['call_id'] == 'scan')
    assert 2231.25 in scan['checked'] and len(scan['checked']) <= 12
    assert any(e.get('current') == 'shortlist' for e in events)
    assert not report['timeline'] and not report['range']
    assert len(report['checked']) <= 18 and report['gaps'][0][1] - report['gaps'][0][0] > 30


@pytest.mark.parametrize('scene', ['fixed', 'several', 'unstable', 'cut'])
def test_single_local_change_only_hints_at_position_and_cannot_confirm_the_target(movie, scene):
    for slot in movie.job.slots:
        tone = slot.index * 50 if scene == 'unstable' else 220
        image = np.full((180, 320, 3), tone, np.uint8)
        if slot.index in (1, 3):
            x = 32 if slot.index == 1 else 215
            image[54:126, x:x+60] = (30, 30, 180)
            if scene == 'several':
                image[40:112, 252-x:312-x] = (10, 10, 10)
            if scene == 'cut':
                image[:] = (20, 40, 60)
        assert cv2.imwrite(str(movie.job.frame_path(slot.index)), image)
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'}, {'hits': [2, 4]},
        {'observations': [{'id': 1, 'match': False, 'note': '红色反光'},
                          {'id': 2, 'match': False, 'note': '只有一张海报'}]},
    ])
    trace = ask(movie, investigation={'order': 'all', 'clip': 'mp4'})
    report = result_of(trace)
    verify = next(e['data'] for e in trace if e['type'] == 'tool_call.output' and e['call_id'] == 'verify')
    assert verify['location_hints'] == (2 if scene == 'fixed' else 0)
    labels = [item['text'] for item in movie.calls[-1]['messages'][-1]['content'] if item['type'] == 'text']
    if scene == 'fixed':
        assert '偏左' in labels[0] and '偏右' in labels[1]
    else:
        assert labels == ['画面编号 1', '画面编号 2']
    assert len(movie.calls) == 3 and not report['candidates'] and not report['range']


@pytest.mark.parametrize('rounds', [0, 1])
def test_low_budget_does_not_skip_verification_to_offer_a_clip(movie, monkeypatch, rounds):
    monkeypatch.setenv('LLM_MAX_TOOL_ROUNDS', str(rounds))
    movie.replies.append({'target': '红箱子', 'method': 'visual'})
    report = result_of(ask(movie))
    assert not report['range'] and not report['checked'] and len(movie.calls) <= rounds


def test_context_padding_and_all_exposed_times_stay_within_user_window(movie):
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'}, {'hits': [1]},
        {'observations': [{'id': 1, 'match': True, 'note': '左侧红箱子'},
                          {'id': 2, 'match': False, 'note': '空桌'}]},
    ])
    report = result_of(ask(movie, investigation={'start': 2.7, 'end': 4.8, 'order': 'first', 'clip': 'gif',
                                          'padding': 3, 'context': 'after'}))
    assert report['range'] == [2.7, 4.8]
    assert all(2.7 <= t < 4.8 for t in report['checked'])


def test_supplemental_video_frames_use_decoded_clocks_deduplicate_and_respect_end(movie):
    import asyncio
    from modules.agent.investigation import Investigation, Plan, read_frames
    # The fixture has one real frame per second. Both seeks return the frame at second 4.
    async def scenario():
        goal = Investigation(start=3, end=5)
        plan = Plan(goal, 3, 5, [])
        for _ in range(2):
            frames = await read_frames(plan, movie.job, [3.14, 3.55, 4.6])
            assert [p['time'] for p in frames] == [4]
            assert (movie.job.root / 'extra' / frames[0]['extra']).is_file()
            assert plan.missing == {4.6}
    asyncio.run(scenario())


def test_reconnect_replays_original_decisions_without_extra_model_calls_or_charges(movie):
    from uuid import uuid4
    key = str(uuid4())
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'}, {'hits': [4]},
        {'observations': [{'id': 1, 'match': True, 'note': '长椅右侧有红箱子'}]},
    ])
    events = ask(movie, request_id=key)
    report = result_of(events)
    offset = next(e['seq'] for e in events if e.get('current') == 'verify')
    replay = movie.client.get(f'/api/agent/runs/{key}/events?since={offset}')
    assert [json.loads(s[6:]) for s in replay.text.splitlines() if s.startswith('data: ')] == events[offset:]
    assert ask(movie, request_id=key) == events
    assert movie.client.post('/api/agent/runs?resume=true', json=request(request_id=key,
                            investigation={'order': 'first'})).status_code == 409
    stored = movie.store.messages('plan')
    assert len(stored) == 2 and stored[1]['status'] == 'done'
    assert next(e for e in stored[1]['events'] if e['type'] == 'investigation.result')['range'] == report['range']
    assert movie.charges == ['questions'] and len(movie.calls) == 3


def test_no_enabled_vision_and_no_concrete_target_do_not_start_scouting(movie, monkeypatch):
    import app
    monkeypatch.setattr(app, 'vision_enabled', lambda: False)
    movie.replies.append({'target': '红箱子', 'method': 'visual'})
    unavailable = result_of(ask(movie))
    assert '视觉模型' in ''.join(unavailable['warnings']) and not unavailable['range']
    monkeypatch.setattr(app, 'vision_enabled', lambda: True)
    movie.replies.append({'target': '猜出来的蓝色水壶', 'method': 'visual'})
    unknown = result_of(ask(movie, question='找出它第一次出现，给出时间线并剪辑'))
    assert not unknown['timeline'] and not unknown['range']
    assert '参考截图' in ''.join(unknown['warnings']) and len(movie.calls) == 2


def test_incomplete_or_cross_referencing_notes_never_supply_a_new_clock(movie):
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'}, {'hits': [4]},
        {'observations': [{'id': 1, 'match': True, 'note': '箱子在右边，位置与编号2一致。'},
                          {'id': 2, 'match': False, 'note': '空桌 99:59 [x](https://example.org)'}]},
    ])
    events = ask(movie)
    report = result_of(events)
    text = next(e['delta'] for e in events if e['type'] == 'assistant.message.delta')
    assert '箱子在右边' in text and '编号2' not in text
    assert '99:59' not in text and 'example.org' not in text
    assert report['partial'] and report['anchor'] == 7


def test_exact_screen_caption_works_on_text_only_model(movie, monkeypatch):
    import app
    monkeypatch.setattr(app, 'vision_enabled', lambda: False)
    movie.job.screentext = SimpleNamespace(status='done', segments=[(2, 3, '停机检修'), (8, 9, '继续运行')])
    movie.replies.append({'target': '停机检修', 'method': 'screen'})
    report = result_of(ask(movie, question='找出字幕里首次出现「停机检修」的位置，整理报告',
                           investigation={'order': 'first'}))
    assert report['anchor'] == 2 and report['channel'] == 'screen' and len(movie.calls) == 1


def test_literal_follow_up_searches_saved_source_without_a_second_model_or_charge(movie, monkeypatch):
    import app
    movie.job.transcript = SimpleNamespace(status='done', segments=[(1, 2, '回家'), (8, 9, '一起回家')])
    movie.replies.append({'target': '回家', 'method': 'speech'})
    last = result_of(ask(movie, question='找出最后一次说到“回家”的地方并整理时间线',
                         investigation={'order': 'last'}))
    assert last['anchor'] == 8
    monkeypatch.setattr(app, 'get_task_llm', lambda *a: pytest.fail('no model needed to re-read lines'))
    trace = ask(movie, question='第一次呢？', investigation={'order': 'first', 'prior': last['reference_id']})
    first = result_of(trace)
    assert first['anchor'] == 1 and first['channel'] == 'speech' and trace[-1]['model_free']
    assert len(movie.calls) == 1 and movie.charges == ['questions']


def test_long_timeline_discloses_summarized_candidates_and_preserves_both_ends(movie):
    movie.job.video.duration = 60
    movie.job.transcript = SimpleNamespace(status='done', segments=[(t, t+.5, '回家') for t in range(1, 60, 5)])
    movie.replies.append({'target': '回家', 'method': 'speech'})
    result = result_of(ask(movie, question='找出每次说到“回家”的地方，整理一份时间线，剪出片段',
                           investigation={'order': 'all', 'clip': 'mp4'}))
    assert result['range'] is None and len(result['candidates']) == 6
    assert result['timeline'][0]['time'] == 1 and result['timeline'][-1]['time'] == 56
    assert '12 组' in ''.join(result['warnings']) and '6 组' in ''.join(result['warnings'])


def test_stop_during_scout_cancels_inference_and_does_not_schedule_more_work(movie, monkeypatch):
    import asyncio
    from uuid import uuid4
    import app
    started, closed = asyncio.Event(), asyncio.Event()
    calls = []

    async def stream(*args, **kwargs):
        calls.append(len(calls))
        if len(calls) == 1:
            yield json.dumps({'target': '红箱子', 'method': 'visual'})
        else:
            try:
                started.set()
                await asyncio.Future()
            finally:
                closed.set()

    monkeypatch.setattr(app, 'get_task_llm', lambda *args: SimpleNamespace(stream=stream))

    async def scenario():
        key = str(uuid4())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app.app), base_url='http://testserver') as api:
            answer = asyncio.create_task(api.post('/api/agent/runs', json=request(request_id=key)))
            await asyncio.wait_for(started.wait(), 5)
            stopped = await api.post('/api/agent/runs/' + key + '/stop?pending=true')
            response = await asyncio.wait_for(answer, 3)
            assert stopped.json()['status'] == 'stopped' and 'stopped' in response.text
            assert closed.is_set() and len(calls) == 2
            saved = movie.store.messages('plan')[-1]
            assert saved['status'] == 'stopped'
            assert not any(e.get('current') in ('verify', 'clip', 'report') or e['type'] == 'investigation.result'
                           for e in saved['events'])

    asyncio.run(scenario())


def test_follow_up_uses_a_saved_target_and_actual_window_without_rewriting_the_question(movie):
    movie.replies.extend([
        {'target': '红箱子', 'method': 'visual'}, {'hits': [4]},
        {'observations': [{'id': 1, 'match': True, 'note': '长椅右侧有红箱子'}]},
    ])
    first = result_of(ask(movie))
    goal = {'order': 'first', 'start': 0, 'end': 4, 'context': 'none', 'prior': first['reference_id']}
    movie.replies.extend([{'hits': [1]}, {'observations': [{'id': 1, 'match': True, 'note': '左侧红箱子'}]}])
    trace = ask(movie, question='第一次呢？', investigation=goal)
    checked = result_of(trace)
    assert any(e.get('reason') == 'reuse' and e['target'] == '红箱子' for e in trace)
    assert checked['anchor'] == 1 and not checked['format']
    assert movie.store.messages('plan')[-2]['content'] == '第一次呢？' and len(movie.calls) == 5
    for bad in [dict(investigation={**goal, 'prior': 5000000}), dict(history=False, investigation=goal),
                dict(investigation={**goal, 'prior': checked['reference_id'], 'end': 6})]:
        events = ask(movie, **bad)
        assert events[-1]['code'] == 'prior_unavailable'
    assert movie.charges == ['questions', 'questions'] and len(movie.calls) == 5
