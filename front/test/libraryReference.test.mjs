import assert from 'node:assert/strict'
import test from 'node:test'
import { bindNoteSources, isRelativePath, noteMaterial, sourceRef, resolveSource } from '../src/library/sources.mjs'

const file = {
  rootId: 'course', documentId: 'lru', revision: 'v1', path: '操作系统/置换.md',
  text: '不进入引用', sections: [{ id: 'algorithm' }],
  assets: [{ id: 'demo', kind: 'video', durationMs: 6000 }, { id: 'chart', kind: 'svg' }],
}

test('citations are portable and contain only explicitly selected identifiers', () => {
  const ref = sourceRef(file)
  assert.deepEqual(ref, { rootId: 'course', documentId: 'lru', revision: 'v1' })
  assert.equal(resolveSource(ref, [file]).status, 'exact')
  assert.deepEqual(resolveSource(ref, []), { status: 'missing' })
  assert.deepEqual(resolveSource(ref, [{ ...file, rootId: 'other' }]), { status: 'missing' })
  assert.equal(resolveSource(ref, [file, file]).status, 'ambiguous')
  assert.equal(resolveSource(ref, [{ ...file, revision: 'v2' }]).status, 'changed')
})

test('material preserves paragraphs and sends code point lengths without local identifiers', () => {
  const ref = { ...sourceRef(file), ranges: [[17, 22], [50, 52]] }
  const text = '页😀\n\n\n\n算法'
  const material = noteMaterial('笔记', text, ref)
  assert.deepEqual(material, { title: '笔记', text, section_lengths: [4, 2] })
  assert.throws(() => noteMaterial('笔记', text.trimEnd().slice(1), ref))
})

test('each generated row uses its own section, independent of order and previous IDs', () => {
  const ref = { ...sourceRef(file), ranges: [[0, 3], [10, 20]] }
  const previous = { questions: [{ id: 'kept' }] }
  const rows = bindNoteSources([
    { id: 'new', materialSection: 1, noteSource: { rootId: 'foreign' } },
    { id: 'kept', materialSection: 0 }, { id: 'revised', materialSection: 0 },
    { id: 'other', noteSource: ref }, { id: 'invalid', materialSection: -1 },
  ], ref, previous, false)
  assert.deepEqual(rows, [
    { id: 'new', noteSource: { ...ref, ranges: [[10, 20]] } },
    { id: 'kept' }, { id: 'revised', noteSource: { ...ref, ranges: [[0, 3]] } },
    { id: 'other' }, { id: 'invalid' },
  ])
})

test('a missing section only falls back to one exclusive selection', () => {
  const ref = { ...sourceRef(file), ranges: [[0, 7]] }
  const row = { id: 'q' }
  assert.deepEqual(bindNoteSources([row], ref, null, true), [{ ...row, noteSource: ref }])
  assert.deepEqual(bindNoteSources([row], ref, null, false), [row])
  assert.deepEqual(bindNoteSources([row], { ...ref, ranges: [[0, 7], [8, 14]] }, null, true), [row])
  assert.deepEqual(bindNoteSources([{ ...row, materialSection: 0, noteSource: ref }], null, null, false), [row])
})

test('an attached clip requires a unique asset in the cited version', () => {
  const ref = sourceRef(file, { sectionId: 'algorithm', assetId: 'demo', startMs: 0, endMs: 6000 })
  assert.deepEqual(resolveSource(ref, [file]), { ...ref, status: 'exact', path: file.path })
  assert.equal(resolveSource(ref, [{ ...file, assets: [] }]).status, 'missing')
  assert.equal(resolveSource(ref, [{ ...file, assets: file.assets.concat(file.assets) }]).status, 'ambiguous')
  for (const mod of [{ endMs: 6001 }, { startMs: -1 }, { startMs: 7000 }, { assetId: 'chart' },
    { endMs: undefined }, { assetId: undefined }, { startMs: 0.5 }]) {
    assert.equal(resolveSource({ ...ref, ...mod }, [file]).status, 'invalid')
  }
})

test('malformed references and absolute paths never produce navigation targets', () => {
  for (const path of ['../x', 'notes/../../x', '/etc', 'C:/x', 'a\\b', 'd//x', '.', '']) {
    assert.equal(isRelativePath(path), false)
    assert.equal(resolveSource(file, [{ ...file, path }]).status, 'invalid')
  }
  for (const ref of [null, {}, { ...file, rootId: '/Users/test' }, { ...file, documentId: '..' }]) {
    assert.equal(resolveSource(ref, [file]).status, 'invalid')
  }
})

test('a move keeps the anchor, while similarly titled or duplicate sections cannot replace it', () => {
  const ref = sourceRef(file, { sectionId: 'algorithm' })
  const moved = { ...file, path: '期末复习/算法.md' }
  const other = { ...file, rootId: 'notes' }
  assert.equal(resolveSource(ref, [other, moved]).path, moved.path)
  assert.equal(resolveSource(ref, [{ ...moved, sections: [{ id: 'other' }] }]).status, 'missing')
  assert.equal(resolveSource(ref, [{ ...moved, sections: [...file.sections, ...file.sections] }]).status, 'ambiguous')
  assert.equal(resolveSource(ref, [{ ...moved, revision: 'v2', sections: [] }]).status, 'changed')
})

test('shared contract example distinguishes renamed, duplicate and replaced records', async () => {
  const { readFile } = await import('node:fs/promises')
  const example = JSON.parse(await readFile(new URL('../../docs/development/note-reference-example.json', import.meta.url)))
  const doc = { rootId: '1', documentId: '2', revision: '3', path: example.path }
  const ref = sourceRef(doc)
  const moved = { ...doc, path: example.moved }
  assert.equal(resolveSource(ref, [doc]).status, 'exact')
  assert.equal(resolveSource(ref, [moved]).status, 'exact')
  assert.equal(resolveSource(ref, [{ ...doc, revision: '4' }]).status, 'changed')
  assert.equal(resolveSource(ref, [{ ...doc, documentId: '9' }]).status, 'missing')
  assert.equal(resolveSource(ref, [doc, moved]).status, 'ambiguous')
  const offset = example.text.indexOf(example.excerpt)
  const ranges = [[offset, offset + example.excerpt.length]]
  assert.deepEqual(noteMaterial('课程', example.excerpt, { ...ref, ranges }).section_lengths, [Array.from(example.excerpt).length])
})
