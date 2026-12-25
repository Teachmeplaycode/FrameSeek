import test from 'node:test'
import assert from 'node:assert/strict'
import { selectClip } from '../src/lib/clipIntent.js'

const clips = [{ label: 'happy', time: 5, end: 7 }, { label: 'neutral', time: 8, end: 9 }, { label: 'happy', time: 12, end: 15 }]
const choose = (text, options) => selectClip(text, { duration: 45, ...options })

test('CLIP-01/06 · no implicit event or ordinal from an empty source', () => {
  for (const q of ['把他笑的那段做成动图', '把第二个做成 GIF', '分析他的表情，然后把他笑的那段做成 GIF',
    '把车开走那段做成动图', '把刚才那个片段导出', '把这个人笑的片段剪出来', '把她跳舞做成 GIF']) {
    assert.ok(choose(q).message, q)
    assert.equal(choose(q).range, undefined, q)
  }
  assert.deepEqual(choose('做个 GIF').range, [0, 3])
  assert.deepEqual(choose('').range, [0, 3])
})

test('CLIP-02/03 · use explicit range before timeline, frames and observations', () => {
  const options = { clip: { start: 5, end: 7 }, frames: [{ time: 10 }], cues: clips }
  for (const text of ['00:06到00:09', '6秒到9秒', '6 到 9 秒', '00:06–00:09', '6秒-9秒', '00:06 - 00:09']) {
    assert.deepEqual(choose(text, options).range, [6, 9])
  }
  assert.deepEqual(choose('把这段做成 GIF', options).range, [5, 7])
  assert.deepEqual(choose('把这段做成 GIF', { frames: [{ time: 20 }, { time: 18 }] }).range, [18, 20])
})

test('CLIP-04/05 · match observed cues, never substitute another expression or unverified citation', () => {
  const one = { cues: clips.slice(0, 2) }
  assert.deepEqual(choose('把他笑的那段做成动图', one).range, [5, 7])
  assert.equal(choose('把他皱眉的那段做成动图', one).range, undefined)
  const multiple = choose('把微笑做成动图', { cues: clips })
  assert.equal(multiple.range, undefined)
  assert.deepEqual(multiple.candidates, [[5, 7], [12, 15]])
  assert.deepEqual(choose('把第二个做成 GIF', { candidates: multiple.candidates }).range, [12, 15])
  assert.equal(choose('把第三个做成 GIF', { candidates: multiple.candidates }).range, undefined)
  assert.deepEqual(choose('把这段做成动图', { candidates: [[18, 19]] }).range, [18, 19])
})

test('CLIP-06 · an invalid explicit request never falls through to an unrelated selection', () => {
  for (const text of ['00:09 到 00:06', '00:09..00:09', '00:06 到 02:00', '90秒', '00:75', '-2秒到3秒', '45秒到46秒', '00:03到00:40']) {
    const result = choose(text, { clip: { start: 1, end: 3 }, cues: clips })
    assert.equal(result.range, undefined, text)
    assert.ok(result.message, text)
  }
})
