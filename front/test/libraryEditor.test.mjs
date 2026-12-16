import test from 'node:test'
import assert from 'node:assert/strict'
import { isNoteBoard, mediaSpec, noteBlocks, noteLinks, readCode } from '../src/library/editor/markdown.mjs'

test('editing one block preserves all bytes around it, including matching titles, CRLF and CJK', () => {
  const original = '\uFEFF---\r\nname: 测试\r\n---\r\n# 同名\r\n\r\n第一段\r\n\r\n# 同名\r\n💡公式 $x^2$\r\n'
  const { headings, blocks } = noteBlocks(original)
  assert.deepEqual(headings.map(h => h.title), ['同名', '同名'])
  assert.equal(blocks[0].literal, true)
  for (const { start, end, text } of blocks) assert.equal(original.slice(start, end), text)
  const last = blocks.at(-1)
  assert.equal(last.text, '💡公式 $x^2$')
  assert.equal(original.slice(0, last.start) + '第二段' + original.slice(last.end),
    original.replace('💡公式 $x^2$', '第二段'))
})

test('wiki labels and fragments keep exact offsets, code, math and metadata stay literal', () => {
  const sample = [
    '---', 'data: [[不要链接]]', '---', '## [[首页|标题]]',
    '正文 [章节](../笔记.md#两段) `[[非链接]]` $[[公式]]$',
    '![示意图](<图 片.svg>) ![[短片.webm#t=2,7|片段]]',
    '````js', '# 无标题', '```', '[代码](bad.md)', '````',
    '$$', '[[公式]]', '$$', '<!--', '[[注释]]', '-->',
    '~~~', '[[代码]]', '~~~', '末尾 [[中文#小节]]',
  ].join('\n')
  const links = noteLinks(sample)
  assert.deepEqual(links.map(l => [l.target, l.label, l.wiki, l.embed]), [
    ['首页', '标题', true, false], ['../笔记.md#两段', '章节', false, false],
    ['图 片.svg', '示意图', false, true], ['短片.webm#t=2,7', '片段', true, true],
    ['中文#小节', '中文#小节', true, false],
  ])
  assert.equal(sample.slice(links[1].start, links[1].end), '[章节](../笔记.md#两段)')
  assert.equal(noteBlocks(sample).blocks.find(b => b.lang === 'js').code, '# 无标题\n```\n[代码](bad.md)')
})

test('empty, underline and incomplete blocks remain editable', () => {
  assert.deepEqual(noteBlocks('').blocks, [])
  assert.equal(noteBlocks('章节\n===\n内容').blocks[0].text, '章节\n===')
  assert.equal(noteBlocks('~~~py\nprint(1)').blocks[0].code, 'print(1)')
  assert.deepEqual(noteLinks('~~~py\n[[禁用]]'), [])
})

test('only named media types and valid ascending media ranges can be presented', () => {
  assert.deepEqual(mediaSpec('录像.mp4', '录像.mp4#t=0.5,8.25'),
    { mime: 'video/mp4', kind: 'video', start: 0.5, end: 8.25 })
  assert.equal(mediaSpec('讲解.MP3', '讲解.MP3#t=33').start, 33)
  assert.equal(mediaSpec('图.svg', '图.svg').mime, 'image/svg+xml')
  assert.equal(mediaSpec(null, 'https://x/y.png'), null)
  assert.equal(mediaSpec('图.svg.html', '图.svg.html'), null)
  for (const range of ['-1,3', '8,8', '4,1', '1e2,2', '1,2,3', 'Infinity', '']) {
    assert.equal(mediaSpec('片段.mp4', '片段.mp4#t=' + range), null)
  }
})


test('embedded code is read as plain UTF-8 on demand and cannot change the requested root', async () => {
  const text = '<script>throw new Error("literal")</script>\n[[不再解析]]'
  const links = noteLinks('![[示例.py]] ![代码](示例.html)')
  assert.deepEqual(links.map(l => [l.target, l.embed]), [['示例.py', true], ['示例.html', true]])
  const reads = []
  const read = async (rootId, path) => {
    reads.push([rootId, path])
    return { rootId, path, text }
  }
  assert.equal(await readCode(read, 'r1', links[1].target), text)
  for (const path of ['../../test.py', '/outside.js', '.private.py', 'https://example.org/test.py', 'script.exe']) {
    await assert.rejects(readCode(read, 'r1', path), /路径无效/)
  }
  assert.deepEqual(reads, [['r1', '示例.html']])
  for (const patch of [{ text: '\0' }, { text: {} }, { rootId: 'r2' }, { path: '不同文件.py' }]) {
    const mismatch = async (rootId, path) => ({ rootId, path, text, ...patch })
    await assert.rejects(readCode(mismatch, 'r1', links[0].target), /FORMAT/)
  }
  const missing = async () => { throw new Error('NOT_FOUND') }
  await assert.rejects(readCode(missing, 'r1', links[0].target), /NOT_FOUND/)
})

test('board links accept only the existing local video-note route', () => {
  assert(isNoteBoard('#/notes/video-123_4'))
  for (const url of ['#/notes/', '#/notes/a/../../b', '#/notes/x?access=y', 'https://example.org/#/notes/a']) {
    assert.equal(isNoteBoard(url), false)
  }
})
