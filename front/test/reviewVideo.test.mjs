import test from 'node:test'
import assert from 'node:assert/strict'
import { bindVideoSources, localMoment, noteMoment, playbackCitation, reviewPlayback, variantMaterial, videoCitation } from '../src/study/reviewVideo.js'

const hit = { source: 'library', video_id: 'job-1', seconds: 50.125, title: 'LRU 页面置换', evidence_type: 'speech',
  platform: 'local', url: '', evidence: '命中后移到队尾' }
const web = { source: 'web', title: '页面置换', platform: 'bilibili', url: 'https://www.bilibili.com/video/BV1CA4W6kEQP?p=3', evidence_type: 'metadata' }

test('only a confirmed, selected job binds to a video question', () => {
  const questions = [{ id: 'a', sourceVideoId: 'untrusted' }, { id: 'b' }]
  for (const [confirmed, selected] of [[null, 'job-1'], ['job-1', null], ['job-1', 'job-2'], ['../x', '../x']]) {
    assert.deepEqual(bindVideoSources(questions, confirmed, selected), [{ id: 'a' }, { id: 'b' }])
  }
  assert.deepEqual(bindVideoSources(questions, 'job-1', 'job-1').map(x => x.sourceVideoId), ['job-1', 'job-1'])
  assert.equal(questions[0].sourceVideoId, 'untrusted')
})

test('a local clip in Markdown round-trips through an opaque ID and milliseconds', () => {
  const citation = videoCitation(hit)
  assert.match(citation, /知识库 · 本地视频/)
  assert.match(citation, /命中后移到队尾/)
  const [, target] = citation.match(/\[回看 00:50\]\(([^)]+)\)/)
  assert.deepEqual(noteMoment(target), localMoment(hit))
  assert.equal(localMoment({ ...hit, source: 'current', seconds: 0 }).time, 0)
  for (const patch of [{ source: 'web' }, { seconds: -1 }, { seconds: NaN }, { seconds: '20' },
    { seconds: null }, { seconds: Infinity }, { video_id: '../x' }, { evidence_type: 'metadata' }]) {
    assert.equal(localMoment({ ...hit, ...patch }), null)
  }
  for (const path of ['../x?ms=1', 'job?ms=1&videoId=xx', 'job?ms=9007199254740992', 'job?ms=-1', 'job?ms=1.5']) {
    assert.equal(noteMoment('frameseek://video/' + path), null)
  }
})

test('external cards keep canonical platform links without synthetic timestamps or executable markup', () => {
  assert.ok(videoCitation({ ...web, seconds: 50 }).includes(web.url))
  assert.doesNotMatch(videoCitation({ ...web, seconds: 50 }), /回看|frameseek:/)
  assert.match(videoCitation({ ...web, platform: 'youtube', url: 'https://www.youtube.com/watch?v=abcDEF123_-' }), /YouTube/)
  for (const url of ['https://www.bilibili.com.evil.invalid/video/BV1CA4W6kEQP', web.url + '&t=5',
    'file:///local/path', 'javascript:alert(1)', 'http://www.youtube.com/watch?v=abcDEF123_-']) {
    assert.equal(videoCitation({ ...web, url }), null)
  }
  const escaped = videoCitation({ ...hit, title: '标题\n# 不应成为标题', evidence: '`\n> ![](bad)\u2028' })
  assert.ok(escaped.split('\n').every(line => line.startsWith('> ')))
  assert.equal(escaped.match(/`/g).length, 4)
})

test('only the requested actual video may play and the cache fallback respects playable duration', () => {
  const moment = localMoment(hit)
  const job = { job_id: 'job-1', video: { duration: 100, playable_duration: 60 }, slots: [
    { status: 'missing', time: 50.125, index: 5 }, { status: 'ok', time: 61, index: 6 },
    { status: 'ok', time: 14, index: 1 }, { status: 'ok', time: 38, index: 2 },
  ] }
  assert.equal(reviewPlayback(moment, job, { state: 'original' }).original, true)
  assert.equal(reviewPlayback(moment, job, null).closest.index, 2)
  assert.equal(reviewPlayback({ ...moment, time: 60 }, job, {}), null)
  assert.equal(reviewPlayback(moment, { ...job, job_id: 'different' }, {}), null)
  assert.equal(reviewPlayback(moment, { ...job, video: { duration: 100, kind: 'images' } }, {}), null)
})

test('fresh practice uses local teaching material only for known topics', () => {
  for (const topic of ['银行家算法', '死锁', '二分查找', '链表反转', '进程调度', '动态规划']) {
    assert.ok(variantMaterial(topic).text.includes(topic))
  }
  for (const topic of ['constructor', '__proto__', 'private answer', undefined]) assert.equal(variantMaterial(topic), null)
})

test('playback notes preserve the answer timestamp and treat the title as literal text', () => {
  const citation = playbackCitation('clip-7', 1892.014, '观察`\n# 新标题')
  assert.equal(citation, '> 视频 · `观察ˋ # 新标题`\n> [回看 31:32](frameseek://video/clip-7?ms=1892014)')
  for (const args of [['../clip', 1], ['clip', NaN], ['clip', -1], ['clip', Infinity]]) {
    assert.equal(playbackCitation(...args), null)
  }
})
