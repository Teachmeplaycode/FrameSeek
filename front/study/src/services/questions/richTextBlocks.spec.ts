import { describe, expect, it } from 'vitest'
import { hasRichMarkdownBlocks, normalizeRichQuestionText, parseRichTextBlocks, reconstructFlattenedTables } from './richTextBlocks'

describe('rich question blocks', () => {
  it.each([
    '题干\n｜算法｜耗时｜\n｜ - ｜ :-: ｜\n｜归并｜$O(n \\log n)$｜',
    'a | b\r\n:- | -:\r\n1 | 2',
    '如下表：| a | b |\n|-|-|\n|1|2|',
    '~~~\n|例|子|\n|-|-|\n~~~',
    '普通行\n|---|---|',
    '只有 $|x|$\n---|---',
  ])('detects exactly what the renderer will parse in %s', text => {
    const blocks = parseRichTextBlocks(text)
    expect(hasRichMarkdownBlocks(text)).toBe(blocks.some(block => block.kind !== 'text'))
    expect(normalizeRichQuestionText(text)).toBe(text)
  })

  it('keeps glued prose, pipe escapes and complete TeX in separate cells', () => {
    const text = String.raw`如下表：｜名称｜复杂度｜值｜
｜ - ｜ :-: ｜ -: ｜
｜A\|B｜$O(n \log n)$｜$|x| + \|v\|$｜
｜甲\｜乙｜\(P(A|B)\)｜末尾\|
请计算 $|x|$。`
    expect(parseRichTextBlocks(text)).toEqual([
      { kind: 'text', text: '如下表：' },
      { kind: 'table', headers: ['名称', '复杂度', '值'], rows: [
        ['A|B', '$O(n \\log n)$', '$|x| + \\|v\\|$'],
        ['甲｜乙', '\\(P(A|B)\\)', '末尾|'],
      ] },
      { kind: 'text', text: '请计算 $|x|$。' },
    ])
  })

  it('still wraps program lines containing logical OR', () => {
    const code = 'int a = 0;\nif (a || b) {\nreturn a;\n}'
    expect(parseRichTextBlocks(normalizeRichQuestionText(code))).toEqual([{ kind: 'code', language: 'text', code }])
  })

  it('keeps adjacent tables separate and leaves fenced examples literal', () => {
    const table = '|a|b|\n|-|-|\n|1|2|'
    const text = table + '\n' + table + '\n~~~\n' + table + '\n~~~'
    expect(parseRichTextBlocks(text).map(block => block.kind)).toEqual(['table', 'table', 'code'])
  })
})

describe('flattened Word tables', () => {
  it.each([
    [['层次', '主要功能'], ['应用层', '提供网络服务'], ['传输层', '端到端传输']],
    [['调度算法', '特点', '缺点'], ['先来先服务', '简单公平', '长作业优先'], ['短作业优先', '周转时间短', '可能饥饿']],
    [['比较项目', 'TCP', 'UDP'], ['连接方式', '面向连接', '无连接'], ['可靠性', '可靠', '不可靠']],
    [['协议', '是否连接', '可靠性'], ['TCP', '是', '可靠'], ['UDP', '否', '不可靠']],
    [['进程', '到达时间'], ['P1', '0'], ['P2', '1']],
  ])('recovers complete rows under %j', (headers, first, second) => {
    const text = '见下表：\n' + [...headers, ...first, ...second].join('\n\n') + '\n请比较。'
    const result = reconstructFlattenedTables(text)
    expect(parseRichTextBlocks(result)).toEqual([
      { kind: 'text', text: '见下表：' },
      { kind: 'table', headers, rows: [first, second] },
      { kind: 'text', text: '请比较。' },
    ])
    expect(reconstructFlattenedTables(result)).toBe(result)
  })

  it('keeps unpunctuated instructions outside the recovered data', () => {
    const text = '如下表\n层次\n主要功能\n网络层\n选路\n传输层\n可靠传输\n请比较'
    expect(reconstructFlattenedTables(text)).toBe('如下表\n| 层次 | 主要功能 |\n| --- | --- |\n| 网络层 | 选路 |\n| 传输层 | 可靠传输 |\n请比较')
  })

  it.each([
    '选项\n答案\n1\n2\n3\n4',
    '算法\n特点\n（1）\n先来先服务\n（2）\n短作业优先',
    '选项\n答案\nA\nB\nC\nD',
    '以下说法\n哪项正确\nA. 甲\nB. 乙\nC. 丙\nD. 丁',
    '知识点\n比较方法\n网络层\n传输层\n应用层\n物理层',
    '算法\n特点\nA\n先来先服务\nB\n短作业优先',
    '算法\n特点\n先来先服务\n简单\n短作业优先',
    '层次\n功能\n网络层\n路由选择',
    '｜表头｜值｜\n｜-｜-｜\n｜甲｜乙｜\n层次\n功能\n网络层\n路由\n传输层\n传输',
    'x | y\n---|---\nint | 1;\nint | 2;\nint | 3;\nint | 4;',
  ])('preserves options, prose, incomplete and existing tables in %s', text => {
    expect(normalizeRichQuestionText(text)).toBe(text)
  })
})
