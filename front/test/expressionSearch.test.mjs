import test from 'node:test'
import assert from 'node:assert/strict'
import { scanEvents } from '../src/expression/events.js'
import { queryRange } from '../src/lib/clipIntent.js'
import { expressionGoal } from '../src/lib/taskIntent.js'

test('a bounded request scans just that interval, an isolated starting time can still follow playback', () => {
  for (const [text, range] of [
    ['前30秒他什么时候笑了', [0, 30]], ['30 秒内分析表情', [0, 30]],
    ['00：10 至 00：15 分析表情', [10, 15]], ['10-15秒他什么时候笑了', [10, 15]],
  ]) {
    const selection = queryRange(text, null, 60)
    assert.deepEqual(selection.range, range, text)
    assert.equal(expressionGoal(text, selection.range), 'scan')
  }
  assert.equal(expressionGoal('00:10 开始分析表情', [10, undefined]), 'watch')
  assert.equal(expressionGoal('他第一次笑在几秒', [2, 8]), 'first')
  assert.equal(expressionGoal('他是真的开心吗', [2, 8]), 'boundary')
  for (const invalid of ['0:3 到 0:05', '00:60', '00:08 至 00:07', '00:05 到 00:8', '前0秒', '前99秒', '10至秒']) {
    assert.ok(queryRange(invalid, null, 60).error, invalid)
  }
})

const run = async (values, options = {}) => {
  const updates = []
  const read = async t => {
    const value = values[Math.round(t * 5)]
    if (!value || typeof value === 'object') return value
    return ['absent', 'multiple', 'uncertain', 'unclear'].includes(value) ? { status: value } : { label: value }
  }
  await scanEvents({ duration: values.length / 5, label: 'happy', signal: new AbortController().signal,
    read, progress: snapshot => updates.push(snapshot), ...options })
  return updates.at(-1)
}

const happy = ['happy', 'happy', 'happy']
const ranges = state => state.cues.map(cue => [cue.time, cue.end])

test('EVENT-02 · bridge only a short ambiguous interval, split on a clear neutral, cut or other people', async () => {
  const result = await run([
    ...happy, 'uncertain', 'uncertain', ...happy,
    'neutral', ...happy, { label: 'happy', cut: true }, ...happy,
    'multiple', ...happy, 'uncertain', 'uncertain', 'uncertain', ...happy,
    'absent', 'happy', 'happy',
  ])
  assert.deepEqual(ranges(result), [[0, 1.6], [1.8, 2.4], [2.4, 3.2], [3.4, 4], [4.6, 5.2]])
  assert.equal(result.multiple, 1)
  assert.equal(result.samples, 29)
  assert.equal(result.complete, true)
})

test('EVENT-03 · clip stable events to the selected half-open range and never move it with playback', async () => {
  const result = await run([...happy, ...happy, 'neutral', 'neutral', ...happy, ...happy],
    { range: [.4, 2.2] })
  assert.deepEqual(ranges(result), [[.4, 1.2], [1.6, 2.2]])
  assert.deepEqual(result.scope, [.4, 2.2])
  assert.equal(result.samples, 9)
  assert.equal(result.whole, false)
  assert.equal(result.maxStep, .2)
  assert.deepEqual(ranges(await run([...happy, 'neutral', ...happy], { range: [.6, .8] })), [])
  await assert.rejects(run([...happy], { range: [.4, 1.5] }), /range/)
})

test('EVENT-04 · low light and hard cuts are separate from an ambiguous label', async () => {
  const { sceneObserver } = await import('../src/expression/zoo.js')
  const scene = sceneObserver()
  const image = n => ({ data: new Uint8ClampedArray(64 * 40 * 4).fill(n), width: 64, height: 40 })
  assert.equal(scene(image(100), 0).cut, false)
  assert.equal(scene(image(101), .2).cut, false)
  assert.equal(scene(image(220), .4).cut, true)
  assert.equal(scene(image(0), .6).dark, true)
  assert.equal(scene(image(255), 4).cut, false)
})

test('EVENT-05 · missing samples remain gaps, a repair replays only the missing times and recomputes', async () => {
  const values = [...happy, ...happy, 'neutral', ...happy]
  const checkpoint = new Map()
  const holes = [0, .2, .4, 1.2]
  const before = await run(values, { checkpoint, read: async t => holes.includes(t) ? null : { label: 'happy' } })
  assert.equal(before.complete, false)
  assert.equal(before.status, 'ended')
  assert.equal(before.samples, 6)
  assert.equal(before.maxStep, .4)
  assert.deepEqual(before.gaps, [[0, .6], [1.2, 1.4]])
  assert.deepEqual(before.checked, [[.6, 1.2], [1.4, 2]])
  assert.deepEqual(ranges(before), [[.6, 1.2], [1.4, 2]])
  const calls = []
  const after = await run(values, { checkpoint, read: async t => {
    calls.push(t)
    return { label: values[Math.round(t * 5)] }
  } })
  assert.deepEqual(calls, holes)
  assert.equal(after.reused, 6)
  assert.equal(after.samples, 10)
  assert.equal(after.complete, true)
  assert.deepEqual(after.gaps, [])
  assert.deepEqual(after.checked, [[0, 2]])
  assert.deepEqual(ranges(after), [[0, 1.2], [1.4, 2]])
})

test('LONG-01/02 · 30 min, selected first, one boundary event, no replay, skip a broken block and continue', async () => {
  const checkpoint = new Map(), calls = [], updates = []
  const search = range => scanEvents({
    duration: 1800, range, checkpoint, label: 'happy', signal: new AbortController().signal,
    read: async time => {
      calls.push(time)
      if (time === 60) return { status: 'unreadable' }
      return { label: time >= 899 && time < 901 || time >= 1600 && time < 1601 ? 'happy' : 'neutral' }
    },
    progress: s => updates.push(s),
  })
  await search([885, 915])
  assert.deepEqual(ranges(updates.at(-1)), [[899, 901]])
  assert.equal(calls[0], 885)
  assert.equal(calls.length, 150)
  updates.length = 0
  await search(null)
  assert.deepEqual(ranges(updates[0]), [[899, 901]])
  assert.equal(calls[150], 0)
  const final = updates.at(-1)
  assert.equal(final.reused, 150)
  assert.equal(new Set(calls).size, calls.length)
  assert.deepEqual(final.gaps, [[60, 90]])
  assert.equal(final.checkedSeconds, 1770)
  assert.equal(final.blocks, 60)
  assert.equal(final.doneBlocks, 59)
  assert.deepEqual(ranges(final), [[899, 901], [1600, 1601]])
})

test('LONG-03 · interrupt an in-flight frame and resume at the first uncommitted tick', async () => {
  const ctl = new AbortController()
  const checkpoint = new Map()
  const calls = []
  const read = async time => {
    calls.push(time)
    if (time === 31) ctl.abort()
    return { label: 'happy' }
  }
  await assert.rejects(scanEvents({ duration: 90, read, checkpoint, signal: ctl.signal, progress() {} }),
    { name: 'AbortError' })
  assert.equal(calls.at(-1), 31)
  assert.equal(checkpoint.size, 155)
  calls.length = 0
  const result = await run([], { duration: 90, checkpoint, read })
  assert.equal(calls[0], 31)
  assert.equal(result.reused, 155)
  assert.equal(result.samples, 450)
  assert.deepEqual(ranges(result), [[0, 90]])
})

test('LONG-04 · the stopped receipt includes every settled frame even between progress notifications', async () => {
  const controller = new AbortController()
  const updates = []
  await assert.rejects(scanEvents({
    duration: 30, signal: controller.signal, progress: state => updates.push(state),
    read: async time => {
      if (time === 1) controller.abort()
      return { label: 'happy' }
    },
  }), { name: 'AbortError' })
  assert.equal(updates.at(-1).status, 'stopped')
  assert.equal(updates.at(-1).samples, 5)
  assert.deepEqual(ranges(updates.at(-1)), [[0, 1]])
  assert.deepEqual(updates.at(-1).gaps, [[1, 30]])
})
