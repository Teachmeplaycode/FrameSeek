import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { useReviewStore } from '../stores/review'
import type { ParsedQuestion, StudySet } from '../types'
import { updateBankSupplement } from '../services/db/indexedDb'
import { restoreCodeStatement } from '../services/importers/restoreCodeStatement'
import { isCodeReferenceOnly } from '../services/questions/codeStatement'
import CodeStatementRepair from './CodeStatementRepair.vue'
import QuestionEditor from './QuestionEditor.vue'

vi.mock('../services/db/indexedDb', async original => ({ ...await original<typeof import('../services/db/indexedDb')>(),
  updateBankSupplement: vi.fn(), saveAttempt: vi.fn() }))
const old: ParsedQuestion = {
  id: 'cf', type: 'code', stem: '【Codeforces 999999A】Example\n请打开原题链接阅读完整输入输出格式与样例。',
  sourceTag: '公开题源 · Codeforces', originKind: 'authoritative', reference: { url: 'https://codeforces.com/problemset/problem/999999/A', title: 'Codeforces 999999A' },
  programming: { language: 'cpp', tests: [] }, options: [], answer: '', raw: 'CF 999999A', confidence: 0.9,
  warnings: ['该公开题源仅提供原题元数据与链接，请对照原题链接自评或使用 AI 补解析'], enabled: true,
}
const complete = '输入两个整数，输出二者的和。\n样例输入：1 2\n样例输出：3'
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))

function fixture(bank: ParsedQuestion = old) {
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  const saved: StudySet = { id: 'set', title: 'local', sourceFile: 'sample.txt', createdAt: 1, updatedAt: 1, questions: copy([bank]) }
  store.currentSet = copy(saved)
  store.recentSets = [copy(saved)]
  store.slideIndex = 3
  store.quizQuestions = [{ ...copy(old), sourceType: 'code' }]
  store.answers = { cf: 'print(1)' }
  store.answerWorkspaces = { cf: { code: { mode: 'custom', input: 'scratch', tab: 'code' } } }
  store.codeLanguages = { cf: 'cpp' }
  store.hintUsage = { cf: 2 }
  store.codeSubmissions = { cf: { source: 'print(1)', language: 'cpp', result: { verdict: 'accepted', cases: [], passed: 1, total: 1, durationMs: 1 } } }
  const persist = vi.spyOn(store, 'persistQuizDraft').mockResolvedValue()
  vi.mocked(updateBankSupplement).mockImplementation(async (_id, mutate) => { mutate(saved); return saved })
  const state = () => JSON.stringify([store.answers, store.answerWorkspaces, store.hintUsage, store.codeLanguages, store.activeQuestionIndex, store.latestAttempt])
  return { pinia, store, saved, state, persist }
}
beforeEach(() => { vi.resetAllMocks() })

it('keeps a resumed attempt intact while refusing submission, checking and AI review until the local repair succeeds', async () => {
  const { store, saved, state, persist, pinia } = fixture()
  const snapshot = state()
  const q = store.quizQuestions[0]
  await store.submitQuiz()
  expect(store.error).toContain('题面未补齐')
  expect(store.results).toEqual([])
  await store.checkQuestionNow('cf')
  expect(store.instantChecks).toEqual({})
  await expect(store.reviewCode(q)).rejects.toThrow('题面未补齐')
  const wrapper = mount(CodeStatementRepair, { props: { question: q }, global: { plugins: [pinia] } })
  expect(wrapper.get('a').attributes('href')).toBe(old.reference?.url)
  await wrapper.get('button').trigger('click')
  await wrapper.get('textarea').setValue('标题和链接')
  await wrapper.get('.btn-dark').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('题目要求')
  expect(updateBankSupplement).not.toHaveBeenCalled()
  await wrapper.get('textarea').setValue(complete)
  await wrapper.get('.btn-dark').trigger('click')
  await flushPromises()
  expect(saved.questions[0]).toMatchObject({ id: 'cf', stem: complete, sourceTag: '手动补录题面',
    programming: { language: 'cpp', tests: [{ input: '1 2', expected: '3', public: true }] } })
  expect(store.enabledQuestions).toHaveLength(1)
  expect(store.quizQuestions[0].stem).toBe(complete)
  expect(store.codeSubmissions).toEqual({})
  expect(store.error).toBe('')
  expect(persist).toHaveBeenCalled()
  expect(state()).toBe(snapshot)
  wrapper.unmount()
})

it('offers the saved text in preview, excluding a reference solution and keeping manual explanations', async () => {
  const { store, pinia, saved } = fixture({ ...old, raw: complete + '\n答案：private', explanation: '手动注释', explanationEdited: true })
  store.quizQuestions = []
  store.unlockedIndex = 3
  store.openPractice()
  expect(store.slideIndex).toBe(1)
  const wrapper = mount(QuestionEditor, { props: { question: store.currentSet!.questions[0], index: 0, canMergeNext: false },
    global: { plugins: [pinia] } })
  expect(wrapper.text()).toContain('题面待补齐')
  expect(wrapper.text()).not.toContain('private')
  expect(wrapper.find('.source-origin-badge--authoritative').exists()).toBe(false)
  await wrapper.get('.code-repair .btn-dark').trigger('click')
  await flushPromises()
  expect(saved.questions[0]).toMatchObject({ stem: complete, sourceTag: '本地原文', explanation: '手动注释' })
  wrapper.unmount()
})

it('reconciles a stale draft with the same source after reloading without overwriting a newer bank', async () => {
  const { store, state } = fixture({ ...old, stem: complete })
  const before = state()
  await restoreCodeStatement(store, store.quizQuestions[0], complete, true)
  expect(updateBankSupplement).not.toHaveBeenCalled()
  expect(isCodeReferenceOnly(store.quizQuestions[0])).toBe(false)
  expect(state()).toBe(before)
})

it('keeps the draft and a concurrent edit on conflict or storage errors', async () => {
  const { store, saved, state } = fixture()
  const snapshot = state()
  saved.questions[0].stem = '刚刚手动编辑'
  await expect(restoreCodeStatement(store, store.quizQuestions[0], complete)).rejects.toThrow('已变化')
  expect(saved.questions[0].stem).toBe('刚刚手动编辑')
  vi.mocked(updateBankSupplement).mockRejectedValueOnce(new Error('磁盘已满'))
  await expect(restoreCodeStatement(store, store.quizQuestions[0], complete)).rejects.toThrow('磁盘已满')
  expect(store.quizQuestions[0].stem).toBe(old.stem)
  expect(store.currentSet!.questions[0].stem).toBe(old.stem)
  expect(state()).toBe(snapshot)
})

it('offers a sourced Chinese restatement only for the matching legacy identifier and title', async () => {
  const title = 'Yet Another Black Cell Problem'
  const row = { ...old, stem: '【Codeforces 2272C】' + title + '（Rating 1300）\n请打开原题链接阅读完整输入输出格式与样例。',
    reference: { title, url: 'https://codeforces.com/problemset/problem/2272/C' } }
  const { store, pinia, saved, state } = fixture(row)
  store.quizQuestions = [{ ...copy(row), sourceType: 'code' }]
  const snapshot = state()
  const wrapper = mount(CodeStatementRepair, { props: { question: store.quizQuestions[0] }, global: { plugins: [pinia] } })
  expect(wrapper.get('details').text()).toContain('已经涂黑的格子可以重复选择')
  expect(wrapper.get('.btn-dark').text()).toBe('使用中文整理版')
  await wrapper.get('.btn-dark').trigger('click')
  await flushPromises()
  expect(state()).toEqual(snapshot)
  expect(saved.questions[0].sourceTag).toContain('中文整理版')
  expect(store.quizQuestions[0].programming?.tests[0].expected).toBe('2\n1\n2\n3')
  expect(isCodeReferenceOnly(store.quizQuestions[0])).toBe(false)
  expect(store.enabledQuestions).toHaveLength(1)
  expect(store.codeSubmissions).toEqual({})
  expect(saved.questions[0].reference).toEqual(row.reference)
  wrapper.unmount()
  for (const other of [{ ...row, reference: old.reference }, { ...row, originKind: 'source_variant' as const },
    { ...row, stem: row.stem.replace(title, 'Another problem'), reference: { ...row.reference, title: 'Another problem' } }]) {
    const { store: another, pinia: otherPinia } = fixture(other)
    const panel = mount(CodeStatementRepair, { props: { question: another.currentSet!.questions[0] }, global: { plugins: [otherPinia] } })
    expect(panel.text()).not.toContain('使用中文整理版')
    panel.unmount()
  }
})
