import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import MathText from './MathText.vue'
import { normalizeRichQuestionText, reconstructFlattenedTables } from '../services/questions/richTextBlocks'
import { studyMathParts } from '../services/questions/mathText'

function render(text: string, mathOnly = false, infer = true) {
  return mount(MathText, { props: { text, mathOnly, infer } })
}

describe('study math rendering', () => {
  it('keeps examples literal across normalization and long, tilde or unfinished fences', () => {
    const body = '标题\n进程\n1\n2\n3\n4\n```\n$x_1$\n  2. 示例'
    for (const fence of ['~~~', '````']) {
      const text = '读程序\n' + fence + 'text\n' + body + '\n' + fence + fence[0] + '\n计算 $x+1$'
      expect(normalizeRichQuestionText(text)).toBe(text)
      const wrapper = render(text)
      expect(wrapper.get('pre code').element.textContent).toBe(body)
      expect(wrapper.findAll('math')).toHaveLength(1)
    }
    expect(render('~~~txt\n' + body).get('code').element.textContent).toBe(body)
  })

  it('typesets unmarked textbook equations while preserving the Chinese question', () => {
    const text = '设区域D由y=x²（0≤x≤1）、y轴及y=1围成。'
    const wrapper = render(text)
    expect(wrapper.findAll('annotation').map((el) => el.text())).toEqual(['y=x²', '0≤x≤1', 'y=1'])
    expect(wrapper.find('msup').exists()).toBe(true)
    expect(wrapper.text()).toContain('、y轴及')
    for (const part of studyMathParts(text)) expect(text.slice(part.start, part.end)).toBe(part.source)
  })

  it('uses KaTeX for all four delimiters and preserves ranges and source text', () => {
    const text = String.raw`所以 $V=1$，\(x^2\)，$$\frac{4\pi}{5}$$ 和 \[\int_0^1 x^2\,dx\]。`
    const parts = studyMathParts(text)
    expect(parts.map((part) => part.source).join('')).toBe(text)
    expect(parts.filter((part) => part.type === 'math').map((part) => part.display)).toEqual([false, false, true, true])
    expect(render(text).findAll('math')).toHaveLength(4)
  })

  it('renders raw answers and independent TeX lines without converting prose into math', () => {
    expect(render(String.raw`\frac{4\pi}{5}`, true).find('.katex-display mfrac').exists()).toBe(true)
    expect(render('体积为零', true).text()).toBe('体积为零')
    expect(render('No solution', true).find('math').exists()).toBe(false)
    expect(render('因此\n' + String.raw`V=\pi\int_0^1(1-x^4)\,dx`).findAll('math')).toHaveLength(1)
  })

  it('preserves unfinished formulas and escapes untrusted input as ordinary text', () => {
    const invalid = String.raw`$\frac{1}{2$`
    expect(render(invalid).text()).toBe(invalid)
    expect(render('结果 $x^2 未完成').text()).toBe('结果 $x^2 未完成')
    const wrapper = render('<img src=x> '+String.raw`$\href{javascript:alert(1)}{x}$`)
    expect(wrapper.find('img, a').exists()).toBe(false)
    expect(wrapper.text()).toContain('<img src=x>')
  })

  it('keeps prose, prices, URLs and code literal outside explicit math', () => {
    const text = '2026-12-05 costs $20; 5/10. `x=2`\nhttps://example.org/x=2'
    expect(render(text, false, false).find('math').exists()).toBe(false)
    expect(render('```js\nx=2\n``` 与 https://example.org/x=2').find('math').exists()).toBe(false)
    expect(render(text + ' 公式 $a=1$', false, false).findAll('math')).toHaveLength(1)
  })

  it('renders GFM Markdown tables and fenced code blocks cleanly alongside prose and math', () => {
    const tableText = [
      '假定在单 CPU 条件下有下列要执行的作业：',
      '| 作业 | 运行时间 | 优先级 |',
      '| --- | --- | --- |',
      '| 1 | 10 | 2 |',
      '| 2 | 4 | 3 |',
      '| 3 | 3 | 0 |',
    ].join('\n')
    const tableWrapper = render(tableText, true, true)
    expect(tableWrapper.find('table.study-rich-table').exists()).toBe(true)
    expect(tableWrapper.findAll('table.study-rich-table thead th').map((el) => el.text())).toEqual(['作业', '运行时间', '优先级'])
    expect(tableWrapper.findAll('table.study-rich-table tbody tr')).toHaveLength(3)
    expect(tableWrapper.find('table.study-rich-table .katex-display').exists()).toBe(false)

    const codeWrapper = render('用 PV 操作解决读者写者问题：\n```text\nbegin S, Sr: Semaphore;\nP(Sr);\nV(Sr);\n```', false, false)
    expect(codeWrapper.find('pre.study-rich-code code').exists()).toBe(true)
    expect(codeWrapper.find('pre.study-rich-code code').text()).toContain('begin S, Sr: Semaphore;')

    const procTableText = reconstructFlattenedTables(
      '某系统有三个进程：\n进程\n到达时间\n运行时间\nP1\n0\n5\nP2\n1\n3\nP3\n2\n4\n求平均周转时间。',
    )
    const procTableWrapper = render(procTableText, false, false)
    expect(procTableWrapper.findAll('table.study-rich-table thead th').map((el) => el.text())).toEqual(['进程', '到达时间', '运行时间'])
    expect(procTableWrapper.findAll('table.study-rich-table tbody tr').map((tr) => tr.findAll('td').map((td) => td.text()))).toEqual([
      ['P1', '0', '5'],
      ['P2', '1', '3'],
      ['P3', '2', '4'],
    ])
  })
})
