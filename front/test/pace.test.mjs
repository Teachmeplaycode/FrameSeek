import test from 'node:test'
import assert from 'node:assert/strict'
import { PACES, createPace, loadPace, savePace } from '../src/lib/pace.js'

const PLANNED = 1000 / 30
/** Runs frames that each take `gap` ms for `seconds`; returns the time of every change of pace. */
function run(pace, gap, seconds) {
  const changes = []
  for (let t = 0; t < seconds * 1000; t += gap) if (pace.frame(gap, PLANNED)) changes.push([Math.round(t), pace.level])
  return changes
}

test('a computer that keeps up stays at full quality', () => {
  const pace = createPace()
  assert.deepEqual(run(pace, PLANNED, 60), [])
  assert.deepEqual([pace.dpr, pace.fps], [2, 30])
})

test('single late frames, as when a page is being opened, change nothing', () => {
  const pace = createPace()
  for (let i = 0; i < 600; i += 1) assert.equal(pace.frame(i % 5 ? PLANNED : 180, PLANNED), false)
  assert.equal(pace.level, 0)
})

test('late frames cost pixels first, then frames, then the movement', () => {
  const pace = createPace()
  const levels = run(pace, PLANNED * 2, 20).map(([, level]) => level)
  assert.deepEqual(levels, [1, 2, 3])
  assert.equal(pace.fps, 0)
})

test('a computer that cannot do it at all stands still within three seconds', () => {
  const pace = createPace()
  const [[at, level]] = run(pace, 260, 6)
  assert.equal(level, PACES.length - 1)
  assert.ok(at <= 3000, `stood still after ${at} ms`)
})

test('a tab that was hidden is not a slow computer', () => {
  const pace = createPace()
  for (let i = 0; i < 40; i += 1) assert.equal(pace.frame(i % 2 ? 5000 : 60_000, PLANNED), false)
  assert.equal(pace.level, 0)
})

test('what was found is kept for a day, then tried one step higher', () => {
  const kept = new Map()
  const store = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) }
  assert.equal(loadPace(0, store), 0)
  savePace(2, 1000, store)
  assert.equal(loadPace(1000 + 3_600_000, store), 2)
  assert.equal(loadPace(1000 + 2 * 86_400_000, store), 1)
  assert.equal(loadPace(0, { getItem() { throw new Error('blocked') } }), 0)
  assert.equal(loadPace(0, { getItem: () => 'not json' }), 0)
})
