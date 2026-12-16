import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia } from 'pinia'
import { useReviewStore } from '../../stores/review'
import type { ParsedQuestion, StudySet } from '../../types'
import { getStoredStudySet, updateBankSupplement } from '../db/indexedDb'
import { publicStudySignedIn } from '../studyIdentity'
import { aiRequest } from './aiImporter'
import { repairPlan, repairPublicBank } from './publicRepair'

vi.mock('../db/indexedDb', () => ({ getStoredStudySet: vi.fn(), updateBankSupplement: vi.fn() }))
vi.mock('./aiImporter', () => ({ aiRequest: vi.fn() }))
vi.mock('../studyIdentity', async importOriginal => ({
  ...await importOriginal<typeof import('../studyIdentity')>(), publicStudySignedIn: vi.fn(),
}))

function row(id: string, patch?: Partial<ParsedQuestion>): ParsedQuestion {
  return { id, stem: '哪个数为偶数？', options: [{ label: 'A', text: '4' }, { label: 'B', text: '5' }],
    type: 'choice', answer: 'A', answerSource: 'source', raw: 'not part of a request', warnings: [], enabled: true,
    confidence: 1, ...patch }
}
let bank: StudySet
let store: ReturnType<typeof useReviewStore>
let controller: AbortController
const run = (explicit = false) => repairPublicBank(store, bank.id, controller.signal, explicit)
beforeEach(() => {
  vi.resetAllMocks()
  bank = { id: 'test', sourceFile: 'test.doc', title: '演示', createdAt: 0, updatedAt: 0, origin: 'questions', questions: [
    row('missing', { answer: '', answerSource: 'missing', answerNeedsReview: true }),
    row('explain'), row('done', { explanation: '原解' }),
  ] }
  vi.mocked(publicStudySignedIn).mockReturnValue(true)
  vi.mocked(getStoredStudySet).mockImplementation(async () => structuredClone(bank))
  vi.mocked(updateBankSupplement).mockImplementation(async (_, update) => { update(bank); return structuredClone(bank) })
  controller = new AbortController()
  store = useReviewStore(createPinia())
  store.currentSet = structuredClone(bank)
  store.recentSets = [store.currentSet]
})

it('batches only safely addressable text, omitting pictures, damaged or oversized rows and edits', () => {
  bank.questions.push(row('dupe'), row('dupe'), row('visual', { figureAssetIds: ['image'] }),
    row('missingFigure', { stem: '根据下图选出正确答案。' }), row('placeholder', { stem: '所示形状为〔原件附图〕' }),
    row('ignored', { ignored: true }), row('deleted', { explanationEdited: true }),
    row('large', { stem: 'x'.repeat(8001), answer: '' }), row('partial', { optionNeedsReview: true }),
    ...Array.from({ length: 12 }, (_, i) => row(String(i))))
  const plan = repairPlan(bank)
  expect(plan.map(batch => [batch.kind, batch.rows.length])).toEqual([['answer', 1], ['explain', 12], ['explain', 1]])
  expect(plan[0].rows[0].id).toBe('missing')
})

it('persists valid suggestions before a quota failure, retries gaps only and never replaces the key', async () => {
  vi.mocked(aiRequest).mockResolvedValueOnce({ suggestions: {
    missing: { suggestedAnswer: 'A', answerRepairNote: '可整除' },
  } }).mockRejectedValueOnce(new Error('额度不足'))
  await expect(run()).rejects.toThrow('额度不足')
  expect(bank.questions[0]).toMatchObject({ answer: '', suggestedAnswer: 'A', answerNeedsReview: true })
  expect(store.currentSet!.questions[0].suggestedAnswer).toBe('A')
  const request = String(vi.mocked(aiRequest).mock.calls[0][1]?.body)
  expect(request).not.toMatch(/原解|not part|test.doc/)
  expect(JSON.parse(request).questions.map((q: ParsedQuestion) => q.id)).toEqual(['missing'])
  vi.mocked(aiRequest).mockResolvedValueOnce({ explanations: { explain: '可以被 2 整除', done: '错' } })
  await run(true)
  expect(vi.mocked(aiRequest).mock.calls.map(call => call[0])).toEqual(['/answers/suggest', '/answers/explain/batch', '/answers/explain/batch'])
  expect(store.currentSet!.questions[1]).toMatchObject({ answer: 'A', explanation: '可以被 2 整除', explanationSource: 'ai' })
  expect(bank.questions[2].explanation).toBe('原解')
  expect(repairPlan(bank)).toHaveLength(0)
})

it('protects edits made while waiting for a response and reports omitted IDs', async () => {
  vi.mocked(aiRequest).mockImplementationOnce(async () => {
    bank.questions[0].stem = '人工修订'
    return { suggestions: { missing: { suggestedAnswer: 'B', answerRepairNote: '过时' } } }
  }).mockResolvedValueOnce({ explanations: {} })
  await run()
  expect(bank.questions[0].suggestedAnswer).toBeUndefined()
  expect(store.publicRepairNotes[bank.id]).toContain('1 题未返回有效结果')
})

it('does not enqueue paid work for guests, opted-out users, or disabled banks', async () => {
  vi.mocked(publicStudySignedIn).mockReturnValue(false)
  await run(true)
  vi.mocked(publicStudySignedIn).mockReturnValue(true)
  store.aiImportEnabled = false
  await run()
  store.aiImportEnabled = true
  bank.aiReviewDisabled = true
  await run()
  expect(aiRequest).not.toHaveBeenCalled()
  vi.mocked(aiRequest).mockResolvedValueOnce({ suggestions: {} }).mockResolvedValueOnce({ explanations: {} })
  await run(true)
  expect(aiRequest).toHaveBeenCalledTimes(2)
  expect(bank.aiReviewDisabled).toBe(true)
})

it.each(['pause', 'signout'])('discards in-flight results after %s', async reason => {
  vi.mocked(aiRequest).mockImplementationOnce(async () => {
    if (reason === 'pause') controller.abort()
    else vi.mocked(publicStudySignedIn).mockReturnValue(false)
    return { suggestions: { missing: { suggestedAnswer: 'A', answerRepairNote: '可整除' } } }
  })
  if (reason === 'pause') await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
  else await run()
  expect(updateBankSupplement).not.toHaveBeenCalled()
  expect(aiRequest).toHaveBeenCalledOnce()
})

it('skips unsaved edits and ignored questions before sending a batch', async () => {
  store.setQuestionIgnored('explain', true)
  store.updateQuestion('missing', { stem: '尚未保存' })
  await run()
  expect(aiRequest).not.toHaveBeenCalled()
})

it('never clears or guesses a conflicting printed choice key', async () => {
  const { validateIntakeQuestion } = await import('./intakeQuestion')
  const q = row('conflict', { answer: 'C' })
  validateIntakeQuestion(q)
  expect(q).toMatchObject({ answer: 'C', answerSource: 'source', answerNeedsReview: true })
  expect(repairPlan({ ...bank, questions: [q] })).toHaveLength(0)
})

it.each(['stem', 'option', 'add', 'remove'])('withdraws a stale answer suggestion after a %s edit', action => {
  const current = store.currentSet!.questions[0]
  current.suggestedAnswer = 'B'
  current.answerRepairNote = '旧解析'
  if (action === 'stem') store.updateQuestion(current.id, { stem: '改过的题干' })
  if (action === 'option') store.updateOption(current.id, 0, { text: '8' })
  if (action === 'add') store.addOption(current.id)
  if (action === 'remove') store.removeOption(current.id, 1)
  expect(current.suggestedAnswer).toBeUndefined()
  expect(current.answerRepairNote).toBeUndefined()
  store.confirmQuestionAnswer(current.id, true)
  expect(current.answer).toBe('')
})
