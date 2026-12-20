// @vitest-environment node
import katex from 'katex'
import { describe, expect, it } from 'vitest'
import {
  filterMathSymbols, MATH_QUICK_TEMPLATES, MATH_SYMBOL_GROUPS,
  type MathSymbolGroup,
} from './mathSymbols'

const items = MATH_SYMBOL_GROUPS.flatMap(group => group.items)

describe('MathEntry compatibility', () => {
  it('preserves shortcut names, order, artwork and MathLive slots', () => {
    expect(MATH_QUICK_TEMPLATES.map(item => [item.name, item.symbol, item.latexInput])).toEqual([
      ['分数', 'fraction', '\\frac{#0}{#?}'],
      ['根号', '√', '\\sqrt{#0}'],
      ['定积分', '∫', '\\int_{#?}^{#?} #0\\,\\mathrm{d}x'],
      ['乘方', 'xⁿ', '{#0}^{#?}'],
      ['圆周率', 'π', '\\pi'],
      ['公式', 'ƒx', '#0'],
    ])
    for (const shortcut of MATH_QUICK_TEMPLATES) {
      const match = items.find(item => item.id === shortcut.id)
      expect(match).toEqual({ ...shortcut, symbol: shortcut.name === '定积分' ? '∫ₐᵇ' : shortcut.symbol })
    }
  })

  it('retains every original palette name across the six groups', () => {
    expect(MATH_SYMBOL_GROUPS.map(group => group.label)).toEqual([
      '常用关系', '微积分', '代数结构', '集合逻辑', '希腊字母', '常用函数',
    ])
    const original = [
      '不定积分', '定积分', '导数', '偏导数', '极限', '求和', '连乘', '无穷大', '微分 dx', '定积分竖线',
      '下标', '上下标', 'n次根号', '绝对值', '括号', '向量', '分段/方程组', '2×2 矩阵', '组合数', '对数',
      '不等于', '小于等于', '大于等于', '约等于', '正负号', '点乘', '叉乘', '推出', '等价于', '因为', '所以', '属于', '任意', '存在',
      'alpha', 'beta', 'gamma', 'delta', 'theta', 'lambda', 'mu', 'sigma', 'phi', 'omega', 'Delta', 'Omega',
      '正弦', '余弦', '正切', '自然对数', '自然指数', '反正切', '度数',
    ]
    expect(items.map(item => item.name)).toEqual(expect.arrayContaining(original))
  })

  it('has stable unique keys and complete insertions', () => {
    expect(new Set(MATH_SYMBOL_GROUPS.map(group => group.id)).size).toBe(6)
    expect(new Set(items.map(item => item.id)).size).toBe(items.length)
    for (const group of MATH_SYMBOL_GROUPS) {
      expect(group.id.trim()).toBeTruthy()
      expect(group.items.length).toBeGreaterThan(0)
      for (const item of group.items) {
        for (const field of [item.id, item.name, item.symbol, item.latexInput, item.textBefore]) {
          expect(field.trim(), item.name).toBeTruthy()
        }
        expect(item.textBefore + (item.textAfter ?? '')).not.toMatch(/#[0?]/)
      }
    }
  })
})

describe('text and Markdown snippets', () => {
  it('uses literal symbols for direct insertion', () => {
    const literals = items.filter(item => !item.textAfter).map(item => item.textBefore)
    expect(literals).toEqual(expect.arrayContaining([
      '±', '≤', '≥', '≠', '≈', '×', '÷', 'π', '∞', '→', '⇒', '⇔', '∵', '∴', '°', 'α', 'β', 'θ', 'Δ',
    ]))
  })

  it('places a selection into the correct formula slot', () => {
    expect(MATH_QUICK_TEMPLATES.map(item => [item.textBefore, item.textAfter])).toEqual([
      ['$\\frac{', '}{}$'], ['$\\sqrt{', '}$'], ['$\\int_{}^{} ', '\\,\\mathrm{d}x$'],
      ['${', '}^{}$'], ['π', undefined], ['$', '$'],
    ])
    expect(filterMathSymbols('矩阵')[0]).toMatchObject({
      latexInput: '\\begin{pmatrix} #0 & #? \\\\ #? & #? \\end{pmatrix}',
      textBefore: '$\\begin{pmatrix} ', textAfter: ' &  \\\\  &  \\end{pmatrix}$',
    })
  })

  it('produces renderable inline TeX with or without selected content', () => {
    for (const item of items) {
      if (item.latexInput.includes('#0')) expect(item.textAfter, item.name).toBeTruthy()
      if (!item.textAfter) continue
      expect(item.textBefore.startsWith('$')).toBe(true)
      expect(item.textAfter.endsWith('$')).toBe(true)
      for (const value of ['', 'x']) {
        const tex = (item.textBefore + value + item.textAfter).slice(1, -1)
        expect(() => katex.renderToString(tex, { throwOnError: true }), item.name).not.toThrow()
      }
    }
  })
})

describe('filterMathSymbols', () => {
  it('keeps palette order for an empty query and returns no unrelated items', () => {
    expect(filterMathSymbols('  ')).toEqual(items)
    expect(filterMathSymbols('不存在的符号')).toEqual([])
    expect(filterMathSymbols('', [])).toEqual([])
  })

  it.each([
    ['  分数 ', '分数'], ['∫ₐᵇ', '定积分'], ['≤', '小于等于'], ['\\SQRT', '根号'],
    ['pMaTRiX', '2×2 矩阵'], ['  JIFEN  ', '不定积分'], ['Integral', '定积分'],
    ['阿尔法', 'alpha'], ['乘号', '叉乘'], ['行内公式', '公式'], ['\\VARPHI', 'phi'],
  ])('matches %s', (query, name) => {
    expect(filterMathSymbols(query).map(item => item.name)).toContain(name)
  })

  it('matches case variants once per item', () => {
    expect(filterMathSymbols('OMEGA').map(item => item.name)).toEqual(['omega', 'Omega'])
    expect(filterMathSymbols('ALPHA').map(item => item.symbol)).toEqual(['α'])
  })

  it('limits results to caller-supplied groups and handles missing aliases', () => {
    const groups: MathSymbolGroup[] = [{
      id: 'custom', label: '自定义',
      items: [{ id: 'z', name: '符号', symbol: 'Z', latexInput: '\\Z', textBefore: 'Z' }],
    }]
    expect(filterMathSymbols('z', groups)).toEqual(groups[0].items)
    expect(filterMathSymbols('分数', groups)).toEqual([])
  })
})
