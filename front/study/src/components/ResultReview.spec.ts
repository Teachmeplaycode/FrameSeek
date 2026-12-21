import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import type { GradedQuestion } from '../types'
import ResultReview from './ResultReview.vue'

describe('ResultReview', () => {
  it('compares ordered choices by position without highlighting the same set of letters as correct', async () => {
    const result = makeChoiceResult()
    result.question.stem = '先 ① ，再 ② 。'
    result.question.answer = '①B  ②A'
    result.userAnswer = ['A', 'B']
    result.expectedAnswer = '①B；②A'
    const wrapper = mount(ResultReview, { props: { result, index: 0, showAnswer: false } })
    expect(wrapper.get('.compare-grid').text()).toContain('①A；②B')
    expect(wrapper.text()).not.toContain('①B；②A')
    await wrapper.setProps({ showAnswer: true })
    expect(wrapper.get('.compare-grid').text()).toContain('①B；②A')
    expect(wrapper.find('.result-option.expected').exists()).toBe(false)
    expect(wrapper.find('.result-option.user').exists()).toBe(false)
    wrapper.unmount()
  })
  it('shows choice options when standard answers are revealed', () => {
    const wrapper = mount(ResultReview, {
      props: {
        result: makeChoiceResult(),
        index: 0,
        showAnswer: true,
      },
    })

    expect(wrapper.text()).toContain('A')
    expect(wrapper.text()).toContain('用户容易参与开发')
    expect(wrapper.text()).toContain('B')
    expect(wrapper.text()).toContain('缺乏灵活性')
    expect(wrapper.text()).toContain('标准答案')
  })

  it('hides choice options when standard answers are hidden', () => {
    const wrapper = mount(ResultReview, {
      props: {
        result: makeChoiceResult(),
        index: 0,
        showAnswer: false,
      },
    })

    expect(wrapper.text()).not.toContain('用户容易参与开发')
    expect(wrapper.text()).toContain('答案已隐藏')
  })

  it('shows a pending visual grade and recovers the submitted photo and AI feedback', async () => {
    const photo = 'data:image/jpeg;base64,abc'
    const result: GradedQuestion = {
      ...makeChoiceResult(),
      question: {
        ...makeChoiceResult().question,
        type: 'short',
        sourceType: 'short',
        stem: '第 1 页框选题 1',
        options: [],
        answer: '',
        visual: {
          source: 'ocr', assetId: 'asset_1', pageNumber: 1, pageWidth: 100, pageHeight: 100,
          box: { x: 0, y: 0, width: 1, height: 1 }, lineIds: [], confidence: 1,
        },
      },
      userAnswer: ['', '先求导。', photo],
      expectedAnswer: '',
      status: 'review',
      detail: '等待 AI 判题',
    }
    const wrapper = mount(ResultReview, {
      props: {
        result,
        index: 0,
        showAnswer: true,
        assessmentPending: true,
        assetUrl: 'blob:test',
      },
    })

    expect(wrapper.text()).toContain('AI 判题中…')
    expect(wrapper.find('.self-assess-panel').exists()).toBe(false)
    expect(wrapper.get('img[alt="题目截图"]').attributes('src')).toBe('blob:test')
    expect(wrapper.get('img[alt="提交的手写过程"]').attributes('src')).toBe(photo)
    expect(wrapper.text()).toContain('先求导。')

    await wrapper.setProps({
      assessmentPending: false,
      result: {
        ...result, score: 0.7, status: 'partial',
        languageReview: {
          score: 70, summary: '缺少判断极值的步骤。', referenceAnswer: '令导数为零，再检查导数符号。',
          model: 'vision-model', issues: [],
        },
      },
    })
    expect(wrapper.text()).toContain('AI 评分 · 70 分')
    expect(wrapper.text()).toContain('AI 参考答案')
    expect(wrapper.text()).toContain('令导数为零，再检查导数符号。')
    expect(wrapper.text()).toContain('缺少判断极值的步骤。')
  })

  it('labels a fixed-choice score as rule-based alongside AI feedback', () => {
    const result = makeChoiceResult()
    result.languageReview = {
      score: 0, summary: '核对题干所问的局限。', referenceAnswer: 'A', model: 'text-model', issues: [],
    }
    const wrapper = mount(ResultReview, { props: { result, index: 0, showAnswer: true } })
    expect(wrapper.text()).toContain('规则计分 · AI 点评 · 0 分')
    expect(wrapper.text()).toContain('核对题干所问的局限。')
    expect(wrapper.get('.result-option.expected').text()).toContain('B')
    expect(wrapper.find('.language-review__alternate').exists()).toBe(false)
  })

  it('shows one calculation process from an older submission and its earned points with the key hidden', () => {
    const base = makeChoiceResult()
    const result: GradedQuestion = {
      ...base, question: { ...base.question, type: 'calculation', options: [], answer: '正确结果' },
      userAnswer: ['25', '先计算 $5^2$。', 'data:image/png;base64,AAAA'],
      score: 0.65, status: 'partial', expectedAnswer: '正确结果',
      languageReview: { score: 65, summary: '列式正确，末步符号错误。', referenceAnswer: '标准过程', model: 'mock', issues: [] },
    }
    const wrapper = mount(ResultReview, { props: { result, index: 0, showAnswer: false } })
    const work = wrapper.get('.math-answer-view')
    expect(work.findAll('dt').map((item) => item.text())).toEqual(['计算过程'])
    expect(work.text()).toContain('25')
    expect(work.find('msup').exists()).toBe(true)
    expect(work.find('img').attributes('src')).toBe('data:image/png;base64,AAAA')
    expect(wrapper.text()).toContain('AI 评分 · 65 分')
    expect(wrapper.text()).toContain('列式正确，末步符号错误。')
    expect(wrapper.text()).not.toContain('标准过程')
    expect(wrapper.text()).not.toContain('正确结果')
  })

  it('distinguishes unanswered, pending grading, unverified answer notice, and reveals knowledge links only with answers', async () => {
    const unanswered = makeChoiceResult()
    unanswered.userAnswer = ''
    const wrapper = mount(ResultReview, {
      props: {
        result: unanswered,
        index: 0,
        showAnswer: false,
        knowledgeTags: [{ id: 'k1', title: '瀑布模型局限' }],
      },
    })
    expect(wrapper.get('header strong').text()).toBe('未答')
    expect(wrapper.text()).toContain('不计入错题本')
    expect(wrapper.find('.result-review__knowledge').exists()).toBe(false)

    await wrapper.setProps({ showAnswer: true })
    expect(wrapper.get('.result-review__knowledge').text()).toContain('瀑布模型局限')

    const unverified = makeChoiceResult()
    unverified.question.verification = { status: 'needs_review', blindMatch: false }
    const unverifiedWrapper = mount(ResultReview, {
      props: { result: unverified, index: 1, showAnswer: true },
    })
    expect(unverifiedWrapper.get('.trust-badge--needs_review').text()).toContain('答案待核对')
    expect(unverifiedWrapper.text()).toContain('仅供参考 · 不计入错题本')

    const pending = makeChoiceResult()
    pending.status = 'review'
    const pendingWrapper = mount(ResultReview, {
      props: { result: pending, index: 2, showAnswer: true },
    })
    expect(pendingWrapper.get('header strong').text()).toBe('待评分')
  })
})

function makeChoiceResult(): GradedQuestion {
  return {
    question: {
      id: 'q1',
      type: 'choice',
      sourceType: 'choice',
      stem: '瀑布模型的存在问题是（  ）。',
      options: [
        { label: 'A', text: '用户容易参与开发' },
        { label: 'B', text: '缺乏灵活性' },
      ],
      answer: 'B',
      raw: '',
      confidence: 1,
      warnings: [],
      enabled: true,
    },
    userAnswer: 'A',
    expectedAnswer: 'B',
    score: 0,
    status: 'wrong',
    detail: '选项与标准答案不一致',
  }
}
