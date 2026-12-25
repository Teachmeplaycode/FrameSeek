"""Exercise the public attachment -> SSE -> saved evidence path without a model."""
import json
import subprocess

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.store import SessionStore
from modules.video_source import ResolvedVideo, Stream


@pytest.fixture
def scene(tmp_path, monkeypatch):
    import app

    root = tmp_path / 'jobs' / 'review'
    root.mkdir(parents=True)
    movie = root / 'source.mp4'
    background = np.zeros((216, 384, 3), np.uint8)
    target = background.copy()
    patch = np.random.default_rng(17).integers(0, 256, (100, 150, 3), dtype=np.uint8)
    target[52:152, 190:340] = patch
    frames = [target if 29 <= n <= 32 else background for n in range(60)]
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgr24',
                    '-s', '384x216', '-r', '10', '-i', '-', '-pix_fmt', 'yuv420p', str(movie)],
                   input=np.stack(frames).tobytes(), check=True)
    video = ResolvedVideo('local', 'review', '', '短暂出现', 6, [Stream(str(movie), {}, 'local-file')])
    job = FrameJob('review', video, None, root, count=2)
    for slot in job.slots:
        slot.status = 'ok'
        assert cv2.imwrite(str(job.frame_path(slot.index)), background)
    store = SessionStore(tmp_path / 'sessions.sqlite3')
    store.create(job, 'test')
    monkeypatch.setattr(app, 'store', store)
    monkeypatch.setattr(app, 'agent_runs', type(app.agent_runs)())
    monkeypatch.setattr(app, 'DATA_DIR', tmp_path / 'jobs')
    monkeypatch.setitem(app.jobs, job.id, job)
    charges = []
    monkeypatch.setattr(app.member_service, 'charge', charges.append)
    monkeypatch.setattr(app, 'get_task_llm', lambda *a: pytest.fail('unrequested model invocation'))
    client = TestClient(app.app)
    try:
        response = client.post('/api/link-jobs/review/attachments',
                               files={'file': ('test.png', cv2.imencode('.png', target)[1].tobytes(), 'image/png')})
        assert response.status_code == 200
        body = dict(video_id='review', question='这辆车在那一个时间点出现的', images=[response.json()['id']],
                    web=False, papers=False, review={})
        yield client, job, body, charges, store
    finally:
        client.close()
        store.close()


def run(client, body):
    response = client.post('/api/agent/runs', json=body)
    assert response.status_code == 200
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
    assert events[-1]['type'] == 'run.completed', events[-1]
    return [event['data'] for event in events if event['type'] == 'tool_call.output']


def test_gap_review_returns_playable_scoped_evidence_without_model_or_charge(scene):
    client, _, body, charges, store = scene
    assert client.get('/api/link-jobs/review/source').json().get('screenshot_review')
    initial, review = run(client, body)
    assert initial['matches'] == [] and initial['checked'] == [1.5, 4.5]
    assert review['strategy'] == 'gaps' and 1 <= len(review['sampled']) <= 12
    assert review['sampled'][0] == 3
    best = review['matches'][0]
    assert 2.9 <= best['time'] <= 3.2
    assert client.get('/api/link-jobs/review/extra/' + best['extra']).status_code == 200
    assert not charges
    messages = store.messages('review')
    assert len(messages) == 2 and '相似' in messages[-1]['content']
    assert '同一辆车' not in messages[-1]['content']
    assert messages[0]['web'] is False and messages[0]['papers'] is False


def test_region_matches_the_pixels_and_limits_followup_to_later_frames(scene):
    client, _, body, charges, _ = scene
    region = [190/384, 52/216, 340/384, 152/216]
    initial, review = run(client, {**body, 'review': {'region': region}})
    assert initial['matches'] == []
    best = review['matches'][0]
    assert best['time'] == pytest.approx(3, abs=.16)
    assert best['bbox'] == pytest.approx(region, abs=.05)
    # A second query may reuse the previous samples, but only *after* the selected interval.
    later = run(client, {**body, 'question': '同款车后来还出现过吗',
                         'review': {'after': 3.5, 'previous': review['sampled'], 'region': region}})
    assert all(t >= 3.5 for result in later for t in result['checked'])
    assert not any(result['matches'] for result in later)
    assert not charges


def test_neighbors_and_loss_of_source_are_distinguishable_from_no_match(scene):
    client, job, body, _, _ = scene
    # Cache a frame at a known time before simulating an unavailable original.
    target = job.root / 'attachments' / (body['images'][0] + '.jpg')
    job.slots[0].time = 3
    job.frame_path(0).write_bytes(target.read_bytes())
    initial, review = run(client, body)
    assert initial['matches'][0]['time'] == 3
    assert review['strategy'] == 'neighbors'
    assert review['sampled'][:2] == [2.75, 3.25]
    assert len(review['sampled']) == len(set(review['sampled'])) <= 12
    job.video.streams = []
    first, second = run(client, {**body, 'review': {'after': 5.11}})
    assert second['outcome'] in {'unavailable', 'partial'}
    assert 5.11 <= second['gaps'][0][0] < second['gaps'][0][1] <= 6


@pytest.mark.parametrize('change', [
    {'review': {'region': [.9, 0, .3, 1]}}, {'review': {'after': -1}},
    {'review': {'frames': 1000}}, {'review': {'region': [-.1, .1, .3, .5]}},
    {'web': True}, {'skip_match': True}, {'images': []}, {'command': '核实'},
])
def test_unapproved_options_do_not_dispatch_or_charge(scene, change):
    client, _, body, charges, store = scene
    assert client.post('/api/agent/runs', json={**body, **change}).status_code == 422
    assert not charges and not store.messages('review')


def test_lookup_is_limited_to_the_owning_video(scene):
    client, _, body, charges, store = scene
    response = client.post('/api/agent/runs', json={**body, 'images': ['000000000000']})
    assert 'not_available' in response.text
    assert not charges and not store.messages('review')


@pytest.mark.parametrize('planning', [False, True])
def test_stop_during_supplement_keeps_initial_evidence_and_never_starts_more(scene, planning):
    import asyncio
    import uuid

    client, job, body, charges, store = scene
    target = job.root / 'attachments' / (body['images'][0] + '.jpg')
    job.frame_path(0).write_bytes(target.read_bytes())
    started, cancelled = [], []
    if planning:
        body.update(investigation={'order': 'last', 'context': 'both', 'clip': 'mp4'})

    async def slow(stream, t, out):
        started.append(t)
        try:
            await asyncio.Future()
        finally:
            cancelled.append(t)

    async def scenario():
        import httpx
        job.grab = slow
        key = str(uuid.uuid4())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=client.app), base_url='http://testserver') as api:
            answer = asyncio.create_task(api.post('/api/agent/runs', json={**body, 'request_id': key}))
            async with asyncio.timeout(3):
                while len(started) < 2:
                    await asyncio.sleep(.005)
            async with asyncio.timeout(1):
                stopped = await api.post('/api/agent/runs/' + key + '/stop?pending=true')
                response = await answer
            assert stopped.json()['status'] == 'stopped' and 'stopped' in response.text
            assert len(started) == 2 and sorted(cancelled) == sorted(started)
            assert not charges
            saved = store.messages('review')[-1]
            outputs = [e['data'] for e in saved['events'] if e['type'] == 'tool_call.output']
            assert saved['status'] == 'stopped' and outputs[0]['matches'][0]['frame'] == 0
            assert not any(e.get('current') in ('context', 'clip') or e['type'] == 'investigation.result'
                           for e in saved['events'])
    asyncio.run(scenario())


def test_timeout_does_not_claim_compared_or_complete_frames(scene, monkeypatch):
    import asyncio
    from modules.agent import screenshot_review

    client, job, body, charges, _ = scene
    monkeypatch.setattr(screenshot_review, 'REVIEW_SECONDS', .045)
    started = []

    async def delayed(stream, t, out):
        started.append(t)
        await asyncio.Future()

    job.grab = delayed
    first, last = run(client, body)
    assert last['outcome'] == 'timeout'
    assert first['checked'] == last['checked']
    assert not last['sampled'] and not charges and len(started) == 2


def test_magnified_crop_with_side_bar_finds_small_object_without_lowering_threshold(tmp_path):
    """A phone crop can be several times larger than its subject in a stored keyframe."""
    from modules.agent import screenshot_review as review

    rng = np.random.default_rng(21)
    background = rng.integers(60, 140, (360, 640, 3), dtype=np.uint8)
    patch = rng.integers(0, 255, (48, 36, 3), dtype=np.uint8)
    cv2.circle(patch, (18, 22), 11, (224, 228, 221), -1)
    cv2.line(patch, (6, 4), (24, 28), (24, 24, 24), 5)
    shot = cv2.resize(patch, (144, 192), interpolation=cv2.INTER_CUBIC)
    padded = cv2.copyMakeBorder(shot, 0, 0, 0, 16, cv2.BORDER_CONSTANT)
    path = tmp_path / 'shot.png'
    assert cv2.imwrite(str(path), padded)
    query = review.prepare_query(path, None, tmp_path)
    assert cv2.imread(str(query)).shape[:2] == shot.shape[:2]
    samples = []
    for i in range(4):
        image = background.copy()
        if i == 2:
            image[100:148, 240:276] = patch
        frame = tmp_path / f'{i}.jpg'
        assert cv2.imwrite(str(frame), image)
        samples.append((i, frame, i))
    job = FrameJob('small', ResolvedVideo('local', 'id', '', 'small', 5, []), None, tmp_path, count=4)
    hits, checked = review.rank(job, query, samples)
    assert checked == [0, 1, 2, 3]
    assert [h['frame'] for h in hits] == [2]
    assert hits[0]['bbox'] == pytest.approx([240/640, 100/360, 276/640, 148/360], abs=.012)
    assert hits[0]['score'] >= .71
    assert not review.rank(job, query, samples[:2])[0]


def test_weak_lead_guides_review_without_becoming_a_hit(scene, monkeypatch):
    from modules.agent import locate

    client, job, body, charges, _ = scene
    def weak(*args, review_hints=None, **kwargs):
        if review_hints is not None:
            review_hints.extend([(.58, 4.25), (.61, 2.5)])
        return []
    monkeypatch.setattr(locate, 'rank', weak)
    first, second = run(client, body)
    assert not first['matches'] and not second['matches'] and not charges
    assert second['strategy'] == 'neighbors'
    assert second['sampled'][:2] == [2.25, 2.75]


def test_selected_range_first_then_remainder_without_rescanning_selected_seconds(scene):
    client, job, body, charges, _ = scene
    selected = run(client, {**body, 'review': {'after': 2, 'before': 4}})
    assert all(2 <= t < 4 for batch in selected for t in batch['checked'])
    assert selected[-1]['matches'][0]['time'] == 3
    assert selected[-1]['end'] == 4
    assert selected[-1]['attempted'] <= 12
    # The earlier card retains these hits. Its selection is excluded from
    # the supplementary run, for both ordinary frames and extra sampling.
    rest = run(client, {**body, 'review': {'exclude': [2, 4]}})
    assert rest[0]['checked'] == [1.5, 4.5]
    assert all(t < 2 or t >= 4 for batch in rest for t in batch['checked'])
    assert rest[-1]['exclude'] == [2, 4]
    assert all(b <= 2 or a >= 4 for a, b in rest[-1]['gaps'])
    assert not any(batch['matches'] for batch in rest)
    assert 0 < rest[-1]['attempted'] <= 12
    assert not charges


@pytest.mark.parametrize('review', [
    {'after': 2, 'before': 2}, {'before': -1}, {'after': 4, 'before': 1},
    {'exclude': [2, 1]}, {'exclude': [2, 4], 'before': 3},
])
def test_invalid_review_window_rejected_before_dispatch(scene, review):
    client, _, body, charges, store = scene
    assert client.post('/api/agent/runs', json={**body, 'review': review}).status_code == 422
    assert not charges and not store.messages('review')


def test_photo_investigation_replans_on_gap_and_only_proposes_an_evidenced_clip(scene):
    client, _, body, charges, store = scene
    body.update(question="找出这件物品最后一次出现，检查前后并给出时间线，剪出关键片段。",
                investigation={"order": "last", "context": "both", "clip": "mp4"})
    response = client.post('/api/agent/runs', json=body)
    assert response.status_code == 200
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
    updates = [e for e in events if e['type'] == 'investigation.plan']
    assert updates and 'review' not in updates[0]['steps']
    assert any(e.get('reason') == 'gap' and 'review' in e['steps'] for e in updates)
    report = next(e for e in events if e['type'] == 'investigation.result')
    assert 2.9 <= report['anchor'] <= 3.2
    assert report['timeline'][0]['time'] < report['anchor'] < report['timeline'][-1]['time']
    assert "相似" in report["timeline"][-1]["note"] and "点开核对" not in report["timeline"][-1]["note"]
    assert 0 <= report['range'][0] < report['anchor'] < report['range'][1] <= 6
    assert report['format'] == 'mp4'
    assert events[-1]['type'] == 'run.completed' and events[-1]['model_free'] and not charges
    assert store.messages('review')[0]['investigation']['order'] == 'last'
    assert '采样' in store.messages('review')[-1]['content']


@pytest.mark.parametrize('direction,expected', [('first', 103.3), ('last', 138.7)])
def test_sparse_reference_refines_both_edges_within_the_existing_supplement_budget(scene, direction, expected):
    """The first and last positive keyframe are each many seconds inside a sighting."""
    from modules.frames.job import Slot
    client, job, body, charges, _ = scene
    target = (job.root / 'attachments' / (body['images'][0] + '.jpg')).read_bytes()
    blank = job.frame_path(0).read_bytes()
    def pixels(t):
        return target if 103.3 <= t <= 138.7 else blank
    job.video.duration = 240
    job.slots = [Slot(i, t, 'ok') for i, t in enumerate(range(0, 240, 30))]
    for slot in job.slots:
        job.frame_path(slot.index).write_bytes(pixels(slot.time))
    fetched = []
    async def sample(stream, t, out):
        fetched.append(t)
        out.write_bytes(pixels(t))
    job.grab = sample
    body.update(question='找到目标后整理时间线', investigation={'order': direction, 'start': 16, 'end': 225},
                review={'after': 16, 'before': 225})
    response = client.post('/api/agent/runs', json=body)
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
    result = next(e for e in events if e['type'] == 'investigation.result')
    review = next(e['data'] for e in events if e.get('call_id') == 'review' and e['type'] == 'tool_call.output')
    assert result['anchor'] == pytest.approx(expected, abs=.6)
    assert result['anchor'] in fetched and 103.3 <= result['anchor'] <= 138.7
    assert all(16 <= t < 225 for t in fetched) and not charges
    assert sorted(set(fetched)) == sorted(review['sampled'])
    assert len(fetched) == review['attempted'] <= 12


@pytest.mark.parametrize('planned', [False, True])
def test_same_conversation_screenshot_checks_new_video_without_copy_or_charge(scene, monkeypatch, planned):
    import app

    client, original, body, charges, store = scene
    root = original.root.parent / 'new'
    root.mkdir()
    new = FrameJob('new', original.video, None, root, count=2)
    for slot in new.slots:
        slot.status = 'ok'
        new.frame_path(slot.index).write_bytes(original.frame_path(slot.index).read_bytes())
    store.create(new, 'test', parent_id='review', source_order=1)
    monkeypatch.setitem(app.jobs, new.id, new)
    body.update(video_id='new', session_id='review', turn_id='linked-turn')
    if planned:
        body['investigation'] = {'order': 'last'}
    response = client.post('/api/agent/runs', json=body)
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
    assert events[-1]['type'] == 'run.completed', events[-1]
    assert any((e.get('data') or {}).get('matches') for e in events)
    user, answer = store.messages('review')
    assert user['images'][0]['url'] == f"/api/link-jobs/review/attachments/{body['images'][0]}.jpg"
    assert user['video_id'] == answer['source']['id'] == 'new'
    assert not (root / 'attachments').exists()
    assert not charges


@pytest.mark.parametrize('related,owned', [(False, True), (True, False)])
def test_review_does_not_read_another_session_or_owners_attachment(scene, monkeypatch, related, owned):
    import app

    client, original, body, charges, store = scene
    root = original.root.parent / 'other'
    root.mkdir()
    other = FrameJob('other', original.video, None, root, count=2)
    store.create(other, 'test', parent_id='review' if related else None)
    monkeypatch.setitem(app.jobs, other.id, other)
    directory = root / 'attachments'
    directory.mkdir()
    handle = body['images'][0] + '.jpg'
    (original.root / 'attachments' / handle).rename(directory / handle)
    monkeypatch.setattr(app, 'mine', lambda source: source == 'review' or owned)
    response = client.post('/api/agent/runs', json={**body, 'session_id': 'review', 'turn_id': 'invalid'})
    assert 'not_available' in response.text
    assert not charges and not store.messages('review')
