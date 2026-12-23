import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useReviewStore } from '../stores/review'
import type { QuizQuestion } from '../types'
import QuizCard from './QuizCard.vue'
import QuizSlide from '../slides/QuizSlide.vue'

const passage = 'The train had already left by the time she arrived.'

function openQuestion(type: 'translation' | 'writing' | 'reading', options: QuizQuestion['options'] = []): QuizQuestion {
  return { id: 'q1', type, sourceType: type, stem: 'Practice prompt', passage, options, answer: 'Reference answer',
    raw: '', confidence: 1, warnings: [], enabled: true }
}

function mountQuiz(question: QuizQuestion, value: string | string[] = '', enabled = true, assetUrl?: string) {
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  store.assist = { enabled, autoComplete: false }
  const wrapper = mount(QuizCard, {
    props: { question, index: 0, total: 1, value, assetUrl },
    global: { plugins: [pinia] },
  })
  return { wrapper, store }
}

afterEach(() => vi.unstubAllGlobals())

it('starts a new mobile round with automatic focus even if it repeats the same question', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  const q: QuizQuestion = { ...openQuestion('reading'), type: 'true_false', sourceType: 'true_false', answer: '√' }
  store.quizQuestions = [q]
  const wrapper = mount(QuizSlide, { global: { plugins: [pinia] } })
  try {
    await wrapper.get('[aria-label="专注作答"]').trigger('click')
    expect(wrapper.classes()).toContain('quiz-page--expanded')
    store.quizQuestions = [q]
    await flushPromises()
    expect(wrapper.classes()).not.toContain('quiz-page--expanded')
  } finally {
    wrapper.unmount()
  }
})

it('keeps manual desktop focus across questions and supports all four arrow keys', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  const q: QuizQuestion = { ...openQuestion('reading'), type: 'true_false', sourceType: 'true_false', answer: '√' }
  store.quizQuestions = [q, { ...q, id: 'q2' }, { ...q, id: 'q3' }]
  const wrapper = mount(QuizSlide, { attachTo: document.body, global: { plugins: [pinia] } })
  try {
    expect(wrapper.classes()).not.toContain('quiz-page--expanded')
    await wrapper.get('[aria-label="专注作答"]').trigger('click')
    expect(wrapper.classes()).toContain('quiz-page--expanded')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    await flushPromises()
    expect(store.activeQuestionIndex).toBe(1)
    expect(wrapper.classes()).toContain('quiz-page--expanded')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    await flushPromises()
    expect(store.activeQuestionIndex).toBe(2)
    expect(wrapper.classes()).toContain('quiz-page--expanded')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }))
    await flushPromises()
    expect(store.activeQuestionIndex).toBe(1)
    expect(wrapper.classes()).toContain('quiz-page--expanded')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    await flushPromises()
    expect(store.activeQuestionIndex).toBe(0)
    expect(wrapper.classes()).toContain('quiz-page--expanded')

    await wrapper.get('[aria-label="退出专注"]').trigger('click')
    expect(wrapper.classes()).not.toContain('quiz-page--expanded')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    await flushPromises()
    expect(store.activeQuestionIndex).toBe(1)
    expect(wrapper.classes()).not.toContain('quiz-page--expanded')
  } finally {
    wrapper.unmount()
  }
})

it('tracks consecutive forward and backward moves and accepts an answer immediately', async () => {
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  const q: QuizQuestion = { ...openQuestion('reading'), type: 'true_false', sourceType: 'true_false', answer: '√' }
  store.quizQuestions = [q, { ...q, id: 'q2' }, { ...q, id: 'q3' }]
  store.uiPrefs.autoAdvance = false
  store.uiPrefs.gradingMode = 'submit'
  vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
  vi.spyOn(store, 'prefetchQuestionReview').mockResolvedValue(undefined)
  const wrapper = mount(QuizSlide, { global: { plugins: [pinia] } })
  try {
    expect(wrapper.find('.quiz-card--next, .quiz-card--prev').exists()).toBe(false)
    await wrapper.get('[aria-label="下一题"]').trigger('click')
    const second = wrapper.get('.quiz-card--next').element
    await wrapper.get('[aria-label="下一题"]').trigger('click')
    expect(wrapper.get('.quiz-card--next').element).not.toBe(second)
    await wrapper.get('[aria-label="上一题"]').trigger('click')
    await wrapper.get('.quiz-card--prev .choice-grid button').trigger('click')
    expect(store.answers.q2).toBe('√')
    expect(wrapper.get('.choice-grid button').attributes('aria-pressed')).toBe('true')
  } finally {
    wrapper.unmount()
  }
})

it.each(['instant', 'submit'] as const)('does not grade or advance after only one ordered slot in %s mode', async mode => {
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  const q: QuizQuestion = { ...openQuestion('reading', [{ label: 'A', text: '圆' }, { label: 'B', text: '方' }]),
    type: 'choice', sourceType: 'choice', stem: '先 ① ，后 ② 。', answer: '①B ②A', explanation: '逐空判断' }
  store.quizQuestions = [q, { ...q, id: 'q2' }]
  store.uiPrefs.autoAdvance = true
  store.uiPrefs.gradingMode = mode
  vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
  const wrapper = mount(QuizSlide, { global: { plugins: [pinia] } })
  vi.useFakeTimers()
  try {
    await wrapper.findAll('.choice-grid button')[1].trigger('click')
    await vi.advanceTimersByTimeAsync(500)
    expect(store.activeQuestionIndex).toBe(0)
    expect(store.answeredCount).toBe(0)
    expect(store.instantChecks.q1).toBeUndefined()
    expect(wrapper.find('.instant-check-bar').exists()).toBe(false)
    await wrapper.findAll('.choice-grid button')[2].trigger('click')
    expect(store.answeredCount).toBe(1)
    expect(wrapper.find('.instant-check-bar').exists()).toBe(mode === 'instant')
  } finally {
    wrapper.unmount()
    vi.useRealTimers()
  }
})

it('keeps one independent choice per numbered slot even when the second is answered first', async () => {
  const options = [...'ABCD'].map(label => ({ label, text: '图形' + label }))
  const { wrapper } = mountQuiz({ ...openQuestion('reading', options), type: 'choice', sourceType: 'choice',
    stem: '先选 ① ，再选 ② 。', answer: '①D ②B' })
  const grids = wrapper.findAll('.choice-grid')
  expect(grids.map(grid => grid.attributes('aria-label'))).toEqual(['第 1 空', '第 2 空'])
  expect(grids.map(grid => grid.findAll('button').length)).toEqual([4, 4])
  expect(wrapper.text()).not.toContain('①D')
  await grids[1].findAll('button')[1].trigger('click')
  expect(wrapper.emitted('answer')?.at(-1)).toEqual(['q1', ['', 'B']])
  await wrapper.setProps({ value: ['', 'B'] })
  await grids[0].findAll('button')[3].trigger('click')
  expect(wrapper.emitted('answer')?.at(-1)).toEqual(['q1', ['D', 'B']])
  await wrapper.setProps({ value: ['D', 'B'] })
  expect(grids.map(grid => grid.get('[aria-pressed="true"] span').text())).toEqual(['D', 'B'])
  await grids[1].findAll('button')[3].trigger('click')
  expect(wrapper.emitted('answer')?.at(-1)).toEqual(['q1', ['D', 'D']])
  wrapper.unmount()
})

describe('open-language answer assistance', () => {
  it('honors the switch and skips reading questions with answer choices', async () => {
    const { wrapper, store } = mountQuiz(openQuestion('translation'), '', false)
    expect(wrapper.find('.answer-assist').exists()).toBe(false)
    store.assist.enabled = true
    await flushPromises()
    expect(wrapper.find('.answer-assist [aria-label="给个提示"]').exists()).toBe(true)
    expect(wrapper.find('.answer-assist [aria-label="续写一句"]').exists()).toBe(false)
    await wrapper.setProps({ question: openQuestion('reading', [{ label: 'A', text: 'First' }, { label: 'B', text: 'Second' }]) })
    expect(wrapper.find('.answer-assist').exists()).toBe(false)
    wrapper.unmount()
  })

  it('sends an open reading passage for a hint and counts a displayed hint once', async () => {
    const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ text: '先回看转折处。' }))
    vi.stubGlobal('fetch', request)
    const { wrapper, store } = mountQuiz(openQuestion('reading'))
    await wrapper.get('.answer-assist [aria-label="给个提示"]').trigger('click')
    await flushPromises()
    const [url, init] = request.mock.calls[0]
    expect(url).toBe('/api/assist/hint')
    expect(JSON.parse(String(init.body))).toMatchObject({ mode: 'hint', type: 'reading', passage, level: 1 })
    expect(wrapper.get('.assist-hints').text()).toContain('先回看转折处。')
    expect(store.hintUsage.q1).toBe(1)
    wrapper.unmount()
  })

  it('accepts a writing continuation with Tab and preserves the word boundary', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ text: 'in this context' })))
    const { wrapper, store } = mountQuiz(openQuestion('writing'), 'We can cooperate')
    await wrapper.get('.answer-assist [aria-label="续写一句"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.assist-ghost').text()).toContain('in this context')
    await wrapper.get('textarea').trigger('keydown', { key: 'Tab', shiftKey: true })
    expect(wrapper.emitted('answer')).toBeUndefined()
    await wrapper.get('textarea').trigger('keydown', { key: 'Tab' })
    expect(wrapper.emitted('answer')).toEqual([['q1', 'We can cooperate in this context']])
    expect(store.hintUsage.q1).toBe(1)
    wrapper.unmount()
  })
})

it('renders each marked blank with its own position even without a reference answer', async () => {
  const { wrapper } = mountQuiz({
    ...openQuestion('reading'),
    type: 'blank', sourceType: 'blank', stem: 'First ____, then ____.', answer: '',
  }, '', false)
  expect(wrapper.findAll('.blank-list input')).toHaveLength(2)
  await wrapper.get('input[placeholder="第 2 空"]').setValue('check')
  expect(wrapper.emitted('answer')).toEqual([['q1', ['', 'check']]])
  wrapper.unmount()
})

it('labels the requested language for writing independently of the prompt language', async () => {
  const question = { ...openQuestion('writing'), stem: '描述一处你喜爱的自然景观。' }
  const { wrapper } = mountQuiz({ ...question, answerLanguage: 'en' }, '', false)
  expect(wrapper.get('.essay-box > span').text()).toBe('用英文写作')
  expect(wrapper.get('textarea').attributes('lang')).toBe('en')

  await wrapper.setProps({ question: { ...question, answerLanguage: 'zh' } })
  expect(wrapper.get('.essay-box > span').text()).toBe('用中文写作')
  expect(wrapper.get('textarea').attributes('lang')).toBe('zh')

  await wrapper.setProps({ question })
  expect(wrapper.get('.essay-box > span').text()).toBe('输入你的作文')
  expect(wrapper.get('textarea').attributes('lang')).toBeUndefined()
  wrapper.unmount()
})

describe('image question answers', () => {
  const question: QuizQuestion = {
    ...openQuestion('reading'),
    type: 'short', sourceType: 'short', passage: '', answer: '',
    visual: {
      source: 'manual', assetId: 'asset_1', pageNumber: 1, pageWidth: 100, pageHeight: 100,
      box: { x: 0, y: 0, width: 1, height: 1 }, lineIds: [], confidence: 1,
    },
  }

  it('keeps the question screenshot and records a typed answer in the photo-capable response', async () => {
    const { wrapper } = mountQuiz(question, '', false, 'blob:problem')
    expect(wrapper.get('img[alt="题目截图"]').attributes('src')).toBe('blob:problem')
    expect(wrapper.get('input[type="file"]').attributes('aria-label')).toBe('选择作答图片')
    await wrapper.get('.ProseMirror').trigger('paste', { clipboardData: { getData: () => '先求导，再判断极值。', files: [] } })
    expect(wrapper.emitted('answer')).toEqual([['q1', ['', '先求导，再判断极值。', '']]])
    wrapper.unmount()
  })

  it('renders all 6 blank inputs for multi-blank stems with space gaps even when answer is missing', () => {
    const blankQ: QuizQuestion = {
      ...openQuestion('reading'),
      type: 'blank',
      sourceType: 'blank',
      stem: (
        '根据服务对象不同，常用的单处理机OS可以分为如下三种类型：\n'
        + '允许多个用户在其终端上同时交互地使用计算机的OS称为    系统，它通常采用    策略为用户服务；\n'
        + '允许用户把若干个作业提交计算机系统集中处理的OS称为\n'
        + '    系统，衡量这种系统性能的一个主要指标是系统的    ；\n'
        + '在    系统控制下，计算机系统能及时处理由过程控制反馈的数据并做出响应。设计这种系统时应首先考虑系统的    。'
      ),
      answer: '',
    }
    const { wrapper } = mountQuiz(blankQ, [], false)
    const inputs = wrapper.findAll('.blank-list input')
    expect(inputs).toHaveLength(6)
    expect(inputs[5].attributes('placeholder')).toBe('第 6 空')
    wrapper.unmount()
  })

  it('renders all blanks even when stored blankAnswers was collapsed to a single group and stem only has partial/single spaces', () => {
    const collapsedBlank: QuizQuestion = {
      ...openQuestion('reading'),
      type: 'blank',
      sourceType: 'blank',
      stem: 'OS称为______系统，它通常采用 策略；集中处理的OS称为 系统，指标是 ；在 系统控制下，首先考虑 。',
      answer: '分时、时间片轮转、批处理、吞吐量、实时、可靠性',
      blankAnswers: [['分时、时间片轮转、批处理、吞吐量、实时、可靠性']],
    }
    const { wrapper } = mountQuiz(collapsedBlank, [], false)
    const inputs = wrapper.findAll('.blank-list input')
    expect(inputs).toHaveLength(6)
    expect(wrapper.find('h2').text().match(/_{2,}/g)).toHaveLength(6)
    wrapper.unmount()
  })
})

describe('answer and scratch tabs', () => {
  it('keeps inline passage blanks on the answer tab and read-only context on the scratch tab', async () => {
    const q: QuizQuestion = { ...openQuestion('writing'), type: 'passage_cloze', sourceType: 'passage_cloze',
      stem: 'A ____ day.', blankAnswers: [['sunny']] }
    const { wrapper, store } = mountQuiz(q, ['sunny'], false)
    store.quizQuestions = [q]
    vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
    try {
      const [answer, scratch] = wrapper.findAll('[role=tab]')
      const [paper, pad] = wrapper.findAll('[role=tabpanel]')
      expect(answer.attributes('aria-controls')).toBe(paper.attributes('id'))
      expect(scratch.attributes('aria-controls')).toBe(pad.attributes('id'))
      await scratch.trigger('click')
      expect(paper.isVisible()).toBe(false)
      expect(pad.text()).toContain('A ____ day.')
      expect(pad.find('input:not([type="file"])').exists()).toBe(false)
      await pad.get('.ProseMirror').trigger('paste', { clipboardData: { getData: () => 'Maybe rainy', files: [] } })
      expect(store.answerWorkspaces.q1.notes).toBe('Maybe rainy')
      expect(wrapper.emitted('answer')).toBeUndefined()
      await answer.trigger('click')
      expect(paper.get<HTMLInputElement>('input').element.value).toBe('sunny')
      expect(pad.isVisible()).toBe(false)
      await wrapper.setProps({ locked: true })
      expect(scratch.attributes('disabled')).toBeDefined()
      await wrapper.setProps({ locked: false })
      store.submitting = true
      await flushPromises()
      expect(scratch.attributes('disabled')).toBeDefined()
    } finally {
      wrapper.unmount()
    }
  })

  it('cancels automatic advance when switching to scratch immediately after a choice', async () => {
    const pinia = createPinia()
    const store = useReviewStore(pinia)
    const q: QuizQuestion = { ...openQuestion('reading'), type: 'true_false', sourceType: 'true_false', answer: '√' }
    store.quizQuestions = [q, { ...q, id: 'q2' }]
    store.uiPrefs.autoAdvance = true
    store.uiPrefs.gradingMode = 'submit'
    vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
    vi.spyOn(store, 'prefetchQuestionReview').mockResolvedValue(undefined)
    const wrapper = mount(QuizSlide, { global: { plugins: [pinia] } })
    vi.useFakeTimers()
    try {
      await wrapper.get('.choice-grid button').trigger('click')
      await wrapper.findAll('[role=tab]')[1].trigger('click')
      await vi.advanceTimersByTimeAsync(500)
      expect(store.activeQuestionIndex).toBe(0)
      expect(store.answers.q1).toBe('√')
      expect(wrapper.get('.scratchpad').isVisible()).toBe(true)
    } finally {
      vi.useRealTimers()
      wrapper.unmount()
    }
  })
})

describe('S0-1 trust badges and #342 anti-spoiler knowledge tags', () => {
  it('hides linked knowledge tags before answer reveal so fill-in-the-blank answers never leak in text or attributes', async () => {
    const pinia = createPinia()
    const store = useReviewStore(pinia)
    store.currentSet = {
      id: 'set_leak',
      title: '操作系统',
      sourceFile: 'os.md',
      questions: [],
      knowledge: [
        { id: 'k1', title: '分时系统', chapter: '第一章', summary: '交互式', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] },
        { id: 'k2', title: '时间片轮转', chapter: '第一章', summary: '调度', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] },
      ],
      createdAt: 1,
      updatedAt: 1,
    }
    const blankQ: QuizQuestion = {
      ...openQuestion('reading'),
      type: 'blank',
      sourceType: 'blank',
      stem: '允许多个用户交互使用计算机的 OS 称为 ______，常采用 ______ 策略。',
      answer: '分时系统；时间片轮转',
      blankAnswers: [['分时系统'], ['时间片轮转']],
      knowledgeIds: ['k1', 'k2'],
    }
    const wrapper = mount(QuizCard, {
      props: { question: blankQ, index: 0, total: 1, value: ['', ''] },
      global: { plugins: [pinia] },
    })
    expect(wrapper.html()).not.toContain('分时系统')
    expect(wrapper.html()).not.toContain('时间片轮转')
    expect(wrapper.find('.quiz-card__tags').exists()).toBe(false)

    await wrapper.setProps({ revealKnowledge: true })
    expect(wrapper.get('.quiz-card__tags').text()).toContain('分时系统')
    expect(wrapper.get('.quiz-card__tags').text()).toContain('时间片轮转')
    wrapper.unmount()
  })

  it('renders 3-state exception trust badges: silent for basic_checked, shield for cross-verified, warning for needs_review', async () => {
    const base = { ...openQuestion('reading'), type: 'choice' as const, sourceType: 'choice' as const, options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }], answer: 'A' }
    const { wrapper } = mountQuiz({ ...base, verification: { status: 'basic_checked', blindSolved: false } }, '', false)
    expect(wrapper.find('.trust-badge').exists()).toBe(false)

    await wrapper.setProps({ question: { ...base, verification: { status: 'verified', blindSolved: true, blindMatch: true } } })
    expect(wrapper.get('.trust-badge--verified').text()).toContain('已交叉验证')

    await wrapper.setProps({ question: { ...base, verification: { status: 'needs_review', blindMatch: false } } })
    expect(wrapper.get('.trust-badge--needs_review').text()).toContain('答案待核对')
    wrapper.unmount()
  })
})
