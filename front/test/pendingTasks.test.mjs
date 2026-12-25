import test from 'node:test'
import assert from 'node:assert/strict'
import { restorePendingTasks, savePendingTasks } from '../src/lib/pendingTasks.js'
import { retryTasks } from '../src/lib/retryTasks.js'

const sources = [
  { key: 'batch:0', id: 'first', url: 'https://media.invalid/private' },
  { key: 'batch:1', id: 'second' },
  { key: 'older:0', id: 'other' },
]
const image = { id: 'a001', url: 'https://test.invalid/base/api/link-jobs/other/attachments/a001.jpg', file: 'private file' }
const plan = {
  id: 'linked-1', linked: true, command: '自主规划', input: '找出黑色背包的最后一次出现，整理时间线',
  keys: ['batch:0', 'batch:1'], options: { web: false, papers: false, images: [image], swarm: true },
}
const activity = { sources, pendingTasks: [plan] }
const group = sources.map(({ id }) => ({ job_id: id }))
const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
test.beforeEach(() => {
  const data = new Map()
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    data, getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
  } })
})
test.afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
  else delete globalThis.sessionStorage
})

test('SOURCE · drafts are scoped by account, root and all selected media, never by a reusable row key', () => {
  savePendingTasks('alice', 'root', activity)
  const saved = [...sessionStorage.data.values()][0]
  assert.doesNotMatch(saved, /private|https:|test\.invalid|batch:|attachments\//)
  assert.deepEqual(restorePendingTasks('bob', 'root', group), [])
  assert.deepEqual(restorePendingTasks('alice', 'other', group), [])
  assert.deepEqual(restorePendingTasks('alice', 'root', group.slice(1)), [])
  assert.deepEqual(restorePendingTasks('alice', 'root', group.slice(0, 2)), [])
  const restored = restorePendingTasks('alice', 'root', group, path => '/base' + path)
  assert.deepEqual(restored, [{
    id: 'linked-1', command: plan.command, input: plan.input, keys: ['first', 'second'], linked: true, initial: false,
    options: { imported: true, web: false, papers: false, swarm: true, command: null,
      images: [{ id: 'a001', url: '/base/api/link-jobs/other/attachments/a001.jpg' }] },
  }])
  savePendingTasks('alice', 'root', { sources: group, pendingTasks: [] })
  assert.equal(sessionStorage.data.size, 0)
})

test('SOURCE · discard stale, corrupt or unrelated drafts, including screenshots without a local handle', () => {
  for (const task of [
    { ...plan, linked: false }, { ...plan, keys: ['resolving'] },
    { ...plan, keys: ['batch:0', 'resolving'] },
    { ...plan, input: '请查看 HTTPS://example.invalid/discussion?link=private' },
    { ...plan, input: 'blob:private' },
    { ...plan, options: { images: [{ id: 'a001', url: 'blob:private' }] } },
    { ...plan, options: { images: [{ ...image, id: 'a002' }] } },
    { ...plan, options: { images: [{ ...image, url: '/api/link-jobs/outsider/attachments/a001.jpg' }] } },
  ]) {
    savePendingTasks('alice', 'root', { sources, pendingTasks: [task] })
    assert.equal(sessionStorage.data.size, 0)
  }
  savePendingTasks('alice', 'root', activity)
  const [[key, raw]] = sessionStorage.data
  const saved = JSON.parse(raw)
  sessionStorage.setItem(key, JSON.stringify({ ...saved, expires: Date.now() - 1 }))
  assert.deepEqual(restorePendingTasks('alice', 'root', group), [])
  assert.equal(sessionStorage.data.size, 0)
  sessionStorage.setItem(key, '{')
  assert.deepEqual(restorePendingTasks('alice', 'root', group), [])
  saved.tasks[0].images[0].id = '../other'
  sessionStorage.setItem(key, JSON.stringify(saved))
  assert.deepEqual(restorePendingTasks('alice', 'root', group), [])
})

test('SOURCE · preserve the explicitly selected initial task, gracefully degrade if tab storage is blocked', () => {
  savePendingTasks('alice', 'root', { sources, pendingTasks: [
    { ...plan, initial: true, command: '出题', options: { command: '出题' } },
  ] })
  const [restored] = restorePendingTasks('alice', 'root', group)
  assert.equal(restored.initial, true)
  assert.equal(restored.options.command, '出题')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => { throw new Error('blocked') } })
  assert.doesNotThrow(() => savePendingTasks('alice', 'root', activity))
  assert.deepEqual(restorePendingTasks('alice', 'root', group), [])
})

test('a restored obsolete pending selection cannot re-enable either retired command', () => {
  for (const old of ['反诈识别', '抄作业']) {
    savePendingTasks('alice', 'root', activity)
    const [[key, raw]] = sessionStorage.data
    for (const fields of [{ command: old }, { selected: old }, { input: '/' + old + ' 补充' }]) {
      const saved = JSON.parse(raw)
      Object.assign(saved.tasks[0], fields)
      sessionStorage.setItem(key, JSON.stringify(saved))
      assert.deepEqual(restorePendingTasks('alice', 'root', group), [])
    }
    savePendingTasks('alice', 'root', { sources, pendingTasks: [{ ...plan, command: old }] })
    assert.equal(sessionStorage.data.size, 0)
  }
})

test('SOURCE · keep an explicit dismissal across a tab refresh, ignoring malformed values', () => {
  savePendingTasks('alice', 'root', { sources, pendingTasks: [
    { ...plan, options: { ...plan.options, skipMatch: true } },
  ] })
  const restored = () => restorePendingTasks('alice', 'root', group)[0].options
  assert.equal(restored().skipMatch, true)
  const [[key, raw]] = sessionStorage.data
  const saved = JSON.parse(raw)
  saved.tasks[0].skipMatch = 'true'
  sessionStorage.setItem(key, JSON.stringify(saved))
  assert.equal(restored().skipMatch, undefined)
})

test('RETRY · screenshot lookup uses a video attachment without creating a command', () => {
  const text = '请核实这辆车在视频里第几秒出现'
  const retry = (options, kind = 'video') => retryTasks([
    { role: 'user', text, images: [image], options },
    { role: 'assistant', id: 'reply', status: 'done' },
  ], 'first', [{ id: 'first', kind }]).get('reply')
  for (const options of [{}, { review: { after: 8 } }]) {
    const replay = retry(options)
    assert.equal(replay.lookup, true)
    assert.equal(replay.command, null)
    assert.ok(!replay.options.command)
    assert.equal(replay.options.review, options.review)
    assert.deepEqual(replay.options.images, [image])
  }
  assert.ok(!retry({ skipMatch: true }).lookup)
  assert.ok(!retry({ command: '总结' }).lookup)
  assert.equal(retry({ command: '总结' }).command, '总结')
  assert.ok(!retry({ images: [image, image] }).lookup)
  assert.ok(!retry({}, 'images').lookup)
})
