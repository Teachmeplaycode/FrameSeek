import test from 'node:test'
import assert from 'node:assert/strict'
import { parseOutline, selectedSections, previewEdit, applyEdit } from '../src/library/outline/outline.js'

const source = '\uFEFF---\r\ntitle: 🥑\r\n---\r\n# 根\r\n## 同名 ##\r\n批注 A\r\n## 同名\r\n<!-- 手写批注 -->\r\n### 子节\r\n![图](a.svg)\r\n# 末章'
const { nodes, roots } = parseOutline(source)
const [root, first, second, child, last] = nodes

test('UTF-16 offsets disambiguate same titles and preserve exact source including CRLF', () => {
  assert.deepEqual(nodes.map(n => n.title), ['根', '同名', '同名', '子节', '末章'])
  assert.deepEqual(roots, [root, last])
  assert.deepEqual(root.children, [first, second])
  assert.equal(second.offset, source.lastIndexOf('## 同名'))
  assert.equal(second.end, last.offset)
  assert.equal(first.line, 5)
})

test('a section includes its descendants only once in practice materials', () => {
  const selected = selectedSections(source, [child.offset, second.offset, first.offset])
  assert.deepEqual(selected.map(n => n.offset), [first.offset, second.offset])
  assert.equal(selected[1].text, source.slice(second.offset, last.offset))
})

test('labels inside long, tilde, indented and unclosed code fences or comments stay untouched', () => {
  const text = '# 文档\n````js\n```\n# not a title\n````\n  ~~~\n### fake\n~~~\n    # code\n<!--\n## note\n-->\n# 结束\n```\n# fake'
  assert.deepEqual(parseOutline(text).nodes.map(n => n.title), ['文档', '结束'])
})

test('rename only the targeted title and keep ATX suffix, whitespace and annotations', () => {
  const plan = previewEdit(source, 2, { offset: first.offset, title: '进程' })
  assert.equal(applyEdit(plan, source, 2), source.replace('同名', '进程'))
  assert.equal(plan.before, '## 同名 ##')
  assert.equal(plan.after, '## 进程 ##')
  assert.throws(() => applyEdit(plan, source, 3), /变化/)
  assert.throws(() => applyEdit(plan, source + '!', 2), /变化/)
  assert.throws(() => previewEdit(source, 2, { offset: first.offset, title: 'x\n# y' }))
})

test('reparent a subtree, shifting only real heading levels and preserving the last newline policy', () => {
  const plan = previewEdit(source, 2, { offset: second.offset, target: last.offset, placement: 'inside' })
  assert.equal(plan.nextText, source.slice(0, second.offset) + '# 末章\r\n' + source.slice(second.offset, last.offset - 2))
  assert.ok(!plan.nextText.includes('\n\n'))
  assert.equal(applyEdit(plan, source, 2), plan.nextText)
  const moved = previewEdit(source, 2, { offset: second.offset, target: first.offset, placement: 'inside' })
  assert.equal(moved.nextText, source.replace('## 同名\r', '### 同名\r').replace('### 子节', '#### 子节'))
  assert.throws(() => previewEdit(source, 2, { offset: second.offset, target: child.offset, placement: 'inside' }), /自身/)
})

test('reorder at the same level, including from end of file to first heading', () => {
  const text = '# A\na\n# B\nb'
  assert.equal(previewEdit(text, 1, { offset: 6, target: 0, placement: 'before' }).nextText, '# B\nb\n# A\na')
  assert.equal(previewEdit(text, 1, { offset: 0, target: 6, placement: 'after' }).nextText, '# B\nb\n# A\na')
})

test('invalid, unchanged and too-deep edits cannot be applied', () => {
  const text = '# A\n###### B\n# C\n'
  assert.throws(() => previewEdit(text, 1, { offset: 0, target: 13, placement: 'inside' }), /六级/)
  assert.throws(() => previewEdit(text, 1, { offset: 123, title: 'Oops' }))
  assert.throws(() => previewEdit(text, 1, { offset: 0, title: 'A' }))
  assert.throws(() => previewEdit(text, 1, { offset: 0, title: '  ' }))
})

test('single-line Setext headings support moving under a deeper section', () => {
  const text = '标题\n===\n正文\n# A\n## B\n'
  const { nodes } = parseOutline(text)
  assert.equal(nodes[0].level, 1)
  assert.equal(previewEdit(text, 1, { offset: 0, target: nodes[2].offset, placement: 'inside' }).nextText,
    '# A\n## B\n### 标题\n正文\n')
})

test('moving an unclosed fence cannot silently swallow other chapters', () => {
  const text = '# A\n# B\n```\n# 假标题'
  assert.throws(() => previewEdit(text, 3, { offset: 4, target: 0, placement: 'before' }), /结构/)
})

test('a duplicate title preview distinguishes two sections by their first lines', () => {
  const text = '# 相同\nA\n# 相同\nB\n'
  const [a, b] = parseOutline(text).nodes
  const plan = previewEdit(text, 1, { offset: a.offset, target: b.offset, placement: 'after' })
  assert.notEqual(plan.before, plan.after)
  assert.equal(plan.nextText, '# 相同\nB\n# 相同\nA\n')
})

test('empty ATX headers accept a title with the original delimiter intact', () => {
  for (const [input, expected] of [['##', '## A'], ['## ', '## A'], ['## ###', '## A ###']]) {
    assert.equal(previewEdit(input, 1, { offset: 0, title: 'A' }).nextText, expected)
  }
})
