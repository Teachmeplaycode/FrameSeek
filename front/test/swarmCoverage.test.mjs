import test from 'node:test'
import assert from 'node:assert/strict'
import { swarmCoverage } from '../src/lib/swarmCoverage.js'
import { describeStep, lookedAt } from '../src/lib/steps.js'

const progress = (count) => ({
  task_progress: { completed_shards: count, active_shards: 15, succeeded_chapters: count, pending_chapters: 0, failed_chapters: 0 },
  coverage_ranges: [[12, 12], [18, 20]],
})
const worker = (i) => ({ tool: 'swarm.worker', status: 'done', data: { swarm_progress: progress(i) } })

test('the latest settlement wins even when workers finish out of order and tool events repeat', () => {
  const calls = [worker(3), { ...worker(6), tool: 'vision.describe' }, worker(1), worker(1), worker(2)]
  assert.deepEqual(swarmCoverage(calls, true), progress(3))
  assert.equal(swarmCoverage(calls, false), null)
  const board = { tool: 'swarm.board', data: { swarm: { ...progress(15), links: [] } } }
  assert.deepEqual(swarmCoverage([...calls, board], false), board.data.swarm)
  assert.equal(swarmCoverage([{ tool: 'swarm.board', data: { evidences: 1 } }], false), null)
})

test('unread windows do not paint the whole chapter, and an agreed plan is not a verified claim', () => {
  const w = { tool: 'swarm.worker', input: { params: { start_sec: 0, end_sec: 90 } } }
  assert.deepEqual(lookedAt(w), [])
  assert.deepEqual(lookedAt({ ...w, data: { secs: [4, 27] } }), [[4, 4], [27, 27]])
  assert.equal(describeStep({ ...worker(1), data: { chapter_status: 'pending' } }).meta, '待补材料')
  assert.doesNotMatch(describeStep({ tool: 'swarm.verify', status: 'done', data: { agree: true } }).meta, /通过/)
})

test('the final same-run board supersedes the preview live and after reopening the conversation', async () => {
  const { applyEvent, emptyAnswer, restoreMessagesWithUrl } = await import('../src/lib/agentEvents.js')
  const preview = { ...progress(15), task_id: 'run-a', media_id: 'clip-1' }
  const final = { ...preview, coverage_ranges: [[18, 20]], task_progress: {
    ...preview.task_progress, succeeded_chapters: 14, pending_chapters: 1,
  } }
  const events = [
    { type: 'tool_call.started', call_id: 'swarm_board', tool_name: 'swarm.board' },
    { type: 'tool_call.output', call_id: 'swarm_board', data: { swarm: preview, memories: 4 } },
    { type: 'tool_call.completed', call_id: 'swarm_board', result_count: 4 },
    { type: 'assistant.message.delta', delta: '讲解' },
    { type: 'run.completed', swarm: final },
  ]
  const before = events.slice(0, -1).reduce(applyEvent, emptyAnswer())
  const live = applyEvent(before, events.at(-1))
  const [reopened] = restoreMessagesWithUrl([{ role: 'assistant', status: 'done', content: '讲解', events }], [])
  for (const message of [live, reopened]) {
    const calls = message.parts[0].calls
    assert.equal(calls.length, 1)
    assert.equal(calls[0].data.memories, 4)
    assert.deepEqual(swarmCoverage(calls, false), final)
  }
  assert.deepEqual(swarmCoverage(before.parts[0].calls, true), preview)
  for (const invalid of [undefined, progress(15), { ...final, task_id: 'run-b' }, { ...final, media_id: 'clip-2' }]) {
    const ignored = applyEvent(before, { type: 'run.completed', swarm: invalid })
    assert.deepEqual(swarmCoverage(ignored.parts[0].calls, false), preview)
  }
})
