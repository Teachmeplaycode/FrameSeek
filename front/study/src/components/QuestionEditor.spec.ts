import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import QuestionEditor from './QuestionEditor.vue'
import { hasPendingWordMath, validateQuestionBankFormulas } from '../services/questions/formulaValidation'
import type { ParsedQuestion } from '../types'

function makeQuestion(overrides: Partial<ParsedQuestion> = {}): ParsedQuestion {
  return {
    id: 'q-1',
    type: 'calculation',
    stem: '设平面图形 $D$ 由曲线 $y=x^2$、直线 $x=0$、$x=1$ 以及 $x$ 轴围成。求 $D$ 绕 $x$ 轴旋转一周所得旋转体的体积 $V$。',
    options: [],
    answer: '$V=\\pi\\int_0^1(x^2)^2\\,dx=\\pi\\int_0^1 x^4\\,dx=\\pi\\cdot\\dfrac{1}{5}=\\dfrac{\\pi}{5}$',
    explanation: '由圆盘法，微元体积 $dV=\\pi x^4\\,dx$，累加得 $V=\\dfrac{\\pi}{5}$。',
    raw: '',
    confidence: 1,
    warnings: [],
    enabled: true,
    ...overrides,
  }
}

describe('QuestionEditor math formula preview', () => {
  it('hides both regeneration actions without hiding the original warnings in public mode', async () => {
    const question = makeQuestion({ warnings: ['请核对答案'], verification: { status: 'needs_review' } })
    const wrapper = mount(QuestionEditor, { props: { question, index: 0, canMergeNext: false } })
    expect(wrapper.text()).toContain('一键重出此题')
    expect(wrapper.text()).toContain('让 AI 重出')
    await wrapper.setProps({ hideRegenerate: true })
    expect(wrapper.text()).toContain('请核对答案')
    expect(wrapper.text()).not.toContain('重出')
  })

  it('renders formulas directly by default and toggles to editable textareas via the edit button', async () => {
    const wrapper = mount(QuestionEditor, {
      props: { question: makeQuestion(), index: 0, canMergeNext: false },
    })

    // Default mode renders KaTeX directly without duplicate textareas.
    const stemView = wrapper.find('[aria-label="题干公式视图"]')
    const answerView = wrapper.find('[aria-label="标准答案公式视图"]')
    const explanationView = wrapper.find('[aria-label="解析公式视图"]')

    expect(stemView.exists()).toBe(true)
    expect(stemView.findAll('.katex').length).toBeGreaterThanOrEqual(4)
    expect(answerView.exists()).toBe(true)
    expect(answerView.findAll('.katex').length).toBeGreaterThanOrEqual(1)
    expect(explanationView.exists()).toBe(true)
    expect(explanationView.findAll('.katex').length).toBeGreaterThanOrEqual(2)
    expect(wrapper.find('textarea[id^="standard-answer-"]').exists()).toBe(false)

    // Clicking the bottom-right Edit button switches to editable textareas with live preview.
    const editBtn = wrapper.find('.editor-toggle-btn')
    expect(editBtn.text()).toContain('编辑')
    await editBtn.trigger('click')

    expect(wrapper.find('textarea[id^="standard-answer-"]').exists()).toBe(true)
    expect((wrapper.find('textarea[id^="standard-answer-"]').element as HTMLTextAreaElement).value).toContain('\\dfrac{\\pi}{5}')
    expect(wrapper.find('[aria-label="标准答案公式预览"]').findAll('.katex').length).toBeGreaterThanOrEqual(1)
    expect(editBtn.text()).toContain('完成编辑')

    await editBtn.trigger('click')
    expect(wrapper.find('textarea[id^="standard-answer-"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="标准答案公式视图"]').exists()).toBe(true)
  })

  it('keeps plain text questions directly editable without formula preview boxes', () => {
    const wrapper = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'short',
          stem: '简述圆盘法求旋转体体积的基本步骤。',
          answer: '确定积分区间与旋转半径，写出微元体积再积分。',
          explanation: '先画草图确定上下限。',
        }),
        index: 0,
        canMergeNext: false,
      },
    })

    expect(wrapper.find('textarea[id^="standard-answer-"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="题干公式视图"]').exists()).toBe(false)
    expect(wrapper.find('.editor-toggle-btn').exists()).toBe(false)
  })

  it('renders KaTeX for choice options in default view and shows preview while editing', async () => {
    const wrapper = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'choice',
          stem: '求积分 $\\int_0^1 x^2\\,dx$ 的值。',
          options: [
            { label: 'A', text: '$\\dfrac{1}{3}$' },
            { label: 'B', text: '无法确定' },
          ],
          answer: 'A',
          explanation: '直接用幂函数积分公式。',
        }),
        index: 0,
        canMergeNext: false,
      },
    })

    const renderedOpts = wrapper.findAll('.math-option-rendered')
    expect(renderedOpts.length).toBe(2)
    expect(renderedOpts[0].findAll('.katex').length).toBe(1)

    await wrapper.find('.editor-toggle-btn').trigger('click')
    expect(wrapper.find('[aria-label="选项 A 公式预览"]').findAll('.katex').length).toBe(1)
    expect(wrapper.find('[aria-label="选项 B 公式预览"]').exists()).toBe(false)
  })

  it('distinguishes unresolved Word math from syntax errors and literal code', () => {
    const question = makeQuestion({ stem: '说明程序\n~~~text\n【公式待核对】$\n~~~' })
    expect(hasPendingWordMath(question)).toBe(false)
    expect(validateQuestionBankFormulas([question]).issues).toEqual([])
    expect(hasPendingWordMath({ ...question, answer: '【公式待核对】83' })).toBe(true)
  })

  it('shows a pending Word formula instead of a confidence score until corrected', async () => {
    const wrapper = mount(QuestionEditor, {
      props: { question: makeQuestion({ answer: '【公式待核对】83' }), index: 0, canMergeNext: false },
    })
    expect(wrapper.get('.verification-badge').text()).toBe('公式待核对')
    expect(wrapper.find('.confidence').exists()).toBe(false)
    await wrapper.setProps({ question: makeQuestion() })
    expect(wrapper.find('.verification-badge').exists()).toBe(false)
    expect(wrapper.get('.confidence').text()).toBe('100%')
  })

  it('previews code and tables without requiring a formula and keeps the source editable', async () => {
    const stem = '读示例\n~~~~text\n  print("hello")\n答案：B\n~~~~'
    const answer = '| 输入 | 输出 |\n| --- | --- |\n| 空 | hello |'
    const wrapper = mount(QuestionEditor, {
      props: { question: makeQuestion({ type: 'short', stem, answer, explanation: '' }), index: 0, canMergeNext: false },
    })
    expect(wrapper.get('pre code').element.textContent).toBe('  print("hello")\n答案：B')
    expect(wrapper.get('table').text()).toContain('hello')
    await wrapper.get('.editor-toggle-btn').trigger('click')
    expect((wrapper.get('.question-stem-block textarea').element as HTMLTextAreaElement).value).toBe(stem)
    expect(wrapper.find('.math-field-preview pre code').exists()).toBe(true)
  })

  it('validates bank formulas for syntax errors and unbalanced dollar delimiters', () => {
    const valid = validateQuestionBankFormulas([makeQuestion()])
    expect(valid.checked).toBe(1)
    expect(valid.formulaFields).toBe(3)
    expect(valid.issues).toEqual([])

    const broken = validateQuestionBankFormulas([
      makeQuestion({
        id: 'q-bad',
        stem: '求 $y = x^2 的导数',
        answer: '$\\frac{1}{$',
      }),
    ])
    expect(broken.issues.length).toBeGreaterThanOrEqual(2)
    expect(broken.issues[0].field).toBe('题干')
    expect(broken.issues[0].message).toContain('未闭合')
  })

  it('displays verification status badges, warning callouts, and one-click single-question regenerate', async () => {
    const verified = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'short',
          stem: '简述归并排序的稳定性。',
          answer: '归并排序在合并相等元素时保持原有顺序。',
          explanation: '因此是稳定排序。',
          verification: { status: 'verified', blindSolved: true, blindMatch: true, selfSufficient: true },
        }),
        index: 0,
        canMergeNext: false,
      },
    })
    expect(verified.find('.verification-badge--verified').text()).toBe('已验证')
    expect(verified.find('.verification-callout').exists()).toBe(false)

    const autoFixed = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'short',
          stem: '已知 $f(x)=x^3$，求导数。',
          answer: '$3x^2$',
          verification: {
            status: 'auto_fixed',
            repaired: true,
            initialIssues: ['SymPy 导数验算不一致'],
          },
        }),
        index: 1,
        canMergeNext: false,
      },
    })
    expect(autoFixed.find('.verification-badge--auto_fixed').text()).toBe('已自动修正')
    expect(autoFixed.find('.verification-autofix-note').text()).toContain('SymPy 导数验算不一致')

    const flagged = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'short',
          stem: '用罗尔定理证明存在零点。',
          answer: '略',
          confidence: 0.55,
          warnings: ['题干涉及中值定理但未给出连续/可导等必要前提条件', '独立盲解答案不一致'],
          verification: { status: 'needs_review', selfSufficient: false, blindMatch: false },
        }),
        index: 2,
        canMergeNext: false,
      },
    })
    expect(flagged.find('.verification-badge--needs_review').text()).toBe('待确认')
    const callout = flagged.find('.verification-callout')
    expect(callout.exists()).toBe(true)
    expect(callout.text()).toContain('连续/可导')
    expect(callout.text()).toContain('独立盲解答案不一致')

    const basicOnly = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'choice',
          stem: '基础检查题干',
          answer: 'A',
          verification: { status: 'basic_checked', blindSolved: false },
        }),
        index: 3,
        canMergeNext: false,
      },
    })
    expect(basicOnly.find('.verification-badge').exists()).toBe(false)

    await callout.find('.verification-callout__action').trigger('click')
    expect(flagged.emitted('aiRegenerate')).toEqual([[true]])
  })

  it('renders distinct source provenance badges for authoritative, variant, and AI questions', () => {
    const authoritative = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'short',
          stem: '真题题干',
          answer: '真题答案',
          originKind: 'authoritative',
          sourceTag: '真题 · 考研数一',
          sourceLicense: 'Personal / User Uploaded',
        }),
        index: 0,
        canMergeNext: false,
      },
    })
    const authBadge = authoritative.find('.source-origin-badge--authoritative')
    expect(authBadge.text()).toBe('真题 · 考研数一')
    expect(authBadge.attributes('title')).toContain('Personal / User Uploaded')

    const variant = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'short',
          stem: '变式题干',
          answer: '变式答案',
          originKind: 'source_variant',
          sourceTag: '真题变式 · 考研数一',
        }),
        index: 1,
        canMergeNext: false,
      },
    })
    expect(variant.find('.source-origin-badge--source_variant').text()).toBe('真题变式 · 考研数一')

    const aiOnly = mount(QuestionEditor, {
      props: {
        question: makeQuestion({
          type: 'short',
          stem: 'AI 题干',
          answer: 'AI 答案',
          originKind: 'ai_generated',
          sourceTag: 'AI 生成',
        }),
        index: 2,
        canMergeNext: false,
      },
    })
    expect(aiOnly.find('.source-origin-badge--ai_generated').text()).toBe('AI 生成')
  })
})
