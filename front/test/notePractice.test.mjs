import test from 'node:test'
import assert from 'node:assert/strict'
import { bindPracticeSelection, practiceSelection } from '../src/study/notePractice.mjs'

function excerpt(documentId, text, start) {
  return { text, source: { rootId: 'my-root', documentId, revision: 'my-rev', ranges: [[start, start + text.length]] } }
}

const first = excerpt('my-doc', ' 📔\n\n$x^2$ ', 5)
const second = { ...excerpt('my-doc-2', '```py\nprint(1)\n```', 32),
  assetRefs: [{ path: 'my-figure.png', revision: 'my-file-rev' }],
  images: [{ dataUrl: 'data:image/png;base64,YQ==', alt: '图', path: 'my-figure.png' }] }
const note = { name: '算法', text: first.text + '\n\n' + second.text, sections: [first, second] }

test('multi-document requests preserve formatting but only expose ordinals to the model', () => {
  const { sources, material } = practiceSelection(note, true)
  assert.deepEqual(material.section_lengths, [Array.from(first.text).length, second.text.length])
  assert.equal(material.text, note.text)
  assert.equal(material.images[0].section, 1)
  assert.doesNotMatch(JSON.stringify(material), /my-/)
  assert.deepEqual(sources, [first.source, second.source])
  const previous = { questions: [{ id: 'old' }] }
  const bound = bindPracticeSelection([
    { id: 'new', materialSection: 1, noteSource: first.source },
    { id: 'old', materialSection: 1 }, { id: 'other', materialSection: 0 },
  ], sources, previous, true)
  assert.deepEqual(bound, [{ id: 'new', noteSource: second.source }, { id: 'old' }, { id: 'other', noteSource: first.source }])
  assert.throws(() => bindPracticeSelection([{ id: 'unknown', materialSection: 7 }], sources, null, true))
})

test('stale texts and wrong offsets cannot shift later note citations', () => {
  assert.throws(() => practiceSelection({ ...note, text: note.text.trim() }))
  assert.throws(() => practiceSelection({ ...note, sections: [{ ...first, source: second.source }, second] }))
  const one = practiceSelection({ name: note.name, text: first.text, source: first.source })
  assert.deepEqual(bindPracticeSelection([{ id: 'q' }], one.sources, null, true), [{ id: 'q', noteSource: first.source }])
})
