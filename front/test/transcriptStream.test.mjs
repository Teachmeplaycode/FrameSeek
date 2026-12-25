import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeTranscriptEvent, patchTranscript, speechAt } from '../src/lib/transcriptStream.js'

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
