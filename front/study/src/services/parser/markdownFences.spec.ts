import { describe, expect, it } from 'vitest'
import { fencedBlocks, withoutFencedCode } from './markdownFences'
import { hasAnnotatedSections, parseAnnotatedQuestions } from './annotatedQuestions'
import { parseQuestions } from './questionParser'

describe('Markdown fences', () => {
  it('tracks source offsets including indentation and CRLF without consuming following prose', () => {
    const code = '  1. 示例\r\n~~~\r\n```\r\n\tvalue  '
    const block = '  ````ts example\r\n' + code + '\r\n  ````` '
    const intro = '开头\r\n'
    const text = intro + block + '\r\n结尾'
    expect(fencedBlocks(text)).toEqual([{ start: intro.length, end: intro.length + block.length, language: 'ts', code }])
    expect(withoutFencedCode(text)).toBe(intro + '\r\n结尾')
  })

  it('distinguishes inline ticks and multiple blocks including an unclosed tail', () => {
    const text = '内联 ```示例```\n~~~\n~~~\n```py\n  print(1)\n~~~'
    const blocks = fencedBlocks(text)
    expect(blocks.map(({ code, language }) => [language, code])).toEqual([['', ''], ['py', '  print(1)\n~~~']])
    expect(blocks[1].end).toBe(text.length)
    expect(withoutFencedCode(text)).toBe('内联 ```示例```\n\n')
  })

  it('keeps user text matching a token and restores code in the correct field', () => {
    const code = '  ~~~ts\n\tconst value = 3  \n\n  ~~~'
    const input = '计算题\n4. 求值 \uE0000\uE001\n答案：3\n解析：如下\n' + code
    for (const parse of [parseQuestions, parseAnnotatedQuestions]) {
      expect(parse(input)[0]).toMatchObject({ stem: '求值 \uE0000\uE001', answer: '3', explanation: '如下\n' + code })
    }
    expect(hasAnnotatedSections('~~~\r\n## 选择题\r\n~~~')).toBe(false)
  })

  it('does not start another unnumbered choice from an example after the answer', () => {
    const text = '选择题\n3. 实例？\nA. 甲\nB. 乙\n答案：B\n~~~\n1. 干扰\n答案：假\n~~~\n4. 继续？\nA. 甲\nB. 乙\n答案：A'
    expect(parseQuestions(text).map(q => [q.sourceLabel, q.answer])).toEqual([['选择题 3', 'B'], ['选择题 4', 'A']])
  })
})
