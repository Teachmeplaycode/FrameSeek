export interface MathSymbolItem {
  id: string
  name: string
  symbol: string
  latexInput: string
  textBefore: string
  textAfter?: string
  keywords?: string[]
}

export interface MathSymbolGroup {
  id: string
  label: string
  items: MathSymbolItem[]
}

// MathLive replaces #0 with the selection and #? with editable slots. In
// Markdown the same selection goes between the two halves of an inline formula.
function item(id: string, name: string, symbol: string, latexInput: string, ...keywords: string[]): MathSymbolItem {
  const base = { id, name, symbol, latexInput, keywords }
  if (!latexInput.includes('#0')) return { ...base, textBefore: symbol }
  const [before, after] = latexInput.replaceAll('#?', '').split('#0')
  return { ...base, textBefore: '$' + before, textAfter: after + '$' }
}

const fraction = item('fraction', '分数', 'fraction', '\\frac{#0}{#?}', 'fenshu')
const root = item('sqrt', '根号', '√', '\\sqrt{#0}', '根式', 'genhao')
const definiteIntegral = item('definite-integral', '定积分', '∫', '\\int_{#?}^{#?} #0\\,\\mathrm{d}x', 'integral', 'jifen')
const power = item('power', '乘方', 'xⁿ', '{#0}^{#?}', '幂', '指数', 'power')
const pi = item('pi', '圆周率', 'π', '\\pi', '派')
const formula = item('formula', '公式', 'ƒx', '#0', '行内公式', 'latex', 'math', '$x$')

export const MATH_QUICK_TEMPLATES: MathSymbolItem[] = [fraction, root, definiteIntegral, power, pi, formula]

export const MATH_SYMBOL_GROUPS: MathSymbolGroup[] = [
  {
    id: 'relations',
    label: '常用关系',
    items: [
      item('neq', '不等于', '≠', '\\neq', '!='),
      item('leq', '小于等于', '≤', '\\leq', '<='),
      item('geq', '大于等于', '≥', '\\geq', '>='),
      item('approx', '约等于', '≈', '\\approx', '近似'),
      item('pm', '正负号', '±', '\\pm', '+-'),
      item('cdot', '点乘', '·', '\\cdot'),
      item('times', '叉乘', '×', '\\times', '乘号'),
      item('div', '除号', '÷', '\\div'),
      item('arrow', '箭头', '→', '\\to', 'rightarrow'),
    ],
  },
  {
    id: 'calculus',
    label: '微积分',
    items: [
      item('integral', '不定积分', '∫dx', '\\int #0\\,\\mathrm{d}x', 'integral', 'jifen'),
      { ...definiteIntegral, symbol: '∫ₐᵇ' },
      item('derivative', '导数', 'd/dx', '\\frac{\\mathrm{d}#0}{\\mathrm{d}x}', 'derivative'),
      item('partial', '偏导数', '∂/∂x', '\\frac{\\partial #0}{\\partial x}'),
      item('limit', '极限', 'lim', '\\lim_{x \\to #?} #0', 'limit'),
      item('sum', '求和', '∑', '\\sum_{i=#?}^{#?} #0', '累加'),
      item('product', '连乘', '∏', '\\prod_{i=#?}^{#?} #0', '累乘'),
      item('infinity', '无穷大', '∞', '\\infty', 'infinity'),
      item('differential', '微分 dx', 'dx', '\\,\\mathrm{d}x'),
      {
        ...item('evaluation', '定积分竖线', '|ₐᵇ', '\\Big|_{#?}^{#?}'),
        textBefore: '$\\Big|_{', textAfter: '}^{}$',
      },
    ],
  },
  {
    id: 'algebra',
    label: '代数结构',
    items: [
      fraction, root, power, pi, formula,
      item('subscript', '下标', 'xₙ', '{#0}_{#?}', 'subscript'),
      item('scripts', '上下标', 'xₙᵐ', '{#0}_{#?}^{#?}'),
      item('nth-root', 'n次根号', 'ⁿ√', '\\sqrt[#?]{#0}'),
      item('absolute', '绝对值', '|x|', '\\left|#0\\right|', 'abs'),
      item('parentheses', '括号', '(x)', '\\left(#0\\right)'),
      item('vector', '向量', 'x⃗', '\\vec{#0}'),
      item('cases', '分段/方程组', '{…', '\\begin{cases} #0 \\\\ #? \\end{cases}'),
      item('matrix', '2×2 矩阵', '[∶]', '\\begin{pmatrix} #0 & #? \\\\ #? & #? \\end{pmatrix}'),
      item('binomial', '组合数', 'Cₙᵐ', '\\binom{#0}{#?}'),
      item('log', '对数', 'logₐ', '\\log_{#?}{#0}'),
    ],
  },
  {
    id: 'logic',
    label: '集合逻辑',
    items: [
      item('implies', '推出', '⇒', '\\Rightarrow', '蕴含'),
      item('equivalent', '等价于', '⇔', '\\Leftrightarrow'),
      item('because', '因为', '∵', '\\because'),
      item('therefore', '所以', '∴', '\\therefore'),
      item('in', '属于', '∈', '\\in'),
      item('notin', '不属于', '∉', '\\notin'),
      item('subseteq', '子集', '⊆', '\\subseteq'),
      item('cup', '并集', '∪', '\\cup'),
      item('cap', '交集', '∩', '\\cap'),
      item('emptyset', '空集', '∅', '\\emptyset'),
      item('forall', '任意', '∀', '\\forall'),
      item('exists', '存在', '∃', '\\exists'),
    ],
  },
  {
    id: 'greek',
    label: '希腊字母',
    items: [
      item('alpha', 'alpha', 'α', '\\alpha', '阿尔法', 'a'),
      item('beta', 'beta', 'β', '\\beta', '贝塔', 'b'),
      item('gamma', 'gamma', 'γ', '\\gamma', '伽马'),
      item('delta', 'delta', 'δ', '\\delta', '德尔塔'),
      item('theta', 'theta', 'θ', '\\theta', '西塔'),
      item('lambda', 'lambda', 'λ', '\\lambda', '拉姆达'),
      item('mu', 'mu', 'μ', '\\mu', '缪'),
      item('sigma', 'sigma', 'σ', '\\sigma', '西格玛'),
      item('phi', 'phi', 'φ', '\\varphi', '斐'),
      item('omega', 'omega', 'ω', '\\omega', '欧米伽'),
      item('capital-delta', 'Delta', 'Δ', '\\Delta', '大写德尔塔'),
      item('capital-omega', 'Omega', 'Ω', '\\Omega', '大写欧米伽'),
    ],
  },
  {
    id: 'functions',
    label: '常用函数',
    items: [
      item('sin', '正弦', 'sin', '\\sin(#0)'),
      item('cos', '余弦', 'cos', '\\cos(#0)'),
      item('tan', '正切', 'tan', '\\tan(#0)'),
      item('ln', '自然对数', 'ln', '\\ln(#0)'),
      item('exp', '自然指数', 'eˣ', '\\mathrm{e}^{#0}', 'exp'),
      item('arctan', '反正切', 'arctan', '\\arctan(#0)'),
      item('degree', '度数', '°', '^{\\circ}', 'degree'),
    ],
  },
]

export function filterMathSymbols(query: string, groups: MathSymbolGroup[] = MATH_SYMBOL_GROUPS): MathSymbolItem[] {
  const key = query.trim().toLowerCase()
  const items = groups.flatMap(group => group.items)
  if (!key) return items
  return items.filter(({ name, symbol, latexInput, keywords = [] }) =>
    [name, symbol, latexInput, ...keywords].some(value => value.toLowerCase().includes(key)),
  )
}
