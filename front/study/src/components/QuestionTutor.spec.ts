import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useReviewStore } from '../stores/review'
import type { QuizQuestion } from '../types'
import QuestionTutor from './QuestionTutor.vue'
import TutorComposer from './TutorComposer.vue'
import QuizSlide from '../slides/QuizSlide.vue'

function makeChoiceQuestion(id = 'q1'): QuizQuestion {
  return {
    id,
    type: 'choice',
    sourceType: 'choice',
    stem: '在虚拟存储系统中，采用FIFO页面淘汰算法，将产生多少次缺页中断？',
    options: [
      { label: 'A', text: '7' },
      { label: 'B', text: '8' },
      { label: 'C', text: '9' },
      { label: 'D', text: '10' },
    ],
    answer: 'D',
    explanation: '按FIFO模拟共10次缺页，故选D。',
    raw: '',
    confidence: 1,
    warnings: [],
    enabled: true,
  }
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn()
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('QuestionTutor', () => {
  it('keeps one composer, dismisses one tool at a time and retains the draft across quick actions', async () => {
    const ask = vi.fn(async () => Response.json({ answer: '先看初始状态。' }))
    vi.stubGlobal('fetch', ask)
    const wrapper = mount(QuestionTutor, {
      attachTo: document.body,
      props: { question: makeChoiceQuestion(), open: true, revealAnswer: false, messages: [] },
      global: { plugins: [createPinia()] },
    })
    try {
      const form = wrapper.get('.question-tutor__composer')
      expect(wrapper.findAll('textarea')).toHaveLength(1)
      expect(wrapper.findAll('button[type="submit"]')).toHaveLength(1)
      expect(wrapper.find('.question-tutor__messages button').exists()).toBe(false)
      const input = form.get<HTMLTextAreaElement>('textarea')
      await input.setValue('我的草稿')
      await form.get('[aria-label="查证方式"]').trigger('click')
      expect(wrapper.get('.tutor-popup [aria-pressed="true"]').text()).toBe('仅当前资料')
      expect(wrapper.text()).toContain('仅检索公开概念')
      await form.get('[aria-label="快捷提问"]').trigger('click')
      expect(wrapper.findAll('.tutor-popup')).toHaveLength(1)
      expect(wrapper.get('.tutor-popup').text()).toContain('不剧透给点思路')
      expect(wrapper.text()).not.toContain('仅检索公开概念')
      await wrapper.get('.question-tutor__messages').trigger('pointerdown')
      expect(wrapper.find('.tutor-popup').exists()).toBe(false)
      await form.get('[aria-label="快捷提问"]').trigger('click')
      await wrapper.get('.question-tutor__chips button').trigger('click')
      await flushPromises()
      expect(ask).toHaveBeenCalledTimes(1)
      expect(input.element.value).toBe('我的草稿')
      expect(wrapper.find('.tutor-popup').exists()).toBe(false)
      await form.get('[aria-label="查看题干与题图"]').trigger('click')
      await wrapper.setProps({ question: makeChoiceQuestion('other') })
      expect(wrapper.find('.tutor-popup').exists()).toBe(false)
      expect(wrapper.get<HTMLTextAreaElement>('textarea').element.value).toBe('')
    } finally {
      wrapper.unmount()
    }
  })

  it('handles Chinese composition, Shift+Enter, stop, and a follow-up drafted while waiting', async () => {
    let signal: AbortSignal | undefined
    const ask = vi.fn((_url: string, init: RequestInit) => {
      signal = init.signal!
      return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelled'))))
    })
    vi.stubGlobal('fetch', ask)
    const wrapper = mount(QuestionTutor, {
      props: { question: makeChoiceQuestion(), open: true, revealAnswer: false, messages: [] },
      global: { plugins: [createPinia()] },
    })
    try {
      const input = wrapper.get<HTMLTextAreaElement>('textarea')
      await input.setValue('为什么？')
      await input.trigger('keydown', { key: 'Enter', shiftKey: true })
      input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
      expect(ask).not.toHaveBeenCalled()
      await input.trigger('keydown', { key: 'Enter' })
      await flushPromises()
      expect(ask).toHaveBeenCalledTimes(1)
      await input.setValue('下一步')
      await input.trigger('keydown', { key: 'Enter' })
      expect(ask).toHaveBeenCalledTimes(1)
      await wrapper.get('.question-tutor__composer [aria-label="停止"]').trigger('click')
      await flushPromises()
      expect(signal?.aborted).toBe(true)
      expect(input.element.value).toBe('下一步')
      expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
      expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps explicit repair and undo actions distinct from checking the original', async () => {
    const wrapper = mount(TutorComposer, {
      props: { modelValue: '草稿', search: 'local', sourceAction: '确认修复', busy: false, imageCount: 0,
        prompts: [], preview: true },
    })
    expect(wrapper.get('.tutor-popup').text()).toContain('题干与题图')
    expect(wrapper.emitted('ask')).toBeUndefined()
    await wrapper.get('form .mini-command').trigger('click')
    await wrapper.setProps({ sourceAction: '撤销修复' })
    await wrapper.get('form .mini-command').trigger('click')
    expect(wrapper.emitted('ask')).toEqual([['确认修复'], ['撤销修复']])
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    wrapper.unmount()
  })

  it('submits quick prompt with context, supports multi-turn follow-up, and clears history', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (body.history.length === 0) {
        return Response.json({
          answer: '你选的 `B. 8` 少算了第 5 步与第 10 步的替换，公式 $N = 10$。',
          model: 'qwen3',
          provider: 'api',
        })
      }
      return Response.json({
        answer: '第 10 步访问页号 5 时不在内存 3 块中，因此缺页。',
        model: 'qwen3',
        provider: 'api',
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const pinia = createPinia()
    const wrapper = mount(QuestionTutor, {
      props: {
        question: makeChoiceQuestion(),
        userAnswer: 'B',
        expectedAnswer: 'D',
        explanation: '按FIFO模拟共10次缺页，故选D。',
        status: 'wrong' as const,
        revealAnswer: true,
        open: true,
        messages: [],
        'onUpdate:messages': (msgs) => wrapper.setProps({ messages: msgs }),
      },
      global: { plugins: [pinia] },
    })

    await wrapper.get('.question-tutor__composer [aria-label="快捷提问"]').trigger('click')
    await wrapper.get('.question-tutor__chips button').trigger('click')
    await flushPromises()

    const [url, firstInit] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/assist/ask')
    const firstPayload = JSON.parse(String(firstInit.body))
    expect(firstPayload).toMatchObject({
      type: 'choice',
      userAnswer: 'B. 8',
      reference: 'D',
      isCorrect: false,
      revealAnswer: true,
      question: '为什么我选的错了？',
      history: [],
    })
    expect(firstPayload.options).toEqual(['A. 7', 'B. 8', 'C. 9', 'D. 10'])
    expect(wrapper.text()).toContain('为什么我选的错了？')
    expect(wrapper.text()).toContain('qwen3')

    await wrapper.get('textarea').setValue('第10步为什么缺页？')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    const secondPayload = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(secondPayload.history).toHaveLength(2)
    expect(secondPayload.question).toBe('第10步为什么缺页？')
    expect(wrapper.text()).toContain('第 10 步访问页号 5 时不在内存 3 块中，因此缺页。')

    await wrapper.get('button[title="清空当前对话"]').trigger('click')
    await flushPromises()
    expect(wrapper.props('messages')).toEqual([])
    wrapper.unmount()
  })

  it('attaches figure images in ask payload, shows context badge, and renders Markdown cleanly', async () => {
    const sampleDataUrl = 'data:image/jpeg;base64,aGVsbG8tdGFibGU='
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      answer: '## 关键步骤\n\n第1步优先选 **J1**，计算 `T = 2`。\n\n1. 先算响应比',
      model: 'vision-model',
    }))
    vi.stubGlobal('fetch', fetchMock)

    const pinia = createPinia()
    const questionWithFigure: QuizQuestion = {
      ...makeChoiceQuestion('q-img'),
      stem: '设有3个作业，如下表所示：',
      figureAssetIds: ['fig-table'],
    }
    const wrapper = mount(QuestionTutor, {
      props: {
        question: questionWithFigure,
        assetUrls: { 'fig-table': sampleDataUrl },
        userAnswer: 'B',
        expectedAnswer: 'B',
        revealAnswer: true,
        open: true,
        messages: [],
        'onUpdate:messages': (msgs) => wrapper.setProps({ messages: msgs }),
      },
      global: { plugins: [pinia] },
    })

    await wrapper.get('[aria-label="查看题干与题图"]').trigger('click')
    expect(wrapper.get('.question-tutor__ctx-badge').text()).toContain('已带题干 · 含 1 张图')

    await wrapper.get('.question-tutor__composer [aria-label="快捷提问"]').trigger('click')
    await wrapper.get('.question-tutor__chips button').trigger('click')
    await flushPromises()

    const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body))
    expect(payload.images).toEqual([{ label: '题干附图', dataUrl: sampleDataUrl }])
    expect(wrapper.get('.tutor-md-heading').text()).toBe('关键步骤')
    expect(wrapper.find('.question-tutor__answer strong').text()).toBe('J1')
    expect(wrapper.find('.tutor-md-code').text()).toBe('T = 2')
    expect(wrapper.find('.tutor-md-list li').text()).toContain('先算响应比')
    expect(wrapper.get('.question-tutor__answer').text()).not.toContain('**')
    expect(wrapper.get('.question-tutor__answer').text()).not.toContain('##')

    wrapper.unmount()
  })
})

describe('QuizSlide tutor sidebar integration', () => {
  it('opens right-side sidebar from header action, adapts after grading, and switches history per question', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      answer: '先画出 3 个内存块的队列状态变化。',
      model: 'fixture-tutor',
    }))
    vi.stubGlobal('fetch', fetchMock)

    const pinia = createPinia()
    const store = useReviewStore(pinia)
    const q1 = makeChoiceQuestion('q1')
    const q2 = { ...makeChoiceQuestion('q2'), stem: '第二题：LRU 算法缺页次数？', answer: 'C' }
    store.quizQuestions = [q1, q2]
    store.activeQuestionIndex = 0
    store.uiPrefs.gradingMode = 'instant'

    const wrapper = mount(QuizSlide, { global: { plugins: [pinia] } })

    // Top bar "AI 答疑" button opens right sidebar with revealAnswer: false
    const topBtn = wrapper.findAll('.quiz-bar__actions button').find((btn) => btn.text().includes('AI 答疑'))
    expect(topBtn).toBeDefined()
    expect(wrapper.find('.quiz-stage--tutor-open').exists()).toBe(false)
    await topBtn!.trigger('click')
    expect(wrapper.find('.quiz-stage--tutor-open').exists()).toBe(true)
    expect(wrapper.find('.question-tutor--sidebar').exists()).toBe(true)
    expect(wrapper.get('.question-tutor__mode').text()).toBe('思路引导 · 不剧透')

    await wrapper.get('.question-tutor__composer [aria-label="快捷提问"]').trigger('click')
    await wrapper.get('.question-tutor__chips button').trigger('click')
    await flushPromises()
    const beforeAnswerPayload = JSON.parse(String(fetchMock.mock.calls[0][1].body))
    expect(beforeAnswerPayload.revealAnswer).toBe(false)

    // Pick wrong option B in instant mode -> instant feedback opens alongside the open sidebar
    const optionB = wrapper.findAll('.choice-grid button').find((btn) => btn.text().includes('B'))
    await optionB!.trigger('click')
    await flushPromises()

    expect(wrapper.find('.instant-feedback').exists()).toBe(true)
    expect(wrapper.get('.instant-feedback__actions').text()).toContain('收起答疑')
    expect(wrapper.get('.question-tutor__mode').text()).toBe('已结合解析')

    // Ask inside revealed state
    await wrapper.get('.question-tutor__composer [aria-label="快捷提问"]').trigger('click')
    await wrapper.get('.question-tutor__chips button').trigger('click')
    await flushPromises()
    const afterAnswerPayload = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(afterAnswerPayload.revealAnswer).toBe(true)
    expect(afterAnswerPayload.isCorrect).toBe(false)
    expect(afterAnswerPayload.userAnswer).toBe('B. 8')

    // Switch to next question q2 -> sidebar stays open but shows q2's empty thread; back to q1 -> restores q1's 4 messages
    await wrapper.get('.instant-feedback__actions button:last-child').trigger('click')
    await flushPromises()
    expect(wrapper.find('.question-tutor--sidebar').exists()).toBe(true)
    expect(wrapper.findAll('.question-tutor__msg')).toHaveLength(0)

    const prevBtn = wrapper.findAll('.quiz-nav button').find((btn) => btn.text().includes('上一题'))
    await prevBtn!.trigger('click')
    await flushPromises()
    expect(wrapper.find('.question-tutor--sidebar').exists()).toBe(true)
    expect(wrapper.findAll('.question-tutor__msg')).toHaveLength(4)

    wrapper.unmount()
  })
})

describe('Question tutor responsive layout', () => {
  it('keeps per-question drafts, ignores late replies and protects editor navigation keys', async () => {
    let resolve!: (response: Response) => void
    const pending = new Promise<Response>((done) => { resolve = done })
    vi.stubGlobal('fetch', vi.fn(() => pending))
    const pinia = createPinia()
    const store = useReviewStore(pinia)
    store.quizQuestions = [makeChoiceQuestion('first'), makeChoiceQuestion('second')]
    store.uiPrefs.gradingMode = 'instant'
    const wrapper = mount(QuizSlide, { attachTo: document.body, global: { plugins: [pinia] } })
    try {
      await wrapper.get('.quiz-bar .tutor-toggle-btn').trigger('click')
      await wrapper.get('.question-tutor textarea').setValue('第一题的草稿')
      const handle = wrapper.get('.tutor-resize')
      const width = Number(handle.attributes('aria-valuenow'))
      await handle.trigger('keydown', { key: 'ArrowLeft' })
      expect(Number(handle.attributes('aria-valuenow'))).toBe(width + 20)
      await wrapper.get('.question-tutor__composer [aria-label="快捷提问"]').trigger('click')
      await wrapper.get('.question-tutor__chips button').trigger('click')
      await wrapper.get('.quiz-nav button:last-child').trigger('click')
      resolve(Response.json({ answer: '第一题的迟到回复' }))
      await flushPromises()
      expect(wrapper.find('.question-tutor__msg').exists()).toBe(false)
      expect(wrapper.get<HTMLTextAreaElement>('.question-tutor textarea').element.value).toBe('')
      await wrapper.get('.quiz-nav button:first-child').trigger('click')
      expect(wrapper.get<HTMLTextAreaElement>('.question-tutor textarea').element.value).toBe('第一题的草稿')
      expect(wrapper.text()).not.toContain('第一题的迟到回复')
      for (const className of ['math-entry', 'programming-workbench']) {
        const editor = document.createElement('section')
        editor.className = className
        wrapper.element.appendChild(editor)
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        expect(store.activeQuestionIndex).toBe(0)
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
      expect(store.activeQuestionIndex).toBe(1)
    } finally {
      wrapper.unmount()
    }
  })

  it('shows the stem and original figures in a small viewport without including the answer', async () => {
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 410)
    const question = { ...makeChoiceQuestion(), figureAssetIds: ['fig'], explanationFigureAssetIds: ['solution'] }
    const wrapper = mount(QuestionTutor, {
      props: { question, open: true, revealAnswer: false, messages: [], assetUrls: { fig: 'fig.png', solution: 'solution.png' } },
      global: { plugins: [createPinia()] },
    })
    try {
      const panel = document.querySelector('.question-tutor--fullscreen')!
      expect(panel.getAttribute('role')).toBe('dialog')
      panel.querySelector<HTMLButtonElement>('[aria-label="查看题干与题图"]')!.click()
      await flushPromises()
      expect(panel.querySelector('.question-tutor__stem')?.textContent).toContain(question.stem)
      expect(panel.querySelector('.question-tutor__stem')?.textContent).not.toContain(question.explanation)
      expect(panel.querySelector('img')?.getAttribute('src')).toBe('fig.png')
      expect(panel.querySelectorAll('img')).toHaveLength(1)
      panel.querySelector('.tutor-popup')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await flushPromises()
      expect(panel.querySelector('.tutor-popup')).toBeNull()
      expect(wrapper.emitted('update:open')).toBeUndefined()
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(wrapper.emitted('update:open')).toEqual([[false]])
    } finally {
      wrapper.unmount()
    }
  })
})

it('keeps original checks local, hides prior revealed messages and submits only safe history to the tutor', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
    answer: '先检查初始队列', evidence: {
      status: 'sources', message: '公开资料', sources: [
        { title: '规则', url: 'https://example.org/intro' }, { title: '错误', url: 'javascript:bad' },
      ],
    },
  }))
  vi.stubGlobal('fetch', fetch)
  const wrapper = mount(QuestionTutor, {
    props: {
      question: makeChoiceQuestion(), revealAnswer: true, open: true,
      messages: [{ id: 'sol', role: 'assistant' as const, content: '上一轮的解答', revealed: true }],
      'onUpdate:messages': (msgs) => wrapper.setProps({ messages: msgs }),
    },
    global: { plugins: [createPinia()] },
  })
  expect(wrapper.text()).toContain('上一轮的解答')
  await wrapper.setProps({ revealAnswer: false })
  expect(wrapper.text()).not.toContain('上一轮的解答')
  await wrapper.get('.tutor-tools [aria-label="核查原文"]').trigger('click')
  await flushPromises()
  expect(fetch).not.toHaveBeenCalled()
  expect(wrapper.text()).toContain('没有保存原件')
  await wrapper.get('.tutor-tools [aria-label="查证方式"]').trigger('click')
  await wrapper.findAll('.tutor-popup .tool-option').find(button => button.text().includes('主动查证'))!.trigger('click')
  await wrapper.get('textarea').setValue('查证 FIFO')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const body = JSON.parse(String(fetch.mock.calls[0][1].body))
  expect(body).toMatchObject({ reference: '', explanation: '', history: [], searchMode: 'verify', isCorrect: null })
  expect(wrapper.findAll('.tutor-sources a')).toHaveLength(1)
  expect(wrapper.get('.tutor-sources a').attributes('href')).toBe('https://example.org/intro')
  wrapper.unmount()
})
