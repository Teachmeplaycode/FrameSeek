import test from 'node:test'
import assert from 'node:assert/strict'
import { noteBlocks } from '../src/library/editor/markdown.mjs'
import { parseCanvas, embedTemplates, parseQuiz, answerQuiz, quizKey, fence } from '../src/library/embeds/blocks.mjs'

test('templates round-trip Markdown and leave adjacent blocks intact', () => {
  for (const item of embedTemplates) {
    const source = '标题\n\n' + item.create() + '\n\n后记'
    const [, block] = noteBlocks(source).blocks
    assert.equal(block.lang, 'frameseek-' + item.id)
    const data = item.id === 'canvas' ? parseCanvas(block.code) : parseQuiz(block.code)
    assert.ok(data)
    assert.equal(fence(item.id, data), source.slice(block.start, block.end))
  }
})

test('JSON Canvas preserves custom fields and refuses links to external resources and unknown endpoints', () => {
  const node = { id: 'a', x: -15, y: 0, width: 200, height: 130, type: 'text', text: '<script>', color: '2' }
  const data = { nodes: [node], edges: [], custom: true }
  assert.deepEqual(parseCanvas(JSON.stringify(data)), data)
  for (const bad of [
    { nodes: [{ ...node, type: 'file', file: '/private' }] },
    { nodes: [node, node] }, { nodes: [{ ...node, width: '20px' }] },
    { ...data, edges: [{ id: '1', fromNode: 'a', toNode: 'unknown' }] },
  ]) assert.equal(parseCanvas(JSON.stringify(bad)), null)
})

test('inline attempts record only option index, correctness and time for the exact account and document', async t => {
  const rows = new Map()
  globalThis.localStorage = { getItem: key => rows.get(key), setItem: (key, value) => rows.set(key, value) }
  t.after(() => { delete globalThis.localStorage })
  const text = embedTemplates[1].create()
  const quiz = parseQuiz(noteBlocks(text).blocks[0].code)
  assert.equal(parseQuiz(JSON.stringify({ ...quiz, answer: 10 })), null)
  const doc = { rootId: 'r', documentId: 'd', revision: 'v1', text }
  const api = { hosted: true, scope: 'one', readById: async () => doc }
  await answerQuiz(api, doc, 0, quiz, 1)
  const attempts = await answerQuiz(api, doc, 0, quiz, 0)
  assert.deepEqual(attempts.map(a => a.correct), [false, true])
  assert.equal(rows.get(quizKey({ ...api, scope: 'two' }, doc, 0, quiz)), undefined)
  assert.equal(rows.get(quizKey(api, doc, 100, quiz)), undefined)
  await assert.rejects(answerQuiz(api, { ...doc, revision: 'old' }, 0, quiz, 0))
  assert.doesNotMatch(JSON.stringify([...rows]), /候鸟|季节|question/)
})
