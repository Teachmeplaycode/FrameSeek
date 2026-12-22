import { CompletionContext } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { calculate, calculationBlocks, formatCalculation, insertCalculation, MAX_OUTPUT } from './calculate'
import { readAnswer, writeAnswer } from '../questions/mathDocument'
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
    const expected = [{ lang: 'python', code: python, number: 1 }, { lang: 'javascript', code: js, number: 3 }]
    expect(calculationBlocks(answer, false)).toEqual(expected)
    expect(calculationBlocks(answer, true)).toEqual(expected.slice(1))
    expect(calculationBlocks('~~~c++\nint main() {}\n~~~', false)).toEqual([{ lang: 'cpp', code: 'int main() {}', number: 1 }])
    expect(calculationBlocks('```js\n' + 'a'.repeat(24001) + '\n```', true)).toEqual([])
  })

  it('keeps literal dollar signs in code alongside typeset math', () => {
    const python = 'print("$x$")'
    const text = '推导 $x$ 后\n' + formatCalculation(python, 'python')
    const saved = writeAnswer(readAnswer(text).content)
    expect(saved).toContain('\\(x\\)')
    expect(calculationBlocks(saved, false)[0]?.code).toBe(python)
  })

  it('replaces only the selected range and preserves text on both sides of a code block', () => {
    const result = insertCalculation({ text: '合计 ? ms', start: 3, end: 4 }, '22', false)
    expect(result).toEqual({ text: '合计 22 ms', start: 5, end: 5 })
    const code = formatCalculation('print(22)\n', 'python')
    const next = insertCalculation({ text: '过程结论', start: 2, end: 2 }, code, true)
    expect(next.text).toBe('过程\n```python\nprint(22)\n```\n结论')
    expect(next.text.slice(next.start)).toBe('结论')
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
