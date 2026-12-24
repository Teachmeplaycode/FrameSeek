import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveImportedStudySet } from './services/db/indexedDb'
import * as drafts from './services/quiz/draft'
import ImportSlide from './slides/ImportSlide.vue'
import SetupSlide from './slides/SetupSlide.vue'
import { useReviewStore } from './stores/review'
import type { QuizDraft, StudySet } from './types'

vi.mock('./services/db/indexedDb', async (importOriginal) => ({
  ...Object.fromEntries(Object.entries(await importOriginal<object>()).map(([name, value]) =>
    [name, typeof value === 'function' ? vi.fn(() => Promise.resolve(name.startsWith('list') ? [] : undefined)) : value])),
}))

const bank = (id: string, title: string): StudySet => ({
  id, title, sourceFile: `${title}.docx`, createdAt: 1, updatedAt: 1,
  questions: [{ id: `${id}_1`, type: 'choice', stem: '主光放在哪一侧？', options: [{ label: 'A', text: '前侧' }, { label: 'B', text: '背后' }],
    answer: 'A', raw: '', confidence: 0.9, warnings: [], enabled: true }],
})
const file = () => new File(['一、选择题\n1. 轮廓光有什么用？\nA. 分开人物和背景\nB. 照亮全场\n答案：A'], '补光.txt')

/** Somebody has answered the first question of 「布光」, left, and chosen another file on the import page. */
async function midRound({ room = true } = {}) {
  let draft: QuizDraft | null = null
  const write = vi.spyOn(drafts, 'writeQuizDraft').mockImplementation(async (value) => { if (room) draft = JSON.parse(JSON.stringify(value)); return room })
  vi.spyOn(drafts, 'readQuizDraft').mockImplementation(async () => draft)
  const clear = vi.spyOn(drafts, 'clearQuizDraft').mockImplementation(async (id) => { if (!id || draft?.studySetId === id) draft = null })
  const store = useReviewStore()
  store.aiImportEnabled = false
  store.recentSets = [bank('light', '布光')]
  await store.loadStudySet(store.recentSets[0])
  store.startQuiz()
  store.setAnswer('light_1', 'B')
  await flushPromises()
  store.openStation('import')
  write.mockClear()
  clear.mockClear()
  return { store, clear }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('scrollTo', vi.fn())
  vi.mocked(saveImportedStudySet).mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a file chosen while a round is not handed in', () => {
  it('opens its bank, and the round can be gone back to with what was answered', async () => {
    const { store, clear } = await midRound()
    await store.importFiles([file()])
    expect(store.currentSet?.title).toBe('补光')
    expect([store.station, store.slideIndex]).toEqual([null, 1])
    expect(clear).not.toHaveBeenCalled()

    const page = mount(SetupSlide, { attachTo: document.body })
    const back = page.findAll('button').find((button) => button.text() === '回到没交卷的一轮')!
    await back.trigger('click')
    await vi.waitFor(() => expect(store.slideIndex).toBe(3))
    expect(store.currentSet?.title).toBe('布光')
    expect(store.answers).toEqual({ light_1: 'B' })
    expect(store.keptRound).toBe('')
    page.unmount()
  })

  it('goes on with the kept round when its bank is opened from the shelf, whatever was looked at in between', async () => {
    const { store } = await midRound()
    store.recentSets.push(bank('sound', '收音'))
    await store.openBeside(store.recentSets[1])
    store.openPractice()
    expect([store.currentSet?.title, store.slideIndex, store.keptRound]).toEqual(['收音', 2, 'light'])
    await store.openBeside(store.recentSets[0])
    store.openPractice()
    await vi.waitFor(() => expect(store.slideIndex).toBe(3))
    expect(store.answers).toEqual({ light_1: 'B' })
    expect(store.keptRound).toBe('')
  })

  it('gives the kept round up once a new one is begun', async () => {
    const { store } = await midRound()
    await store.importFiles([file()])
    store.startQuiz()
    expect(store.keptRound).toBe('')
    expect(store.quizQuestions).toHaveLength(1)
  })

  it('does not take anybody away from another page, and says on the import page that the file is there', async () => {
    const { store } = await midRound()
    const running = store.importFiles([file()])
    store.goTo(3)
    await running
    expect([store.currentSet?.title, store.slideIndex]).toEqual(['布光', 3])

    store.openStation('import')
    const page = mount(ImportSlide, { props: { embedded: true }, attachTo: document.body })
    expect(page.get('.import-batch').text()).toContain('已保存到题库')
    await page.findAll('button').find((button) => button.text() === '查看题目')!.trigger('click')
    await vi.waitFor(() => expect(store.currentSet?.title).toBe('补光'))
    expect(store.keptRound).toBe('light')
    page.unmount()
  })

  it('stays with the round when there is no room to keep it, and says where the file is', async () => {
    const { store } = await midRound({ room: false })
    await store.importFiles([file()])
    expect(store.currentSet?.title).toBe('布光')
    expect(store.answers).toEqual({ light_1: 'B' })
    const page = mount(ImportSlide, { props: { embedded: true } })
    expect(page.get('.import-batch').text()).toContain('已保存到题库')
    page.unmount()
  })

  it('leaves a running round alone when it came from the chat, which shows the result itself', async () => {
    const { store } = await midRound()
    await store.importFiles([file()], { mode: 'questions', useAi: false, fromChat: true })
    expect(store.currentSet?.title).toBe('布光')
    expect(store.importBatch[0].status).toBe('complete')
  })
})

it('a page that cannot take a file says why', async () => {
  const store = useReviewStore()
  store.submitting = true
  const page = mount(ImportSlide, { props: { embedded: true } })
  expect(page.get('.file-drop').text()).toContain('上一轮正在判分')
  expect(page.get('input[type=file]').attributes('disabled')).toBeDefined()
  store.submitting = false
  await flushPromises()
  expect(page.get('input[type=file]').attributes('disabled')).toBeUndefined()
  page.unmount()
})
