import test from 'node:test'
import assert from 'node:assert/strict'
import { editTranscript, mergeTranscriptEvent, patchTranscript, speechAt } from '../src/lib/transcriptStream.js'

const identity = { job_id: 'video', source: 'speech', run_id: 'attempt1' }
const start = { seq: 0, type: 'transcript', status: 'running', count: 0, coverage: {
  ...identity, version: 1, revision: 0, read: [], indexed: [], transcribed: [], silence: [], failed: [],
} }
const delta = (seq, revision, additions, patch) => ({
  seq, type: 'transcript', status: 'running',
  coverage: { ...identity, version: 1, delta: true, revision, ...additions },
  ...(patch && { patch: { ...identity, revision, ...patch } }),
})
const block = (seq, revision, from, text) => delta(seq, revision, {
  transcribed: [[from, from + 10]], indexed: [[from, from + 10]],
}, { start: from, end: from + 10, segments: [{ start: from + 1, end: from + 2, text }] })
const merge = (before, event) => mergeTranscriptEvent(before, event, 'video')

test('third then first leaves a hole; a replacement affects just its own range', () => {
  const read = merge(start, delta(1, 0, { read: [[0, 30]] }))
  const third = merge(read, block(2, 1, 20, '三'))
  const first = merge(third, block(3, 2, 0, '一'))
  const ready = patchTranscript(null, first)
  assert.deepEqual(ready.segments.map(x => x.text), ['一', '三'])
  assert.deepEqual(first.coverage.indexed, [[0, 10], [20, 30]])
  assert.deepEqual(third.coverage.indexed, [[20, 30]])
  assert.equal(speechAt(first.coverage, 10), 'read')
  assert.equal(speechAt(first.coverage, 20), 'indexed')
  assert.equal(speechAt(first.coverage, 30), 'pending')
  const updated = merge(first, block(4, 3, 20, '新三'))
  const corrected = patchTranscript(ready, updated)
  assert.deepEqual(corrected.segments.map(x => x.text), ['一', '新三'])
  assert.equal(corrected.segments[0], ready.segments[0])
  assert.equal(patchTranscript(corrected, updated), corrected)
  assert.deepEqual(merge(updated, block(5, 4, 10, '二')).coverage.indexed, [[0, 30]])
})

test('other jobs, stale sequences, stale revisions, stale attempts and mismatched material are ignored', () => {
  const first = merge(start, block(1, 1, 0, '一'))
  const later = block(2, 2, 10, '二')
  for (const foreign of [{ job_id: 'other' }, { run_id: 'late' }, { source: 'screen' }, { revision: 0 }]) {
    assert.equal(merge(first, { ...later, coverage: { ...later.coverage, ...foreign } }), first)
    assert.equal(merge(first, { ...later, patch: { ...later.patch, ...foreign } }), first)
  }
  assert.equal(merge(first, { ...later, seq: 1 }), first)
  const retry = merge(first, { ...start, seq: 5, coverage: { ...start.coverage, run_id: 'attempt2' } })
  assert.equal(merge(retry, { ...later, seq: 6 }), retry)
  assert.deepEqual(patchTranscript(patchTranscript(null, first), retry).segments, [])
})

test('missed updates require a fresh GET; cached patches replay against that snapshot in order', () => {
  const first = merge(start, block(1, 1, 0, '一'))
  const second = merge(first, block(2, 2, 10, '二'))
  const third = merge(first, block(3, 3, 20, '三'))
  assert.equal(patchTranscript(patchTranscript(null, first), third), null)
  const restored = patchTranscript(null, second)
  assert.deepEqual(patchTranscript(restored, third).segments.map(x => x.text), ['一', '二', '三'])
  assert.equal(patchTranscript(restored, first), restored)
  let many = start
  for (let i = 1; i <= 25; i++) many = merge(many, block(i, i, i * 10, String(i)))
  assert.equal(many.patches.length, 16)
  assert.equal(patchTranscript(null, many), null)
})

test('reported silence, failed blocks and legacy snapshots retain their distinct meaning', () => {
  const failed = merge(start, delta(1, 1, { failed: [[0, 10]] }, { start: 0, end: 10, segments: [] }))
  const silent = merge(failed, delta(2, 2, { silence: [[10, 20]] }, { start: 10, end: 20, segments: [] }))
  assert.equal(speechAt(silent.coverage, 9), 'failed')
  assert.equal(speechAt(silent.coverage, 11), 'silence')
  const legacy = { type: 'transcript', status: 'done', count: 1 }
  assert.deepEqual(merge(null, legacy), legacy)
})

test('adding a bridge across two ranges preserves later disjoint intervals', () => {
  let current = start
  for (const [index, from] of [0, 20, 40, 60, 10].entries()) {
    current = merge(current, block(index + 1, index + 1, from, String(from)))
  }
  assert.deepEqual(current.coverage.indexed, [[0, 30], [40, 50], [60, 70]])
})

test('manual edits update matched rows only and do not regress to an earlier review', () => {
  const ready = patchTranscript(null, merge(merge(start, block(1, 1, 0, '一')), block(2, 2, 10, '二')))
  const edit = {
    entity_review: { revision: 2, suggestions: [] },
    segments: [{ ...ready.segments[0], original_text: '一', text: '壹' }, { start: 11, end: 18, text: '时间不符' }],
  }
  const result = editTranscript(ready, edit)
  assert.equal(result.entity_review, edit.entity_review)
  assert.equal(result.segments[0].text, '壹')
  assert.equal(result.segments[1], ready.segments[1])
  assert.equal(editTranscript(result, { ...edit, entity_review: { revision: 1 } }), result)
})

test('same-timestamp utterances keep distinct identities when an edit is applied and undone', () => {
  const first = { start: 0, end: 2, text: '这里是月一' }
  const second = { ...first, text: '另一位发言者' }
  const correction = { ...first, original_text: first.text, text: '这里是乐毅' }
  const detail = { entity_review: { revision: 1 }, segments: [correction] }
  const edited = editTranscript({ segments: [first, second] }, detail)
  assert.deepEqual(edited.segments, [correction, second])
  const undone = editTranscript(edited, { entity_review: { revision: 2 }, segments: [first] })
  assert.deepEqual(undone.segments, [first, second])
})

test('a user edit without original text replaces only the unique matching interval after a late correction', () => {
  const first = { start: 3, end: 5, text: '第一段已就绪' }
  const middle = { start: 13, end: 15, text: '补齐第二段并校正' }
  const last = { start: 23, end: 25, text: '第三段已就绪' }
  const before = { segments: [first, middle, last], entity_review: { revision: 1 } }
  const chosen = { ...middle, text: '保留用户选择' }
  const detail = { entity_review: { revision: 2 }, segments: [chosen] }
  const edited = editTranscript(before, detail)
  assert.deepEqual(edited.segments, [first, chosen, last])
  assert.equal(edited.entity_review.revision, 2)
  assert.equal(edited.segments[0], first)
  assert.equal(edited.segments[2], last)
  assert.equal(before.segments[1], middle)
  assert.equal(editTranscript(edited, { entity_review: { revision: 1 }, segments: [middle] }), edited)
  assert.equal(editTranscript(edited, { ...detail, segments: [middle] }), edited)
})

test('time alone cannot override an explicit original, ambiguous speakers or competing edits', () => {
  const row = { start: 13, end: 15, text: '第一位' }
  const other = { ...row, text: '第二位' }
  const corrected = { ...row, original_text: '原话' }
  const change = { ...row, text: '待应用' }
  for (const [segments, changes] of [
    [[row, other], [change]],
    [[other, row], [change]],
    [[row], [change, other]],
    [[row], [{ ...change, original_text: '别人的原话' }]],
    [[corrected], [change]],
    [[row], [{ ...change, end: 15 + 1 / 16000 }]],
  ]) {
    const result = editTranscript({ segments }, { entity_review: { revision: 2 }, segments: changes })
    assert.deepEqual(result.segments, segments)
  }
})

test('replaying the same revision cannot replace a previously confirmed correction', () => {
  const row = { start: 0, end: 1, text: '乐毅', original_text: '月一' }
  const saved = { segments: [row], entity_review: { revision: 3 } }
  assert.equal(editTranscript(saved, { entity_review: { revision: 3 }, segments: [{ ...row, text: '过期值' }] }), saved)
})
