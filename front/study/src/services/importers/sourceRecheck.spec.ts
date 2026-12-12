import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import PreviewSlide from '../../slides/PreviewSlide.vue'
import BankSourceRecheck from '../../components/BankSourceRecheck.vue'
import { useReviewStore } from '../../stores/review'
import type { ImportedText, ParsedQuestion, StudyAsset, StudySet } from '../../types'
import { parseQuestions } from '../parser/questionParser'
import { importStudyFile } from './fileImporter'
import { prepareQuestionFigureAssets } from './figureAssets'
import { applySourceReport, inspectSourceBank } from './sourceRecheck'

const db = vi.hoisted(() => ({
  get: vi.fn(), getAllFromIndex: vi.fn(), transaction: vi.fn(), read: vi.fn(), file: vi.fn(), put: vi.fn(), add: vi.fn(),
}))
vi.mock('idb', () => ({ openDB: async () => db }))
vi.mock('./fileImporter', { spy: true })
vi.mock('./figureAssets', { spy: true })

const source: StudyAsset = { id: 'source', studySetId: 'set', mimeType: 'application/octet-stream', width: 0,
  height: 0, createdAt: 1, blob: new Blob(['sample']) }
const text = '选择题\n1. 选择结果。\nA. 甲 B. 乙\nＣ．丙 D. 丁\n答：D\n应用题\n1. 根据下表计算。\n解：略。\n2. 保留此题。\n答：保留。'
const [choice, figure, other] = parseQuestions(text)
const missing: ParsedQuestion = { ...choice, options: choice.options.filter(o => o.label !== 'C'),
  stem: choice.stem + '\nＣ．丙 D. 丁', explanation: '旧 AI 讲解', explanationSource: 'ai',
  explanationTask: { version: 'old', status: 'complete', attempts: 1 } }
const mixed = { ...figure, explanation: '原文讲解', explanationFigureAssetIds: ['input', 'hidden'] }
const good = { ...figure, figureAssetIds: ['i'], explanationFigureAssetIds: ['h'] }
const imported: ImportedText = { sourceFile: '样例.docx', title: '样例', text, questions: [choice, good, other] }
const signal = new AbortController().signal
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))

function fixture(questions: ParsedQuestion[] = [missing, mixed, other]) {
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  let saved: StudySet = { id: 'set', title: '样例', sourceFile: '样例.docx', sourceAssetId: source.id, questions: copy(questions),
    createdAt: 1, updatedAt: 2, docxChoicesRecovered: true, docxFigureRecovery: { addedQuestionIds: [] } }
  store.currentSet = copy(saved)
  store.recentSets = [copy(saved)]
  store.quizQuestions = [{ ...missing, sourceType: missing.type }]
  store.answers = { [missing.id]: 'B' }
  store.loadAssetUrls = vi.fn(async () => {})
  db.get.mockImplementation(async () => copy(saved))
  db.read.mockImplementation(async () => copy(saved))
  db.file.mockResolvedValue(source)
  db.put.mockImplementation(async (s: StudySet) => { saved = copy(s) })
  db.getAllFromIndex.mockResolvedValue([source])
  db.transaction.mockReturnValue({
    objectStore: (name: string) => name === 'studySets' ? { get: db.read, put: db.put } : { get: db.file, add: db.add },
    done: Promise.resolve(), abort: vi.fn(),
  })
  vi.mocked(importStudyFile).mockResolvedValue(imported)
  vi.mocked(prepareQuestionFigureAssets).mockResolvedValue({ assets: [], byId: new Map([['i', 'input'], ['h', 'hidden']]) })
  return { pinia, store, saved: () => saved, scan: () => inspectSourceBank(store.currentSet!, signal) }
}

beforeEach(() => { vi.resetAllMocks() })

it('mounts an independent DOCX check in the preview and explains a missing original without starting an import', async () => {
  const { pinia, store } = fixture()
  delete store.currentSet!.sourceAssetId
  const wrapper = mount(PreviewSlide, { global: { plugins: [pinia], stubs: { QuestionEditor: true, StudyFilter: true } } })
  expect(wrapper.get('.source-check').text()).toContain('未保存 Word 原件')
  await wrapper.get('.source-check button').trigger('click')
  await flushPromises()
  expect(wrapper.get('.source-check [role=alert]').text()).toContain('未找到')
  expect(importStudyFile).not.toHaveBeenCalled()
  store.currentSet = { ...store.currentSet!, sourceFile: '资料.pdf' }
  await flushPromises()
  expect(wrapper.find('.source-check').exists()).toBe(false)
  wrapper.unmount()
})

it('runs the local preview, apply, inspect and undo actions without touching the quiz, grades or original explanations', async () => {
  const { pinia, store, saved } = fixture()
  const before = JSON.stringify(saved().questions)
  const draft = JSON.stringify([store.answers, store.quizQuestions, store.results, store.mistakes])
  const wrapper = mount(BankSourceRecheck, { global: { plugins: [pinia] } })
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('可修复 2 题')
  expect(wrapper.text()).toContain('选项 A、B、D → A、B、C、D')
  expect(wrapper.text()).toContain('题图 0 → 1 张')
  expect(wrapper.text()).toContain('清除旧 AI 解析')
  expect(db.transaction).not.toHaveBeenCalled()
  await wrapper.get('li button').trigger('click')
  expect(wrapper.emitted('inspect')).toEqual([[missing.id]])
  await wrapper.get('.btn-dark').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('已修复 2 题')
  expect(saved().questions[0].explanation).toBeUndefined()
  expect(saved().questions[0].explanationTask).toBeUndefined()
  expect(saved().questions[1]).toMatchObject({ explanation: '原文讲解', figureAssetIds: ['input'], explanationFigureAssetIds: ['hidden'] })
  expect(store.recentSets[0].questions[0].options).toHaveLength(4)
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('可修复 0 题')
  await wrapper.get('.source-check__actions button:last-child').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('已撤销 2 题')
  expect(JSON.stringify(saved().questions)).toBe(before)
  expect(JSON.stringify([store.answers, store.quizQuestions, store.results, store.mistakes])).toBe(draft)
  expect(db.transaction.mock.calls).toEqual([[['studySets', 'assets'], 'readwrite'], [['studySets', 'assets'], 'readwrite']])
  wrapper.unmount()
})

it('keeps a concurrent background explanation, skips an unsaved change during undo and only writes needed assets', async () => {
  const { store, saved, scan } = fixture()
  vi.mocked(prepareQuestionFigureAssets).mockResolvedValue({
    assets: [{ ...source, id: 'new-input' }, { ...source, id: 'unrelated' }], byId: new Map([['i', 'new-input'], ['h', 'hidden']]),
  })
  saved().questions[1].explanationFigureAssetIds = ['hidden']
  store.currentSet!.questions[1].explanationFigureAssetIds = ['hidden']
  const plan = await scan()
  expect(plan.changes).toHaveLength(2)
  saved().questions[0].explanation = '刚刚补写'
  const result = await applySourceReport(store, plan, signal)
  expect(result.applied).toHaveLength(1)
  expect(result.conflicts).toHaveLength(1)
  expect(saved().questions[0].explanation).toBe('刚刚补写')
  expect(saved().questions[0].options).toHaveLength(3)
  expect(db.add).toHaveBeenCalledOnce()
  expect(db.add).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-input' }))
  expect(store.loadAssetUrls).toHaveBeenCalledOnce()
  store.currentSet!.questions[1].stem = '未保存的编辑'
  await expect(applySourceReport(store, result.undo, signal)).rejects.toThrow('未覆盖')
  expect(db.put).toHaveBeenCalledOnce()
  expect(store.currentSet!.questions[1].stem).toBe('未保存的编辑')
})

it('preserves manual explanations, ignored rows and other new edits when applying and undoing', async () => {
  const { store, saved, scan } = fixture([{ ...missing, explanationEdited: true, explanation: '手改' }, { ...mixed, ignored: true }, other])
  const plan = await scan()
  expect(plan.skipped).toBe(1)
  expect(plan.changes).toHaveLength(1)
  expect(plan.review).toEqual([])
  const result = await applySourceReport(store, plan, signal)
  expect(saved().questions[0].explanation).toBe('手改')
  expect(saved().questions[1].figureAssetIds).toBeUndefined()
  saved().questions[2].explanation = '另一题的新内容'
  await applySourceReport(store, result.undo, signal)
  expect(saved().questions[2].explanation).toBe('另一题的新内容')
  expect(saved().questions[0].explanation).toBe('手改')
})

it('reports conflicts, missing rows and ambiguous anchors without restoring manually removed rows', async () => {
  const { scan } = fixture([{ ...missing, answer: 'B' }, mixed])
  vi.mocked(importStudyFile).mockResolvedValue({ ...imported, questions: [choice, good, { ...good, id: 'same-stem' }, other] })
  const plan = await scan()
  expect(plan.changes).toEqual([])
  expect(plan.review.map(r => r.detail).join(' ')).toMatch(/冲突.*多个候选.*漏导/)
  expect(db.put).not.toHaveBeenCalled()
})

it.each(['file', 'source', 'changed', 'cancelled', 'switched'])('prevents a stale or missing input from being committed (%s)', async mode => {
  const { store, scan } = fixture()
  if (mode === 'file') {
    db.getAllFromIndex.mockResolvedValueOnce([])
    await expect(scan()).rejects.toThrow('未找到')
    expect(importStudyFile).not.toHaveBeenCalled()
  } else {
    const plan = await scan()
    const controller = new AbortController()
    if (mode === 'source') db.file.mockResolvedValueOnce({ ...source, createdAt: 99 })
    if (mode === 'changed') store.currentSet!.sourceAssetId = 'other-source'
    if (mode === 'cancelled') controller.abort()
    if (mode === 'switched') store.currentSet = { ...store.currentSet!, id: 'other-bank' }
    await expect(applySourceReport(store, plan, controller.signal)).rejects.toThrow()
  }
  expect(db.put).not.toHaveBeenCalled()
})
