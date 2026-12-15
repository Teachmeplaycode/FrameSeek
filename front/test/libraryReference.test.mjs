import assert from 'node:assert/strict'
import test from 'node:test'
import { isRelativePath, sourceRef, resolveSource } from '../src/library/sources.mjs'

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
