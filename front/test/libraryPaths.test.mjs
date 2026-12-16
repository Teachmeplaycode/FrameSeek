import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveNotePath, noteTarget, tagsIn } from '../src/library/paths.mjs'

test('note links stay in the selected root', () => {
  assert.equal(resolveNotePath('笔记/索引.md', '帧寻-子页.md#概述'), '笔记/帧寻-子页.md')
  assert.equal(resolveNotePath('笔记/子目录/索引.md', '../帧寻.md'), '笔记/帧寻.md')
  assert.equal(resolveNotePath('笔记/索引.md', 'my%20note.md'), '笔记/my note.md')
  assert.equal(resolveNotePath('笔记/索引.md', '/etc/passwd'), null)
  assert.equal(resolveNotePath('笔记/索引.md', '%2e%2e/%2e%2e/secret.md'), null)
  assert.equal(resolveNotePath('笔记/索引.md', 'https://example.com/a.md'), null)
  assert.equal(resolveNotePath('笔记/索引.md', '%2e%2e/读我.md'), '读我.md')
  for (const illegal of ['file:/a', '%2f%2fremote', 'a%00b', '..%5Coutside.md', 'C:/data', 'a/%', '.private/file', '../..%2fx']) {
    assert.equal(resolveNotePath('笔记/索引.md', illegal), null)
  }
})

test('wiki links are resolved relative to the article, fragments never participate in file lookup', () => {
  const from = '鸟类/观察.md'
  assert.deepEqual(noteTarget(from, '巢箱#%E6%97%B6%E9%97%B4', true), { path: '鸟类/巢箱.md', heading: '时间' })
  assert.deepEqual(noteTarget(from, '#时间', true), { path: from, heading: '时间' })
  assert.equal(noteTarget(from, 'a#%'), null)
  assert.deepEqual(tagsIn('# 标题\n#观测 #鸟类 #观测，鸟#巢 https://x/#foo'), ['观测', '鸟类'])
})
