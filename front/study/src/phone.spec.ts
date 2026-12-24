import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, ref, type Ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AnswerTabs from './components/AnswerTabs.vue'
import MoreMenu from './components/MoreMenu.vue'
import { useOneOpen } from './services/oneOpen'
import PreviewSlide from './slides/PreviewSlide.vue'
import ResultSlide from './slides/ResultSlide.vue'
import { useReviewStore } from './stores/review'
import type { GradedQuestion, ParsedQuestion, StudySet } from './types'

const screen = (phone: boolean) => vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }))
const question = (id: string, more: Partial<ParsedQuestion> = {}): ParsedQuestion => ({
  id, type: 'choice', stem: `第 ${id} 题的题干`, options: [{ label: 'A', text: '左侧' }, { label: 'B', text: '右侧' }],
  answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true, ...more,
})
const bank = (...questions: ParsedQuestion[]): StudySet => ({ id: 'set', title: '布光练习', sourceFile: '布光练习.txt', createdAt: 1, updatedAt: 1, questions })
const lines = (wrapper: ReturnType<typeof mount>) => wrapper.findAll('.question-line')

beforeEach(() => {
  setActivePinia(createPinia())
  screen(true)
  vi.stubGlobal('scrollTo', vi.fn())
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('questions of a list on a phone', () => {
  function listOf(ids: Ref<string[]>) {
    let api!: ReturnType<typeof useOneOpen>
    mount(defineComponent({ setup() { api = useOneOpen((id) => 'row-' + id, () => ids.value); return () => null } }))
    return api
  }

  it('open one at a time, and what has been open is kept', () => {
    const { open, seen, toggle } = listOf(ref(['a', 'b']))
    expect(open.value).toBe('')
    toggle('a')
    toggle('b')
    expect(open.value).toBe('b')
    expect([...seen]).toEqual(['a', 'b'])
    toggle('b')
    expect(open.value).toBe('')
  })

  it('stand open when there is nothing to choose from', async () => {
    const ids = ref(['a', 'b'])
    const { open, toggle } = listOf(ids)
    ids.value = ['b']
    await flushPromises()
    expect(open.value).toBe('b')
    toggle('b')
    expect(open.value).toBe('')
  })
})

describe('the menu behind three dots', () => {
  it('closes on a choice, on Escape and on a press beside it', async () => {
    const chosen = vi.fn()
    const wrapper = mount(MoreMenu, { attachTo: document.body })
    const trigger = wrapper.get('button')
    const shown = () => wrapper.find('.menu').exists()
    await trigger.trigger('click')
    expect(shown()).toBe(true)
    expect(trigger.attributes('aria-expanded')).toBe('true')
    await wrapper.trigger('keydown', { key: 'Escape' })
    expect(shown()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
    await trigger.trigger('click')
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await flushPromises()
    expect(shown()).toBe(false)

    const menu = mount(MoreMenu, { attachTo: document.body, slots: { default: '<button type="button" class="pick">背诵</button><button type="button" role="combobox">范围</button>' } })
    await menu.get('button').trigger('click')
    menu.get('.pick').element.addEventListener('click', chosen)
    await menu.get('[role=combobox]').trigger('click')
    expect(menu.find('.menu').exists()).toBe(true)
    await menu.get('.pick').trigger('click')
    expect(chosen).toHaveBeenCalledOnce()
    expect(menu.find('.menu').exists()).toBe(false)
  })
})

describe('the pad beside an answer', () => {
  it('is one button below it until there is something on it', async () => {
    const store = useReviewStore()
    const wrapper = mount(AnswerTabs, {
      props: { questionId: 'q', disabled: false, tucked: true, modelValue: false, 'onUpdate:modelValue': (value: boolean) => wrapper.setProps({ modelValue: value }) },
      slots: { default: '<textarea aria-label="答案" />' },
      global: { stubs: { AnswerScratchpad: true, LiquidPill: true } },
    })
    expect(wrapper.find('[role=tablist]').exists()).toBe(false)
    expect(wrapper.find('.answer-tabs__paper').attributes('role')).toBeUndefined()
    await wrapper.get('.answer-tabs__pad').trigger('click')
    expect(wrapper.get('[role=tab][aria-selected=true]').text()).toContain('草稿')
    await wrapper.findAll('[role=tab]')[0]!.trigger('click')
    expect(wrapper.find('[role=tablist]').exists()).toBe(false)
    store.answerWorkspaces = { q: { notes: '先列已知量' } } as unknown as typeof store.answerWorkspaces
    await flushPromises()
    expect(wrapper.findAll('[role=tab]').map((tab) => tab.text())).toEqual(['正式答案', '草稿'])
    expect(wrapper.find('.answer-tabs__pad').exists()).toBe(false)
  })
})

describe('the marks of a round', () => {
  const graded = (id: string, status: GradedQuestion['status']) => ({ question: question(id), userAnswer: status === 'correct' ? 'A' : 'B', status, score: status === 'correct' ? 100 : 0, detail: '' }) as GradedQuestion
  function result(...results: GradedQuestion[]) {
    const store = useReviewStore()
    store.currentSet = bank(...results.map((item) => item.question))
    store.results = results
    return mount(ResultSlide, { global: { stubs: { ResultReview: { props: ['result'], template: '<article class="review">{{ result.question.stem }}</article>' }, RoundSummary: true, QuestionPixels: true, LiquidPill: true } } })
  }

  it('are one line each on a phone, and the chosen one opens', async () => {
    const wrapper = result(graded('1', 'correct'), graded('2', 'wrong'))
    expect(lines(wrapper).map((line) => line.text())).toEqual(['1第 1 题的题干答对', '2第 2 题的题干答错'])
    expect(wrapper.findAll('.review')).toHaveLength(0)
    await lines(wrapper)[1]!.trigger('click')
    expect(wrapper.findAll('.review').map((item) => item.text())).toEqual(['第 2 题的题干'])
    expect(lines(wrapper)[1]!.attributes('aria-label')).toBe('收起第 2 题')
  })

  it('need no press when the round had one question', () => {
    expect(result(graded('1', 'wrong')).findAll('.review')).toHaveLength(1)
  })

  it('are all spread out on a wide screen', () => {
    screen(false)
    const wrapper = result(graded('1', 'correct'), graded('2', 'wrong'))
    expect(lines(wrapper)).toHaveLength(0)
    expect(wrapper.findAll('.review')).toHaveLength(2)
  })
})

describe('questions read from a photo', () => {
  const doubt = '请对照原页核对识别内容和答案。'
  const read = (id: string, more: Partial<ParsedQuestion> = {}) => question(id, {
    ocrReviewState: 'needs_review', warnings: [doubt], visual: { source: 'ocr', assetId: 'page', box: { x: 0, y: Number(id) / 10, width: 1, height: 0.08 } } as ParsedQuestion['visual'], ...more,
  })
  const editor = { props: ['question'], template: '<article class="editor">{{ question.id }}</article>' }
  function preview(...questions: ParsedQuestion[]) {
    const store = useReviewStore()
    store.currentSet = bank(...questions)
    store.unlockedIndex = 1
    store.assetUrls = { page: 'blob:page' }
    vi.spyOn(store, 'saveCurrentSet').mockResolvedValue(undefined)
    return { store, wrapper: mount(PreviewSlide, { global: { stubs: { QuestionEditor: editor, BankSourceRecheck: true, KnowledgeAction: true, ImportNotices: true } } }) }
  }

  it('are a list of lines, and what still waits says so', async () => {
    const { wrapper } = preview(read('1'), question('2'))
    expect(lines(wrapper).map((line) => line.text())).toEqual(['1第 1 题的题干待确认', '2第 2 题的题干'])
    expect(wrapper.findAll('.editor')).toHaveLength(0)
    await lines(wrapper)[0]!.trigger('click')
    expect(wrapper.findAll('.editor').map((item) => item.text())).toEqual(['1'])
  })

  it('stand open when there is only one', () => {
    expect(preview(read('1')).wrapper.findAll('.editor')).toHaveLength(1)
  })

  it('are taken in together, except those something speaks against', () => {
    const { store } = preview(read('1'), read('2'), read('3', { warnings: [doubt, '选项 C 可能缺失。'] }), read('4', { ignored: true }))
    expect(store.cleanOcrQuestions().map((item) => item.id)).toEqual(['1', '2'])
    expect(store.acceptCleanOcr()).toBe(2)
    expect(store.currentSet!.questions.map((item) => item.ocrReviewState)).toEqual(['confirmed', 'confirmed', 'needs_review', 'needs_review'])
    expect(store.cleanOcrQuestions()).toEqual([])
  })

  it('are taken in by going on to practise', () => {
    const { store } = preview(read('1'), read('2'))
    store.openPractice()
    expect(store.slideIndex).toBe(2)
    expect(store.enabledQuestions).toHaveLength(2)
    expect(store.saveCurrentSet).toHaveBeenCalledOnce()
  })
})
