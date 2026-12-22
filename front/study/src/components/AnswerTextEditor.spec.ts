import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useReviewStore } from '../stores/review'
import type { QuizQuestion } from '../types'
import AnswerTextEditor from './AnswerTextEditor.vue'
import QuizCard from './QuizCard.vue'
import QuizSlide from '../slides/QuizSlide.vue'

function makeQuestion(overrides: Partial<QuizQuestion> = {}): QuizQuestion {
  return {
    id: 'q1',
    type: 'short',
    sourceType: 'short',
    stem: '请说明面向对象编程的核心特征。',
    options: [],
    answer: '封装、继承、多态',
    raw: '',
    confidence: 1,
    warnings: [],
    enabled: true,
    ...overrides,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AnswerTextEditor', () => {
  it('inserts auto-incremented numbered bullets, symbols, and inline formulas at selection', async () => {
    const wrapper = mount(AnswerTextEditor, {
      props: {
        modelValue: '1. 第一点',
        label: '输入你的答案',
        showTools: true,
        showSymbols: true,
      },
    })
    const ta = wrapper.get('textarea').element as HTMLTextAreaElement
    ta.setSelectionRange(ta.value.length, ta.value.length)

    await wrapper.get('button[aria-label="有序分点"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['1. 第一点\n2. '])

    await wrapper.setProps({ modelValue: 'x+y' })
    ta.setSelectionRange(0, 3)
    await wrapper.get('button[aria-label="行内公式"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['$x+y$'])

    // Open shared MathSymbolPalette, search for alpha, and insert it
    await wrapper.setProps({ modelValue: '' })
    ta.setSelectionRange(0, 0)
    await wrapper.get('button[aria-label="常用符号与公式"]').trigger('click')
    await wrapper.get('input[aria-label="搜索符号"]').setValue('alpha')
    await wrapper.get('button[aria-label="插入alpha"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['α'])
    wrapper.unmount()
  })

  it('supports formatting, undo/redo, live preview, and fullscreen expand with Escape exit', async () => {
    const wrapper = mount(AnswerTextEditor, {
      attachTo: document.body,
      props: {
        modelValue: '核心结论',
        label: '输入你的答案',
        showTools: true,
        showSymbols: true,
        showPreview: true,
        showExpand: true,
      },
    })
    try {
      const ta = wrapper.get('textarea').element as HTMLTextAreaElement
      ta.setSelectionRange(0, 4)

      await wrapper.get('button[aria-label="加粗"]').trigger('click')
      expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['**核心结论**'])
      await wrapper.setProps({ modelValue: '**核心结论**' })

      // Undo via toolbar restores original text; Redo re-applies bold
      await wrapper.get('button[aria-label="撤销"]').trigger('click')
      expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['核心结论'])
      await wrapper.setProps({ modelValue: '核心结论' })

      await wrapper.get('button[aria-label="重做"]').trigger('click')
      expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['**核心结论**'])
      await wrapper.setProps({ modelValue: '**核心结论**' })

      // Live preview renders bold prose cleanly
      await wrapper.get('button[aria-label="预览效果"]').trigger('click')
      expect(wrapper.get('.answer-editor__preview strong').text()).toBe('核心结论')
      await wrapper.get('button[aria-label="返回编辑"]').trigger('click')

      // Expand & Escape exit
      await wrapper.get('button[aria-label="专注放大"]').trigger('click')
      expect(wrapper.find('.answer-editor--expanded').exists()).toBe(true)
      await wrapper.get('textarea').trigger('keydown', { key: 'Escape' })
      expect(wrapper.find('.answer-editor--expanded').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each(['missing', 'denied'])('copies a document with a %s clipboard API and restores the editor selection', async mode => {
    const modelValue = '解题步骤\n计算结果'
    const wrapper = mount(AnswerTextEditor, {
      attachTo: document.body, props: { modelValue, showTools: true, showCalculator: true },
    })
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const command = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const copy = vi.fn(() => {
      const el = document.querySelector('textarea')!
      return el.value.slice(el.selectionStart, el.selectionEnd)
    })
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true,
        value: mode === 'missing' ? undefined : { writeText: () => Promise.reject(new Error('denied')) } })
      Object.defineProperty(document, 'execCommand', { configurable: true, value: () => copy() === modelValue })
      const doc = wrapper.get('.ProseMirror').element as HTMLElement
      const selection = window.getSelection()!
      const range = document.createRange()
      range.selectNodeContents(doc.querySelector('p')!)
      selection.removeAllRanges()
      selection.addRange(range)
      const selected = selection.toString()
      expect(selected).toContain('解题步骤')
      await wrapper.get('button[aria-label="复制内容"]').trigger('click')
      await flushPromises()
      expect(copy).toHaveReturnedWith(modelValue)
      expect(wrapper.find('button[aria-label="已复制"]').exists()).toBe(true)
      expect(document.querySelector('textarea')).toBeNull()
      expect(selection.toString()).toBe(selected)
    } finally {
      wrapper.unmount()
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
      if (command) Object.defineProperty(document, 'execCommand', command)
      else Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('supports one-click clear with undo recovery and Ctrl/Cmd+Enter submit', async () => {
    const wrapper = mount(AnswerTextEditor, {
      props: {
        modelValue: '初始答案内容',
        label: '输入你的答案',
        limit: 10,
      },
    })
    await wrapper.get('button[aria-label="清空内容"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([''])

    await wrapper.setProps({ modelValue: '' })
    await wrapper.get('button[aria-label="撤销清空"]').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['初始答案内容'])

    await wrapper.setProps({ modelValue: '一二三四五六七八九十一' })
    expect(wrapper.get('[role="alert"]').text()).toContain('10')

    await wrapper.get('textarea').trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(wrapper.emitted('submit')).toHaveLength(1)
    wrapper.unmount()
  })
})

describe('unified quiz editor & review workflow', () => {
  it('transfers scratchpad notes into the formal answer and returns to the formal tab', async () => {
    const pinia = createPinia()
    const store = useReviewStore(pinia)
    const q = makeQuestion()
    store.quizQuestions = [q]
    vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)

    const wrapper = mount(QuizCard, {
      props: { question: q, index: 0, total: 1, value: '已有要点' },
      global: { plugins: [pinia] },
    })
    try {
      expect(wrapper.find('.answer-editor').exists()).toBe(true)
      const [answerTab, scratchTab] = wrapper.findAll('[role=tab]')
      await scratchTab.trigger('click')
      const notes = wrapper.findAll('[role=tabpanel]')[1].get('.ProseMirror')
      await notes.trigger('paste', { clipboardData: { getData: () => '补充推导步骤', files: [] } })
      await flushPromises()
      await wrapper.get('button[aria-label="填入正式答案"]').trigger('click')
      expect(wrapper.emitted('answer')?.at(-1)).toEqual(['q1', '已有要点\n补充推导步骤'])
      expect(answerTab.attributes('aria-selected')).toBe('true')
    } finally {
      wrapper.unmount()
    }
  })

  it('supports keyboard choice selection and Ctrl/Cmd+Enter check-then-next in QuizSlide', async () => {
    const pinia = createPinia()
    const store = useReviewStore(pinia)
    const choiceQ = makeQuestion({
      id: 'c1',
      type: 'choice',
      sourceType: 'choice',
      stem: '以下哪项是调度算法？',
      options: [
        { label: 'A', text: 'RR' },
        { label: 'B', text: 'TCP' },
      ],
      answer: 'A',
    })
    const shortQ = makeQuestion({ id: 's1' })
    store.quizQuestions = [choiceQ, shortQ]
    store.uiPrefs.gradingMode = 'instant'
    store.uiPrefs.autoAdvance = false
    vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
    const checkSpy = vi.spyOn(store, 'checkQuestionNow').mockResolvedValue(undefined)

    const wrapper = mount(QuizSlide, { attachTo: document.body, global: { plugins: [pinia] } })
    try {
      expect(wrapper.find('.quiz-progress__fill').exists()).toBe(true)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true }))
      await flushPromises()
      expect(store.answers.c1).toBe('B')
      expect(checkSpy).toHaveBeenCalledWith('c1')

      store.jumpToQuestion(1)
      await flushPromises()
      await wrapper.get('.answer-editor .ProseMirror').trigger('paste', { clipboardData: { getData: () => '公平、高效', files: [] } })
      await wrapper.get('.answer-editor .ProseMirror').trigger('keydown', { key: 'Enter', metaKey: true })
      expect(checkSpy).toHaveBeenCalledWith('s1')

      // Pressing Enter on a focused quiz button after instant grading should not hijack button activation.
      store.jumpToQuestion(0)
      store.instantChecks.c1 = {
        question: choiceQ,
        status: 'correct',
        score: 1,
        userAnswer: 'B',
        expectedAnswer: 'B',
        detail: '正确',
      }
      await flushPromises()
      const btn = wrapper.find('button')
      btn.element.focus()
      const enterOnBtn = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      btn.element.dispatchEvent(enterOnBtn)
      await flushPromises()
      expect(enterOnBtn.defaultPrevented).toBe(false)
      expect(store.activeQuestionIndex).toBe(0)
    } finally {
      wrapper.unmount()
    }
  })

  it('forwards textarea keydown events and keeps TeX multiplication spans intact in preview', async () => {
    const wrapper = mount(AnswerTextEditor, {
      props: {
        modelValue: '公式 $a*b*c$ 与 *斜体*',
        showPreview: true,
        showTools: true,
      },
    })
    await wrapper.get('textarea').trigger('keydown', { key: 'Tab' })
    expect(wrapper.emitted('keydown')?.length).toBe(1)

    await wrapper.get('button[aria-label="预览效果"]').trigger('click')
    await flushPromises()
    const italics = wrapper.findAll('.answer-editor__preview em').map((el) => el.text())
    expect(italics).toEqual(['斜体'])
    expect(wrapper.get('.answer-editor__preview').text()).not.toContain('$a')
  })
})
