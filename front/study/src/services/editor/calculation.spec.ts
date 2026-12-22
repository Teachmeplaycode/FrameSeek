import { CompletionContext } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { calculate, MAX_OUTPUT } from './calculate'
import { countableAnswer, editableCalculations, formatCalculation, photoParts, PHOTO_LINE, submittedAnswer } from './answerBlocks'
import { continueAfterBlock, insertAnswerBlock, formatProse } from './answerTransactions'
import { EditorState as DocumentState, TextSelection } from 'prosemirror-state'
import { answerSchema, answerPhoto, readAnswer, writeAnswer } from '../questions/mathDocument'
import { applyEditorCommand } from './answerEditorCommands'
import { codeSource } from './codeCompletion'

afterEach(() => vi.unstubAllGlobals())

describe('local suggestions', () => {
  async function suggest(doc: string, file: string, peers = '', readonly = false) {
    const state = EditorState.create({ doc, extensions: [EditorState.readOnly.of(readonly)] })
    const result = await codeSource(file, () => peers)(new CompletionContext(state, doc.length, false))
    return result?.options.map(item => item.label) ?? []
  }

  it('suggests Java members and reuses methods from supporting files', async () => {
    expect(await suggest('int f(String a) { a.', 'Lcs.java')).toContain('charAt')
    expect(await suggest('int[] counts; counts.', 'Lcs.java')).toContain('length')
    expect(await suggest('Student s; s.', 'App.java', 'public class Student { public String getName() {')).toContain('getName')
    expect(await suggest('@En', 'App.java')).toContain('EnableCaching')
    expect(await suggest('String a; a.', 'App.java', '', true)).toEqual([])
  })

  it('provides snippets, words and collection operations in several languages', async () => {
    expect(await suggest('for', 'python')).toContain('for')
    expect(await suggest('total_count=3\nto', 'python')).toContain('total_count')
    expect(await suggest('std::vector<int> v; v.', 'cpp')).toContain('push_back')
    expect(await suggest('console.', 'calc.js')).toContain('log')
    expect(await suggest('SEL', 'query.sql')).toContain('SELECT')
    expect(await suggest('<dep', 'pom.xml')).toContain('<dependency')
  })
})

describe('calculation output', () => {
  it('can reload persisted code while filtering unsupported languages and preserving literal fences', () => {
    const python = 'print(6 * 7)'
    const js = '/*\n```\n*/\nconsole.log(7)'
    const answer = ['步骤', formatCalculation(python, 'python'), '```java\nint n;\n```', formatCalculation(js, 'javascript')].join('\n')
    expect(editableCalculations(answer).map(({ lang, code }) => [lang, code])).toEqual([['python', python], ['javascript', js]])
    expect(editableCalculations('~~~c++\nint main() {}\n~~~')[0]?.lang).toBe('cpp')
    expect(editableCalculations('```js\n' + 'a'.repeat(24001) + '\n```')).toEqual([])
    expect(editableCalculations('```js\nconst unfinished = 1')).toEqual([])
  })

  it('keeps literal dollar signs in code alongside typeset math', () => {
    const python = 'print("$x$")'
    const text = '推导 $x$ 后\n' + formatCalculation(python, 'python')
    const saved = writeAnswer(readAnswer(text).content)
    expect(saved).toContain('\\(x\\)')
    expect(editableCalculations(saved)[0]?.code).toBe(python)
  })

  it('inserts a live block at a prose selection and writes output below it without changing its neighbors', () => {
    const doc = readAnswer('过程?结论', false)
    const start = DocumentState.create({ doc, selection: TextSelection.create(doc, 3, 4) })
    const node = answerSchema.nodes.calculation!.create({ lang: 'python', code: 'print(22)\n' })
    const next = start.apply(insertAnswerBlock(start, node))
    expect(next.doc.childCount).toBe(3)
    expect(next.doc.child(1).attrs.code).toBe('print(22)\n')
    const saved = writeAnswer(next.doc.content)
    expect(saved).toBe('过程\n```python\nprint(22)\n\n```\n结论')
    expect(readAnswer(saved, false).child(1).attrs.code).toBe('print(22)\n')
    const result = next.apply(continueAfterBlock(next, next.doc.firstChild!.nodeSize, '22\nOK'))
    expect(writeAnswer(result.doc.content)).toBe(saved.replace('结论', '22\nOK\n结论'))
    const command = formatProse(result, range => applyEditorCommand(range, 'bold'))
    expect(writeAnswer(command!.doc.content)).toContain('OK****\n结论')
    expect(command!.doc.child(1)).toBe(next.doc.child(1))
  })

  it('inserts between existing paragraphs without adding blank lines', () => {
    for (const [text, pos] of [['前文\n后文', 3], ['前文\n后文', 5], ['前文\n\n后文', 5]] as const) {
      const doc = readAnswer(text, false)
      const start = DocumentState.create({ doc, selection: TextSelection.create(doc, pos) })
      const node = answerSchema.nodes.calculation!.create({ lang: 'javascript', code: '1 + 1' })
      const next = start.apply(insertAnswerBlock(start, node))
      expect(writeAnswer(next.doc.content)).toBe('前文\n' + formatCalculation('1 + 1', 'javascript') + '\n后文')
      expect(next.selection.$from.parent.textContent).toBe('后文')
      expect(next.selection.$from.parentOffset).toBe(0)
    }
  })

  it('omits formatting metadata from the answer count and keeps the source code', () => {
    const empty = formatCalculation('', 'python')
    const code = formatCalculation('1 + 1', 'javascript')
    const text = [empty, '计算', code, PHOTO_LINE].join('\n')
    expect(countableAnswer(text, true).trim()).toBe('计算\n1 + 1')
    expect(submittedAnswer('short', text)).toBe(['', '计算', code, PHOTO_LINE].join('\n'))
    expect(submittedAnswer('code', text)).toBe(text)
  })

  it('round-trips ordered pictures and code with literal photo labels and nested fences', () => {
    const image = 'data:image/jpeg;base64,AAAA'
    const code = '/*\n```\n' + PHOTO_LINE + '\n*/\nconsole.log("$x$")'
    const before = '思路\n' + formatCalculation(code, 'javascript')
    const text = [before, PHOTO_LINE, '结论'].join('\n')
    const doc = readAnswer(text, false, image)
    expect(doc.content.content.map(n => n.type.name)).toEqual(['paragraph', 'calculation', 'photo', 'paragraph'])
    expect(doc.child(1).attrs.code).toBe(code)
    expect(answerPhoto(doc)).toBe(image)
    expect(writeAnswer(doc.content)).toBe(text)
    expect(photoParts(text)).toEqual([before, '结论'])
    expect(answerPhoto(readAnswer(text, false))).toBe('')
    expect(submittedAnswer('short', formatCalculation('  ', 'python'))).toBe('')
    expect(submittedAnswer('short', ['', text, image])).toEqual(['', text, image])
  })

  it('uses just one empty-input run and never offers a failed or oversized stdout as an answer', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    const returns = (verdict: string, output: string) => fetch.mockResolvedValueOnce(Response.json({
      verdict, cases: [{ verdict, output, stderr: 'invalid source' }],
    }))
    returns('executed', '0\n')
    expect(await calculate('python', 'print(0)', signal)).toEqual({ output: '0' })
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      language: 'python', source: 'print(0)', cases: [{ input: '', public: true }],
    })
    returns('runtime_error', 'partial')
    expect(await calculate('cpp', '...', signal)).toEqual({ error: 'invalid source' })
    returns('executed', '1'.repeat(MAX_OUTPUT + 1))
    expect(await calculate('python', '...', signal)).toEqual({ error: expect.stringContaining('输出太长') })
  })
})
