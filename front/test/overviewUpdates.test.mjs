import test from 'node:test'
import assert from 'node:assert/strict'
import { applyEvent, emptyAnswer, restoreMessagesWithUrl, replaceOverview } from '../src/lib/agentEvents.js'
import { videoImportOverview, importProgressPatch } from '../src/lib/importProgress.js'
import { retryTasks } from '../src/lib/retryTasks.js'

const row = (revision, id = 'overview1', job = 'a') => ({
  id: 29, role: 'assistant', source: { id: job }, status: 'done', content: '第' + revision + '版',
  events: [{ type: 'assistant.message.delta', delta: '第' + revision + '版' },
    { type: 'run.completed', overview: { id, job_id: job, version: revision, revision, phase: 'preview' } }],
})

test('only automatic import opts in and manually regenerating it never creates another subscription', () => {
  const imported = videoImportOverview([{ id: 'a', kind: 'video' }])
  assert.equal(imported.options.autoOverview, true)
  const user = { role: 'user', id: 'in', text: imported.question, options: imported.options }
  const answer = row(1).events.reduce(applyEvent, emptyAnswer())
  assert.equal(answer.overview.job_id, 'a')
  assert.ok(!retryTasks([user, answer], 'a').get(answer.id).options.autoOverview)
})

test('a file import only starts a local overview once its duration reaches one hour', () => {
  const source = { id: 'file', platform: 'local', kind: 'video', duration: 3600 }
  for (const duration of [undefined, null, 0, 3599.999, Infinity]) {
    assert.equal(videoImportOverview([{ ...source, duration }]), null)
  }
  assert.equal(videoImportOverview([{ ...source, kind: 'images' }]), null)
  assert.equal(videoImportOverview([source], { autoOverview: false }), null)
  assert.deepEqual(videoImportOverview([source], { swarm: false }).options, {
    autoOverview: true, sourceIds: ['file'], swarm: false, web: false, papers: false,
  })
  const linked = { id: 'a', kind: 'video', platform: 'bilibili', duration: 120 }
  assert.deepEqual(videoImportOverview([linked, { ...linked, id: 'b' }]).options.sourceIds, ['a', 'b'])
  assert.deepEqual(videoImportOverview([source, { ...linked, appended: true }]).options.sourceIds, ['file'])
})

test('in-place update after restore keeps source, notes and identity and rejects old or foreign callbacks', () => {
  const [previous] = restoreMessagesWithUrl([row(1)], [])
  const updated = replaceOverview(previous, row(2))
  assert.equal(updated.text, '第2版')
  assert.equal(updated.parts.length, 1)
  assert.equal(updated.savedId, 29)
  assert.equal(updated.id, previous.id)
  assert.equal(updated.source.id, 'a')
  for (const stale of [row(1), row(2), row(3, 'other'), row(3, 'overview1', 'b'), { ...row(3), id: 38 }]) {
    assert.equal(replaceOverview(updated, stale), updated)
  }
  assert.equal(replaceOverview({ ...updated, role: 'user' }, row(3)).text, '第2版')
})

test('import row combines sparse transcript patches in source time and ignores a delayed older seq', () => {
  const item = { id: 'a' }
  const event = (revision, interval) => ({ type: 'transcript', status: 'running', seq: revision,
    coverage: { version: 1, job_id: 'a', run_id: 'r', source: 'speech', revision, delta: true, indexed: [interval] } })
  Object.assign(item, importProgressPatch(item, event(1, [20, 30])))
  Object.assign(item, importProgressPatch(item, event(2, [0, 10])))
  Object.assign(item, importProgressPatch(item, event(1, [10, 20])))
  assert.deepEqual(item.transcript.coverage.indexed, [[0, 10], [20, 30]])
})

test('a manually edited overview reopens as the user saved it, without stale citations or polling', () => {
  const edited = { ...row(1), content: '手动编辑' }
  edited.events.unshift({ type: 'evidence.checked', items: [{ start: 15 }], summary: { passed: 1 } })
  const [msg] = restoreMessagesWithUrl([edited], [])
  assert.deepEqual(msg.parts, [{ kind: 'text', text: edited.content }])
  assert.equal(msg.overview, undefined)
  assert.equal(msg.evidence, undefined)
  assert.equal(msg.savedId, edited.id)
  assert.equal(msg.source.id, 'a')
})
