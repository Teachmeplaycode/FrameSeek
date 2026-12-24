import { createPinia, setActivePinia } from 'pinia'
import { watch } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QUESTION_TYPES, type Attempt, type GradedQuestion, type OcrPage, type StudySet } from '../types'
import { getStoredStudySet, listAttempts, listMistakes, listReviewStats, listStudyAssets, listStudySets, recordReviewStats, retryOrganizingStudySet, reviseAttemptLanguageReviews, saveAttempt, saveImportedStudySet, saveStudyAssets, saveStudySet } from '../services/db/indexedDb'
import * as drafts from '../services/quiz/draft'
import { questionsFromOcrPages } from '../services/importers/ocrVisuals'
import { setBrowserOcrAdapter } from '../services/importers/browserOcr'
import { useReviewStore } from './review'
import { serializeStudyBankArchive } from '../services/db/bankArchive'
import { judgeRequest, requestCodeReview } from '../services/judge/codeReview'
import { canRequestLanguageReview, needsLanguageReview, requestLanguageReview } from '../services/judge/languageReview'
import { clearLanguageReviewCache } from '../services/judge/languageReviewCache'
import { gradeQuestion } from '../services/grading/grader'

vi.mock('../services/judge/languageReview', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/judge/languageReview')>(),
  requestLanguageReview: vi.fn().mockRejectedValue(new Error('模型未配置')),
}))

vi.mock('../services/judge/codeReview', () => ({
  judgeRequest: vi.fn(),
  requestCodeReview: vi.fn((input: { source: string; language: string }) => Promise.resolve({
    verdict: 'partial', score: 60, summary: '缺少标准化', requirements: [], issues: [], suggestion: '', run: null, model: 'm', reviewedAt: 1, source: input.source, language: input.language,
  })),
}))

vi.mock('../services/db/indexedDb', () => ({
  clearStudySets: vi.fn(() => Promise.resolve()),
  applyManualAnswerCorrection: vi.fn(() => Promise.resolve({})),
  getStoredStudySet: vi.fn(() => Promise.resolve(undefined)),
  deleteStudyAssets: vi.fn(() => Promise.resolve()),
  listStudyAssets: vi.fn(() => Promise.resolve([])),
  listReviewStats: vi.fn(() => Promise.resolve([])),
  listStudySets: vi.fn(() => Promise.resolve([])),
  listAttempts: vi.fn(() => Promise.resolve([])),
  recordReviewStats: vi.fn(() => Promise.resolve()),
  saveAttempt: vi.fn(() => Promise.resolve()),
  reviseAttemptLanguageReviews: vi.fn(() => Promise.resolve()),
  saveStudyAssets: vi.fn(() => Promise.resolve()),
  saveStudySet: vi.fn(() => Promise.resolve()),
  retryOrganizingStudySet: vi.fn(() => Promise.resolve(undefined)),
  saveImportedStudySet: vi.fn(() => Promise.resolve()),
  deleteStudySet: vi.fn(() => Promise.resolve()),
  listKnowledgeStats: vi.fn(() => Promise.resolve([])),
  saveKnowledgeStat: vi.fn(() => Promise.resolve()),
  createKnowledgeStatId: (setId: string, knowledgeId: string) => `${setId}::${knowledgeId}`,
  listMistakes: vi.fn(() => Promise.resolve([])),
  saveMistakes: vi.fn(() => Promise.resolve()),
  deleteMistake: vi.fn(() => Promise.resolve()),
  listSnapshots: vi.fn(() => Promise.resolve([])),
  updateBankSupplement: vi.fn(() => Promise.resolve(undefined)),
  saveSnapshot: vi.fn(() => Promise.resolve()),
}))

describe('review store recent study sets', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    setBrowserOcrAdapter(null)
  })

  it.each([
    { type: 'choice', destination: 3 },
    { type: 'reading', destination: 1 }, // A reading question with no passage cannot be resumed.
  ] as const)('restores a $type draft without visiting intermediate pages', async ({ type, destination }) => {
    const store = useReviewStore()
    const set = makeStudySet()
    set.origin = 'material'
    set.knowledge = [{ id: 'k1', title: '点', chapter: '', summary: 's', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] }]
    vi.mocked(listStudySets).mockResolvedValueOnce([set])
    const read = vi.spyOn(drafts, 'readQuizDraft').mockResolvedValueOnce({
      studySetId: set.id, questions: [{ ...set.questions[0], type, sourceType: type }],
      answers: { q_1: 'A' }, hintUsage: { q_1: 1 }, activeQuestionIndex: 0, config: { ...store.quizConfig, count: 1 },
    })
    const clear = vi.spyOn(drafts, 'clearQuizDraft').mockResolvedValue(undefined)
    vi.spyOn(store, 'refreshAssistStatus').mockResolvedValue(undefined)
    vi.spyOn(store, 'loadAiSettings').mockResolvedValue(undefined)
    vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
    const views: Array<string | number> = []
    const stop = watch(() => store.station ?? store.slideIndex, view => views.push(view), { flush: 'sync' })
    try {
      await store.init()
      expect(views).toEqual([destination])
      expect(store.loadedStudySetId).toBe(set.id)
      expect(store.unlockedIndex).toBe(destination)
      expect(clear).not.toHaveBeenCalled()
      if (destination === 3) {
        expect(store.answers).toEqual({ q_1: 'A' })
        expect(store.hintUsage).toEqual({ q_1: 1 })
        expect(store.persistQuizDraft).toHaveBeenCalledOnce()
      } else {
        expect(store.quizQuestions).toEqual([])
        expect(store.persistQuizDraft).not.toHaveBeenCalled()
      }
    } finally {
      stop()
      read.mockRestore()
      clear.mockRestore()
    }
  })

  it('keeps scratch data and stdin in a draft but excludes them from attempts and reviews', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    await store.loadStudySet(set)
    const question = { ...set.questions[0], id: 'q_1', type: 'writing' as const, sourceType: 'writing' as const, options: [] }
    store.quizQuestions = [question]
    store.unlockTo(3)
    const write = vi.spyOn(drafts, 'writeQuizDraft').mockResolvedValue(true)
    const workspace = { notes: '私人草稿', code: { input: '42', tab: 'code', mode: 'custom' } } as const
    try {
      store.updateWorkspace('q_1', workspace)
      store.setAnswer('q_1', '长'.repeat(12001))
      await store.prefetchQuestionReview('q_1')
      await store.checkQuestionNow('q_1')
      await store.submitQuiz()
      expect(store.error).toContain('12000')
      expect(store.answers.q_1).toHaveLength(12001)
      expect(requestLanguageReview).not.toHaveBeenCalled()
      expect(saveAttempt).not.toHaveBeenCalled()
      expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ answerWorkspaces: { q_1: workspace } }))
      store.setAnswer('q_1', '𠮷'.repeat(12000))
      await store.submitQuiz()
      expect(saveAttempt).toHaveBeenCalledOnce()
      expect(vi.mocked(saveAttempt).mock.calls[0][0].answers).toEqual([{ questionId: 'q_1', value: '𠮷'.repeat(12000) }])
      expect(JSON.stringify(vi.mocked(saveAttempt).mock.calls[0])).not.toContain('私人草稿')
    } finally {
      write.mockRestore()
    }
  })

  it('opens a recent study set and navigates to preview', () => {
    const store = useReviewStore()
    const studySet = makeStudySet()

    store.recentSets = [studySet]
    store.loadStudySet(studySet)

    expect(store.currentSet?.id).toBe(studySet.id)
    expect(store.slideIndex).toBe(1)
    expect(store.unlockedIndex).toBe(1)
    expect(store.quizConfig.count).toBe(1)
  })

  it('opens the map of a bank with knowledge, unless the reader has gone on to another page meanwhile', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    set.knowledge = [{ id: 'k1', title: '点', chapter: '', summary: 's', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] }]
    await store.loadStudySet(set)
    expect(store.station).toBe('graph')
    const loading = store.loadStudySet({ ...set, id: 'set_2' })
    store.openStation('recite')
    await loading
    expect(store.loadedStudySetId).toBe('set_2')
    expect(store.station).toBe('recite')
  })

  it('requires confirmation after an ordered key is edited and never collapses its repeated letters', async () => {
    const store = useReviewStore()
    const bank = await store.persistImportedFile({ title: '测试', sourceFile: '练习.txt',
      text: '一、选择题\n1. 先取 ① ；再取 ② 。\nA. 红色   B. 绿色\n答，①B  ②A' }, undefined,
    { organize: false, aiReviewDisabled: true })
    await store.loadStudySet(bank)
    const row = store.currentSet!.questions[0]
    expect(store.enabledQuestions).toHaveLength(1)
    store.updateQuestion(row.id, { answer: 'BA' })
    store.confirmQuestionAnswer(row.id)
    expect(row.answerNeedsReview).toBe(true)
    expect(store.enabledQuestions).toHaveLength(0)
    store.updateQuestion(row.id, { answer: '①B  ②B' })
    store.confirmQuestionAnswer(row.id)
    expect(row.answer).toBe('①B  ②B')
    expect(row.warnings).toHaveLength(0)
    expect(store.enabledQuestions).toHaveLength(1)
  })

  it('preserves partial blank answers and requires alignment and confirmation before practice', async () => {
    const store = useReviewStore()
    const text = '一、填空题\n1. 甲____，乙____。\n答案：A\n2. 先____，后____。\n答案：读；写'
    const bank = await store.persistImportedFile({ title: '测试', sourceFile: '练习.txt', text },
      undefined, { organize: false, aiReviewDisabled: true })
    const [partial, valid] = bank.questions
    expect(partial).toMatchObject({ type: 'blank', answer: 'A', answerSource: 'source', answerNeedsReview: true })
    expect(partial.warnings).toHaveLength(1)
    expect(partial.warnings[0]).toContain('2 个空')
    partial.warnings.push('保留原提示')
    await store.loadStudySet(bank)
    const row = store.currentSet!.questions[0]
    expect(row.warnings).toHaveLength(2)
    store.confirmQuestionAnswer(row.id)
    expect(store.enabledQuestions.map((q) => q.id)).toEqual([valid.id])
    store.updateQuestion(row.id, { answer: 'A；B；C' })
    store.confirmQuestionAnswer(row.id)
    expect(row.answerNeedsReview).toBe(true)
    store.updateQuestion(row.id, { answer: 'A；B' })
    expect(store.enabledQuestions).toHaveLength(1)
    store.confirmQuestionAnswer(row.id)
    expect(row.warnings).toEqual(['保留原提示'])
    expect(store.enabledQuestions).toHaveLength(2)
    expect(gradeQuestion({ ...row, sourceType: 'blank' }, ['A', '错']).score).toBe(0.5)
    store.updateQuestion(row.id, { stem: '甲____，乙____，丙____。' })
    expect(row.answerNeedsReview).toBe(true)
    expect(store.enabledQuestions).toHaveLength(1)
  })

  it('revalidates a proposed blank key, replaces stale groups on acceptance, and respects manual edits', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const partial = { ...set.questions[0], type: 'blank' as const, options: [], stem: '先____再____。',
      answer: '读', blankAnswers: [['读']], suggestedAnswer: '读；写', answerSource: 'source' as const }
    set.questions = [partial, { ...partial, id: 'invalid', suggestedAnswer: 'user mode' }, { ...partial, id: 'manual' }]
    await store.loadStudySet(set)
    expect(store.enabledQuestions).toHaveLength(0)
    store.confirmQuestionAnswer('invalid', true)
    expect(store.currentSet!.questions[1]).toMatchObject({ answer: '读', answerNeedsReview: true })
    store.confirmQuestionAnswer(partial.id, true)
    expect(store.enabledQuestions).toHaveLength(1)
    expect(store.enabledQuestions[0]).toMatchObject({ answer: '读；写', blankAnswers: [['读'], ['写']], answerSource: 'ai', warnings: [] })
    store.updateQuestion('manual', { answer: '改' })
    store.confirmQuestionAnswer('manual', true)
    expect(store.currentSet!.questions[2]).toMatchObject({ answer: '改', answerNeedsReview: true })
    expect(store.currentSet!.questions[2].suggestedAnswer).toBeUndefined()
  })

  it('keeps conflicting import keys out of practice until explicitly confirmed', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    const questionable = {
      ...studySet.questions[0],
      id: 'q_2',
      options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }],
      answer: '',
      answerSource: 'missing' as const,
      answerNeedsReview: true,
      warnings: ['答案与选项不匹配：整理结果为「C」', '未确定标准答案，提交后需自评', '保留其他导入提示'],
    }
    studySet.questions.push(questionable)
    await store.loadStudySet(studySet)

    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1'])
    store.updateQuestion(questionable.id, { answer: 'C' })
    store.confirmQuestionAnswer(questionable.id)
    expect(store.currentSet?.questions[1].answerNeedsReview).toBe(true)
    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1'])

    store.updateOption(questionable.id, 1, { label: 'C' })
    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1'])
    store.confirmQuestionAnswer(questionable.id)
    expect(store.currentSet?.questions[1]).toMatchObject({ answer: 'C', warnings: ['保留其他导入提示'] })
    expect(store.currentSet?.questions[1].answerNeedsReview).toBeUndefined()
    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1', 'q_2'])
  })

  it('waits for manual confirmation of an AI suggestion and preserves a typed override', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    const questionable = {
      ...studySet.questions[0],
      id: 'q_2',
      options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }],
      answer: '',
      answerSource: 'missing' as const,
      answerNeedsReview: true,
      suggestedAnswer: 'B',
      answerRepairNote: '原文与选项乙一致。',
    }
    studySet.questions.push(questionable, { ...questionable, id: 'q_3' })
    await store.loadStudySet(studySet)

    store.startQuiz()
    expect(store.quizQuestions.map(({ id }) => id)).toEqual(['q_1'])
    expect(store.currentSet?.questions[1].answer).toBe('')

    store.confirmQuestionAnswer('q_2', true)
    expect(store.currentSet?.questions[1]).toMatchObject({
      answer: 'B', answerSource: 'ai', explanation: '原文与选项乙一致。', explanationSource: 'ai',
    })
    expect(store.currentSet?.questions[1]).not.toHaveProperty('suggestedAnswer')
    expect(store.currentSet?.questions[1]).not.toHaveProperty('answerRepairNote')

    store.updateQuestion('q_3', { answer: 'A' })
    store.confirmQuestionAnswer('q_3', true)
    expect(store.currentSet?.questions[2]).toMatchObject({ answer: 'A', answerNeedsReview: true })
    expect(store.currentSet?.questions[2].explanation).toBeFalsy()
    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1', 'q_2'])

    store.confirmQuestionAnswer('q_3')
    expect(store.currentSet?.questions[2]).toMatchObject({ answer: 'A' })
    expect(store.currentSet?.questions[2]).not.toHaveProperty('answerSource')
    expect(store.currentSet?.questions[2]).not.toHaveProperty('suggestedAnswer')
    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1', 'q_2', 'q_3'])
  })

  it('releases option conflicts only after confirming complete options and a matching key', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    const brokenOptions = [{ label: 'A', text: '甲' }, { label: 'A', text: '乙' }]
    const repairedOptions = [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }]
    const questionable = {
      ...studySet.questions[0],
      id: 'q_2',
      options: brokenOptions,
      answer: '',
      answerSource: 'missing' as const,
      answerNeedsReview: true,
      optionNeedsReview: true,
      suggestedOptions: repairedOptions,
      suggestedAnswer: 'B',
      warnings: ['选择项不完整或重复：标号重复', '未确定标准答案，提交后需自评'],
    }
    studySet.questions.push(questionable, { ...questionable, id: 'q_3', suggestedOptions: brokenOptions, enabled: false })
    await store.loadStudySet(studySet)

    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1'])
    expect(store.currentSet?.questions[1]).toMatchObject({ options: brokenOptions, answer: '' })
    store.confirmQuestionAnswer('q_2', true)
    expect(store.currentSet?.questions[1]).toMatchObject({ options: repairedOptions, answer: 'B', answerSource: 'ai', warnings: [] })
    expect(store.currentSet?.questions[1]).not.toHaveProperty('optionNeedsReview')
    expect(store.currentSet?.questions[1]).not.toHaveProperty('suggestedOptions')

    store.confirmQuestionAnswer('q_3', true)
    store.updateQuestion('q_3', { answer: 'A' })
    store.confirmQuestionAnswer('q_3')
    expect(store.currentSet?.questions[2]).toMatchObject({ options: brokenOptions, answer: 'A', optionNeedsReview: true })

    store.updateOption('q_3', 1, { label: 'B' })
    store.confirmQuestionAnswer('q_3')
    expect(store.currentSet?.questions[2]).toMatchObject({ options: repairedOptions, answer: 'A', enabled: false, warnings: [] })
    expect(store.currentSet?.questions[2]).not.toHaveProperty('optionNeedsReview')
    expect(store.currentSet?.questions[2]).not.toHaveProperty('answerNeedsReview')
    expect(store.enabledQuestions.map(({ id }) => id)).toEqual(['q_1', 'q_2'])
  })

  it('does not turn a manually disabled question on when confirming its answer', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.questions[0] = { ...studySet.questions[0], answer: '', answerNeedsReview: true, enabled: false }
    await store.loadStudySet(studySet)

    store.updateQuestion('q_1', { type: 'short', answer: '手动核对的答案' })
    store.confirmQuestionAnswer('q_1')

    expect(store.currentSet?.questions[0].answerNeedsReview).toBeUndefined()
    expect(store.enabledQuestions).toHaveLength(0)
  })

  it('clears recent study sets and resets import state', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()

    store.recentSets = [studySet]
    store.currentSet = studySet
    store.unlockTo(2)
    await store.clearRecentSets()

    expect(store.recentSets).toEqual([])
    expect(store.currentSet).toBeNull()
    expect(store.slideIndex).toBe(0)
    expect(store.unlockedIndex).toBe(0)
  })

  it.each([
    { entry: 'library', useAi: true, archivedOff: true, expectedOff: true },
    { entry: 'library', useAi: false, archivedOff: false, expectedOff: true },
    { entry: 'batch', useAi: false, archivedOff: false, expectedOff: true },
    { entry: 'batch', useAi: true, archivedOff: true, expectedOff: true },
    { entry: 'batch', useAi: true, archivedOff: false, expectedOff: false },
  ])('respects automatic AI opt-outs at $entry import (useAi=$useAi, archivedOff=$archivedOff)',
    async ({ entry, useAi, archivedOff, expectedOff }) => {
      const store = useReviewStore()
      store.aiImportEnabled = useAi
      const bank = makeStudySet()
      bank.origin = 'questions'
      bank.aiReviewDisabled = archivedOff
      const file = new File([await serializeStudyBankArchive(bank)], 'local.frameseek.json')
      if (entry === 'library') await store.importBankArchiveFile(file)
      else await store.importFiles([file])
      const saved = vi.mocked(saveImportedStudySet).mock.calls[0][0]
      expect(saved.aiReviewDisabled === true).toBe(expectedOff)
      expect(store.currentSet?.id).toEqual(saved.id)
    })

  it('keeps successful files as separate saved banks when another file fails', async () => {
    const store = useReviewStore()
    const current = makeStudySet()
    store.currentSet = current
    store.aiImportEnabled = false
    const source = '一、判断题\n1. 进程拥有独立的地址空间。\n参考答案：√'

    await store.importFiles([
      new File([source], '操作系统.txt'),
      new File(['unsupported'], '其他.zip'),
      new File([source], '补充练习.md'),
    ])

    expect(store.importBatch.map((item) => item.status)).toEqual(['complete', 'failed', 'complete'])
    expect(store.recentSets.map((set) => set.sourceFile)).toEqual(['补充练习.md', '操作系统.txt'])
    expect(store.currentSet?.id).toBe(current.id)
    expect(saveImportedStudySet).toHaveBeenCalledTimes(2)
  })

  it('commits an empty PDF bank and its original bytes without waiting for the model', async () => {
    const store = useReviewStore()
    store.importMode = 'questions'
    store.aiImportEnabled = true
    const file = new File(['%PDF-1.7 scanned source'], '扫描题库.pdf', { type: 'application/pdf' })
    const network = vi.spyOn(globalThis, 'fetch')
    try {
      await store.importFiles([file])

      const set = store.recentSets[0]
      expect(network).not.toHaveBeenCalled()
      expect(set).toMatchObject({ sourceFile: file.name, questions: [], aiOrganization: { status: 'queued', requestId: expect.any(String) } })
      expect(store.importBatch[0]).toMatchObject({ status: 'complete', studySetId: set.id })
      expect(store.currentSet?.id).toBe(set.id)
      expect(saveImportedStudySet).toHaveBeenCalledWith(set, [
        expect.objectContaining({ id: set.sourceAssetId, mimeType: file.type, blob: file }),
      ], expect.any(AbortSignal))
    } finally {
      network.mockRestore()
    }
  })

  it('keeps the source out of practice until inspected and retries the same saved document', async () => {
    const store = useReviewStore()
    store.importMode = 'questions'
    store.aiImportEnabled = true
    const text = '一、选择题\n1. 已有正确答案？\nA. 甲\nB. 乙\n答案：B\n2. 不匹配的答案？\nA. 甲\nB. 乙\n答案：D'
    await store.importFiles([new File([text], '题库.txt')])

    const set = store.recentSets[0]
    expect(set.inspectedDocument).toBe(true)
    expect(set.questions).toEqual([])
    expect(store.enabledQuestions).toHaveLength(0)
    store.openPractice()
    expect(store.slideIndex).toBe(1)
    const requestId = set.aiOrganization!.requestId
    set.aiOrganization = { status: 'failed', requestId, jobId: 'failed-job', error: '模拟上游失败' }
    vi.mocked(retryOrganizingStudySet).mockImplementationOnce(async (_setId, _failedRequestId, newRequestId) => ({
      ...set,
      aiOrganization: { status: 'queued', requestId: newRequestId },
    }))
    await store.retryAiOrganization(set.id)

    const retried = store.recentSets[0]
    expect(retried.sourceAssetId).toBe(set.sourceAssetId)
    expect(retried.questions).toEqual(set.questions)
    expect(retried.aiOrganization).toEqual({ status: 'queued', requestId: expect.any(String) })
    expect(retried.aiOrganization?.requestId).not.toBe(requestId)
    expect(retryOrganizingStudySet).toHaveBeenCalledWith(set.id, requestId, retried.aiOrganization?.requestId)
  })

  it('leaves a stale bank unchanged when the database rejects its retry', async () => {
    const store = useReviewStore()
    const set: StudySet = {
      ...makeStudySet(),
      sourceAssetId: 'test-source',
      aiOrganization: { status: 'failed', requestId: 'old-request', retrySameRequest: true },
    }
    store.recentSets = [set]
    await store.loadStudySet(set)

    await store.retryAiOrganization(set.id)

    expect(retryOrganizingStudySet).toHaveBeenCalledWith(set.id, 'old-request', expect.any(String))
    expect(store.currentSet?.aiOrganization).toEqual(set.aiOrganization)
    expect(store.recentSets[0].aiOrganization).toEqual(set.aiOrganization)
    expect(saveStudySet).not.toHaveBeenCalled()
  })

  it('checks diagram evidence after removing unassigned images on offline intake', async () => {
    const store = useReviewStore()
    const [question] = makeStudySet().questions
    const figureAssets = ['prompt', 'pending'].map(id => ({
      id, mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', width: 1, height: 1,
    }))
    const bank = await store.persistImportedFile({
      title: '图题', sourceFile: '图题.docx', text: '', figureAssets, unassignedFigureAssetIds: ['pending'],
      questions: figureAssets.map(({ id }) => ({ ...question, id, type: 'short', options: [], stem: '如图所示，求合力。', answer: '10 N', figureAssetIds: [id] })),
    }, undefined, { organize: false, aiReviewDisabled: true })
    expect(bank.questions[1]).toMatchObject({ figureAssetIds: [], answerNeedsReview: true, verification: { status: 'needs_review' } })
    expect(bank.unassignedFigureAssetIds).toEqual(['pending'])
    await store.loadStudySet(bank)
    expect(store.enabledQuestions.map(q => q.id)).toEqual(['prompt'])
  })

  it('resolves copied images before checking a new revision without rewriting the previous references', async () => {
    const store = useReviewStore()
    const assets = ['prompt', 'solution'].map(id => ({ id, studySetId: 'old', mimeType: 'image/png',
      width: 1, height: 1, blob: new Blob([id]), createdAt: 1 }))
    vi.mocked(listStudyAssets).mockResolvedValueOnce(assets)
    const question = { ...makeStudySet().questions[0], type: 'short' as const, options: [], stem: '如图所示，求合力。',
      answer: '10 N', figureAssetIds: ['prompt'], explanationFigureAssetIds: ['solution'] }
    const bank = await store.persistImportedFile({
      title: '修订', sourceFile: '图题.docx', text: '', questions: [question],
    }, undefined, undefined, 'old')
    const [, copies] = vi.mocked(saveImportedStudySet).mock.calls[0]
    expect(copies).toHaveLength(2)
    expect(bank.questions[0]).toMatchObject({ figureAssetIds: [copies[0].id], explanationFigureAssetIds: [copies[1].id] })
    expect(bank.questions[0].answerNeedsReview).toBeUndefined()
    expect(question.figureAssetIds).toEqual(['prompt'])
    expect(question.explanationFigureAssetIds).toEqual(['solution'])
    expect(copies.every(copy => copy.studySetId === bank.id && copy.id.startsWith('figure_'))).toBe(true)
  })

  it('saves original figures on the correct question and explanation', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    const [question] = studySet.questions
    const figureAssets = ['fig-linked', 'fig-explanation', 'fig-pending'].map((id) => ({
      id, mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', width: 1, height: 1,
    }))
    const imported = await store.persistImportedFile({
      title: studySet.title,
      sourceFile: studySet.sourceFile,
      text: '',
      questions: [
        { ...question, figureAssetIds: ['fig-linked', 'fig-pending', 'fig-unknown'] },
        { ...question, id: 'q_2', stem: '第二题', explanationFigureAssetIds: ['fig-explanation'] },
      ],
      figureAssets,
      unassignedFigureAssetIds: ['fig-pending'],
    })

    expect(imported.questions[0].figureAssetIds).toEqual(['fig-linked'])
    expect(imported.unassignedFigureAssetIds).toEqual(['fig-pending'])
    expect(saveImportedStudySet).toHaveBeenCalledWith(imported, figureAssets.map(({ id }) =>
      expect.objectContaining({ id, studySetId: imported.id, mimeType: 'image/png', blob: expect.any(Blob) }),
    ), undefined)
    await store.loadStudySet(imported)

    expect(store.currentSet?.questions[1].explanationFigureAssetIds).toEqual(['fig-explanation'])
    expect(store.currentSet?.questions[1].figureAssetIds).toBeUndefined()
    expect(store.currentSet?.unassignedFigureAssetIds).toEqual(['fig-pending'])
  })

  it('cancels the active and remaining files without saving incomplete banks', async () => {
    const store = useReviewStore()
    store.aiImportEnabled = false
    const running = store.importFiles([new File(['First prompt'], 'first.txt'), new File(['Second prompt'], 'second.txt')])
    store.cancelFileImports()
    await running

    expect(store.importBatch.map((item) => item.status)).toEqual(['cancelled', 'cancelled'])
    expect(saveImportedStudySet).not.toHaveBeenCalled()
  })

  it('records question review stats after submit', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()

    store.currentSet = studySet
    store.quizConfig.count = 1
    store.startQuiz()
    store.setAnswer('q_1', 'B')
    await store.submitQuiz()

    expect(recordReviewStats).toHaveBeenCalledWith(
      studySet.id,
      [expect.objectContaining({ status: 'wrong', score: 0 })],
      expect.any(Number),
    )
  })

  it('reorders questions for preview drag and later quiz order', () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.questions.push({
      ...studySet.questions[0],
      id: 'q_2',
      stem: '第二题',
    })

    store.currentSet = studySet
    store.moveQuestion('q_2', 0)

    expect(store.currentSet.questions.map((question) => question.id)).toEqual(['q_2', 'q_1'])
  })

  it('clamps the question count only after applying the complete type selection', () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    const choice = studySet.questions[0]
    studySet.questions = [
      choice,
      { ...choice, id: 'q_2' },
      { ...choice, id: 'q_3', type: 'reading' },
      { ...choice, id: 'q_4', type: 'reading' },
    ]
    store.currentSet = studySet
    store.quizConfig = { ...store.quizConfig, types: ['choice'], count: 2 }

    store.setQuizTypes(['reading'])

    expect(store.quizConfig.count).toBe(2)
    expect(store.availableQuizQuestions.map((question) => question.id)).toEqual(['q_3', 'q_4'])
  })

  it('keeps old material questions editable while excluding reading prompts without a passage', () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const invalid = { ...set.questions[0], id: 'invalid', type: 'reading' as const, stem: '下列哪项是机器学习的应用？', knowledgeIds: ['k1'] }
    const passage = 'The research team shared its findings with the local council after an extensive survey of neighborhood parks. The council used the findings to plan new walking paths and improve access for people with limited mobility. Residents later reviewed the proposals and suggested changes near schools, bus stops, and several busy intersections.'
    set.origin = 'material'
    set.questions = [
      invalid,
      { ...invalid, id: 'single-prompt', stem: 'What is the meaning of machine learning?' },
      { ...invalid, id: 'tiny-passage', stem: 'Who received the findings?', passage: 'The research team shared its findings with the local council.' },
      { ...invalid, id: 'legacy', stem: `${passage}\n\n谁收到了研究结果？` },
      { ...invalid, id: 'structured', stem: 'Who received the findings?', passage },
    ]
    store.currentSet = set
    const validIds = ['legacy', 'structured']
    expect(store.availableQuizQuestions.map(({ id }) => id)).toEqual(validIds)
    expect(store.questionsForKnowledge(['k1']).map(({ id }) => id)).toEqual(validIds)

    store.startQuiz(set.questions)
    expect(store.quizQuestions.map(({ id }) => id).sort()).toEqual(validIds)
    expect(store.currentSet.questions[0]).toMatchObject({ id: 'invalid', type: 'reading', answer: 'A', enabled: true })

    store.updateQuestion('invalid', { passage })
    store.updateQuestion('single-prompt', { type: 'choice' })
    expect(store.enabledQuestions).toHaveLength(4)
  })

  it('keeps existing question-bank reading prompts available for practice', () => {
    const store = useReviewStore()
    const set = makeStudySet()
    set.origin = 'questions'
    set.questions = [{ ...set.questions[0], type: 'reading', stem: 'Which option best describes the passage?' }]
    store.currentSet = set

    expect(store.availableQuizQuestions).toHaveLength(1)
  })

  it('updates visual crop boxes on a question', () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.questions[0].visual = {
      source: 'ocr',
      assetId: 'asset_1',
      pageNumber: 1,
      pageWidth: 100,
      pageHeight: 100,
      lineIds: ['l1'],
      confidence: 0.8,
      box: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
    }

    store.currentSet = studySet
    store.updateQuestionVisual('q_1', { x: 0.8, y: 0.8, width: 0.5, height: 0.5 })

    expect(store.currentSet.questions[0].visual?.source).toBe('manual')
    expect(store.currentSet.questions[0].visual?.box).toEqual({ x: 0.8, y: 0.8, width: 0.2, height: 0.2 })
  })

  it('adds a manual OCR box as a visual-only question on the selected page', () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    const page = makeOcrPage(2, '原题', 'p2_q1')
    studySet.ocr = {
      enabled: true,
      mode: 'auto',
      sourceKind: 'pdf',
      pages: [page],
    }
    studySet.questions[0].visual = page.candidates?.[0].visual

    store.currentSet = studySet
    const id = store.addManualQuestionBox(2, { x: 0.2, y: 0.3, width: 0.35, height: 0.12 })
    const question = store.currentSet.questions.find((item) => item.id === id)

    expect(question?.stem).toBe('第 2 页框选题 2')
    expect(question?.visual?.source).toBe('manual')
    expect(question?.visual?.engine).toBe('manual')
    expect(question?.answer).toBe('')
    expect(question?.options).toEqual([])
    expect(store.currentSet.ocr?.pages[0].candidateCount).toBe(2)
  })

  it('keeps ignored questions but removes them from the enabled pool', () => {
    const store = useReviewStore()
    const studySet = makeStudySet()

    store.currentSet = studySet
    store.setQuestionIgnored('q_1', true)

    expect(store.currentSet.questions[0].ignored).toBe(true)
    expect(store.currentSet.questions[0].enabled).toBe(false)
    expect(store.enabledQuestions).toHaveLength(0)

    store.setQuestionIgnored('q_1', false)

    expect(store.currentSet.questions[0].ignored).toBe(false)
    expect(store.currentSet.questions[0].enabled).toBe(true)
    expect(store.enabledQuestions).toHaveLength(1)
  })

  it('confirms a crop containing literal program output and blocks expansion across the actual key', () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const page = makeOcrPage(1, 'print("Answer: A")', 'p1_q1')
    page.lines.push({ id: 'key', text: '答案：A', confidence: 1, box: { x: 0.1, y: 0.5, width: 0.5, height: 0.1 } })
    set.ocr = { enabled: true, mode: 'auto', sourceKind: 'pdf', pages: [page] }
    set.questions = questionsFromOcrPages([page])
    store.currentSet = set
    store.assetUrls = { asset_1: 'blob:original' }
    const row = store.currentSet.questions[0]
    expect(store.ocrConfirmationBlock(row)).toBe('')
    store.confirmOcrQuestion(row.id)
    expect(store.enabledQuestions[0]?.stem).toBe('print("Answer: A")')
    store.updateQuestionVisual(row.id, { ...row.visual!.box, height: 0.6 })
    expect(store.ocrConfirmationBlock(row)).toContain('答案')
    store.confirmOcrQuestion(row.id)
    expect(store.enabledQuestions).toHaveLength(0)
  })

  it('requires a new crop when a native text box explicitly omits a referenced figure', () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const page = makeOcrPage(1, '如图所示，求宽度。', 'p1_q1')
    page.engine = 'pdf_text'
    Object.assign(page.candidates![0], { engine: 'pdf_text', hasPromptFigure: false, answer: '10', warnings: [] })
    set.ocr = { enabled: true, mode: 'auto', sourceKind: 'pdf', pages: [page] }
    set.questions = questionsFromOcrPages([page])
    store.currentSet = set
    store.assetUrls = { asset_1: 'blob:original' }
    const row = store.currentSet.questions[0]
    store.confirmOcrQuestion(row.id)
    expect(store.enabledQuestions).toHaveLength(0)
    expect(store.ocrConfirmationBlock(row)).toContain('图表')
    store.updateQuestionVisual(row.id, { ...row.visual!.box, height: 0.5 })
    store.confirmOcrQuestion(row.id)
    expect(store.enabledQuestions).toHaveLength(1)
  })

  it('retains newly scanned pages without OCR text and saves each explanation image once', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    set.questions = []
    set.ocr = { enabled: true, mode: 'auto', sourceKind: 'pdf', status: 'processing', jobId: 'job',
      pages: [{ ...makeOcrPage(1, '', ''), engine: 'pending', lines: [], candidates: [] }] }
    store.currentSet = set
    store.ocrPolling = true
    const page = makeOcrPage(1, '第一题', 'first')
    page.candidates![0].explanationFigureAssetIds = ['solution']
    const second = { ...page, assetId: 'scan', pageNumber: 2, engine: 'failed' as const, lines: [], candidates: [] }
    const asset = (id: string) => ({ id, mimeType: 'image/png', width: 100, height: 100, dataUrl: 'data:image/png;base64,AA==' })
    const reply = { title: '测试', text: '', sourceFile: 'test.pdf', figureAssets: [asset('solution')],
      ocr: { ...set.ocr, status: 'complete' as const, pages: [page, second], assets: [asset(page.assetId), asset(second.assetId)] } }
    await store.mergeOcrUpdate(reply)
    expect(vi.mocked(saveStudyAssets).mock.calls[0][0].map(a => a.id)).toContain('solution')
    expect(store.currentSet.questions[0].explanationFigureAssetIds).toEqual(['solution'])
    expect(store.currentSet.questions).toHaveLength(2)
    expect(store.enabledQuestions).toHaveLength(0)
    const scan = store.currentSet.questions[1]
    store.confirmOcrQuestion(scan.id)
    expect(store.enabledQuestions).toHaveLength(0)
    store.assetUrls = { scan: 'blob:page-2' }
    store.confirmOcrQuestion(scan.id)
    expect(store.enabledQuestions.map(q => q.id)).toEqual([scan.id])
    await store.mergeOcrUpdate(reply)
    expect(store.currentSet.questions).toHaveLength(2)
    expect(store.enabledQuestions.map(q => q.id)).toEqual([scan.id])
    store.updateQuestionVisual(scan.id, { x: 0, y: 0, width: 1, height: 0.4 })
    expect(store.enabledQuestions).toHaveLength(0)
  })

  it('adopts browser OCR draft by replacing questions from the same page', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    const page = makeOcrPage(1, '原题', 'p1_q1')
    studySet.ocr = {
      enabled: true,
      mode: 'auto',
      sourceKind: 'pdf',
      pages: [page],
    }
    studySet.questions[0].visual = page.candidates?.[0].visual
    store.currentSet = studySet
    store.assetUrls = { asset_1: 'blob:http://local/page-1' }

    setBrowserOcrAdapter(async () => makeOcrPage(1, '浏览器重扫题', 'p1_q2'))
    await store.requestBrowserRescan(1)
    await store.adoptBrowserOcrDraft()

    expect(store.currentSet.questions).toHaveLength(1)
    expect(store.currentSet.questions[0].stem).toBe('浏览器重扫题')
    expect(store.currentSet.questions[0].ocrReviewState).toBe('needs_review')
    expect(store.currentSet.questions[0].raw).toBe('浏览器重扫题')
    expect(store.currentSet.ocr?.pages[0].engine).toBe('browser_onnx')
  })
})

describe('review store knowledge workflow', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('discounts the score of answers that needed hints', async () => {
    const store = useReviewStore()
    store.currentSet = makeStudySet()
    store.quizConfig.count = 1
    store.startQuiz()
    store.setAnswer('q_1', 'A')
    store.recordHint('q_1')
    store.recordHint('q_1')
    await store.submitQuiz()
    expect(store.results[0].hintsUsed).toBe(2)
    expect(store.results[0].score).toBeCloseTo(0.7)
    expect(store.results[0].status).toBe('correct')
  })

  it('shows the hint discount on a question checked on its own, and applies it once at submit', async () => {
    const store = useReviewStore()
    store.currentSet = makeStudySet()
    store.quizConfig.count = 1
    store.setUiPrefs({ gradingMode: 'instant' })
    store.startQuiz()
    store.recordHint('q_1')
    store.setAnswer('q_1', 'A')
    await store.checkQuestionNow('q_1')
    expect(store.instantChecks.q_1?.status).toBe('correct')
    expect(store.instantChecks.q_1?.score).toBeCloseTo(0.85)
    expect(store.instantChecks.q_1?.hintsUsed).toBe(1)
    await store.submitQuiz()
    expect(store.results[0].score).toBeCloseTo(0.85)
  })

  it('practices only questions linked to the chosen knowledge point', () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.questions.push({ ...studySet.questions[0], id: 'q_2', knowledgeIds: ['k_target'] })
    studySet.knowledge = [{ id: 'k_target', title: '目标', chapter: '', summary: 's', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] }]
    store.currentSet = studySet
    store.practiceKnowledge(['k_target'])
    expect(store.quizQuestions.map((question) => question.id)).toEqual(['q_2'])
    expect(store.slideIndex).toBe(3)
    store.practiceKnowledge(['k_none'])
    expect(store.error).toContain('还没有关联题目')
  })

  it('stores recitation ratings and lights the knowledge point', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.knowledge = [{ id: 'k_1', title: '点', chapter: '', summary: 's', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] }]
    store.currentSet = studySet
    expect(store.knowledgeMastery.get('k_1')?.level).toBe('unseen')
    await store.rateRecall('k_1', 'good')
    expect(store.knowledgeStats).toHaveLength(1)
    expect(store.knowledgeMastery.get('k_1')?.level).toBe('learning')
    expect(store.graphMetrics.explored).toBe(1)
  })
})

describe('review store code review', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('reuses a review of unchanged code at submit and re-reviews changed code', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.questions = [{ ...studySet.questions[0], id: 'q_code', type: 'code', answer: '', options: [], programming: { language: 'python', tests: [] } }]
    store.currentSet = studySet
    store.quizConfig.types = ['code']
    store.startQuiz()
    store.setAnswer('q_code', 'print(1)')
    await store.reviewCode(store.quizQuestions[0])
    await store.submitQuiz()
    expect(requestCodeReview).toHaveBeenCalledTimes(1)
    expect(store.results[0].status).toBe('partial')
    expect(store.results[0].score).toBeCloseTo(0.6)

    store.startQuiz()
    store.setAnswer('q_code', 'print(2)')
    await store.submitQuiz()
    expect(requestCodeReview).toHaveBeenCalledTimes(2)
  })
})

describe('review store language grading', () => {
  const review = {
    score: 70, summary: '意思基本准确，但漏译一起。', referenceAnswer: 'They rebuilt the library together.',
    issues: [{ original: 'rebuilt the library', suggestion: 'rebuilt the library together', reason: '补全一起' }],
    model: 'qwen3.5:9b',
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    clearLanguageReviewCache()
    vi.mocked(requestLanguageReview).mockReset().mockResolvedValue(review)
    vi.mocked(listAttempts).mockReset().mockResolvedValue([])
  })

  it('grades a missing-key translation in the same submission and skips redundant AI calls for correct objective questions', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const translation = { ...set.questions[0], id: 'translation', type: 'translation' as const,
      stem: '他们一起重建了图书馆。', answer: '', options: [], answerSource: 'missing' as const }
    set.questions.push(translation)
    store.currentSet = set
    store.startQuiz()
    store.setAnswer('q_1', 'A')
    store.setAnswer('translation', 'They rebuilt the library.')
    store.recordHint('translation')
    await store.submitQuiz()

    expect(requestLanguageReview).toHaveBeenCalledTimes(1)
    expect(store.results.find((item) => item.question.id === 'translation')).toMatchObject({
      languageReview: review, expectedAnswer: review.referenceAnswer, status: 'partial', score: 0.595, hintsUsed: 1,
    })
    expect(store.results.find((item) => item.question.id === 'q_1')).toMatchObject({
      expectedAnswer: 'A', status: 'correct', score: 1,
    })
    expect(store.results.find((item) => item.question.id === 'q_1')?.languageReview).toBeUndefined()
    expect(store.score).toBe(80)
    expect(store.slideIndex).toBe(4)
    expect(saveAttempt).toHaveBeenCalledTimes(1)
    expect(recordReviewStats).toHaveBeenCalledTimes(1)
  })

  it('keeps a pending result for provider failure and skips unanswered questions', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const base = set.questions[0]
    set.questions.push(
      { ...base, id: 'translation', type: 'translation', stem: '译成英语：图书馆已经开放。', answer: '', options: [] },
      { ...base, id: 'writing', type: 'writing', stem: 'Describe a useful habit.', answer: '', options: [] },
    )
    vi.mocked(requestLanguageReview).mockImplementation(async (result) => {
      if (result.question.type === 'translation') throw new Error('模型未启动')
      return review
    })
    store.currentSet = set
    store.startQuiz()
    store.setAnswer('q_1', 'A')
    store.setAnswer('translation', 'The library is open.')
    await store.submitQuiz()

    expect(requestLanguageReview).toHaveBeenCalledTimes(1)
    expect(store.results.find((item) => item.question.id === 'translation')).toMatchObject({
      status: 'review', detail: 'AI 判题未完成：模型未启动',
    })
    expect(store.score).toBe(100)
    expect(saveAttempt).toHaveBeenCalledTimes(1)
  })

  it('supports on-demand review for every declared question type and auto-reviews non-objective or unexplained wrong answers', () => {
    const base = makeStudySet().questions[0]
    for (const type of QUESTION_TYPES) {
      const question = { ...base, type, sourceType: type }
      const answer = type === 'drawing' ? ['', '', 'data:image/png;base64,ZHJhdw=='] : 'submitted'
      expect(canRequestLanguageReview(gradeQuestion(question, answer)), type).toBe(true)
      expect(canRequestLanguageReview(gradeQuestion(question, ['', '', ''])), type).toBe(false)
    }
    const explainedChoice = { ...base, type: 'choice' as const, sourceType: 'choice' as const, answer: 'A', explanation: '选 A 的解析' }
    expect(needsLanguageReview(gradeQuestion(explainedChoice, 'A'))).toBe(false)
    expect(needsLanguageReview(gradeQuestion(explainedChoice, 'B'))).toBe(false)
    const unexplainedChoice = { ...base, type: 'choice' as const, sourceType: 'choice' as const, answer: 'A', explanation: '' }
    expect(needsLanguageReview(gradeQuestion(unexplainedChoice, 'A'))).toBe(false)
    expect(needsLanguageReview(gradeQuestion(unexplainedChoice, 'B'))).toBe(false)
    const missingKeyChoice = { ...base, type: 'choice' as const, sourceType: 'choice' as const, answer: '', explanation: '' }
    expect(needsLanguageReview(gradeQuestion(missingKeyChoice, 'B'))).toBe(true)
  })

  it('supports instant per-question grading, background pre-grading, and persistent AI review caching', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const shortQuestion = {
      ...set.questions[0],
      id: 'short_1',
      type: 'short' as const,
      sourceType: 'short' as const,
      stem: '简述进程与线程的区别。',
      answer: '进程是资源分配基本单位，线程是调度基本单位。',
      options: [],
      explanation: '',
    }
    set.questions.push(shortQuestion)
    store.currentSet = set

    // 1. Instant mode: objective question syncs live bank explanation & grades immediately with 0 AI calls
    store.setUiPrefs({ gradingMode: 'instant' })
    store.startQuiz()
    set.questions[0].explanation = '背景补全生成的题库解析'
    set.questions[0].explanationSource = 'ai'
    store.setAnswer('q_1', 'A')
    await store.checkQuestionNow('q_1')
    expect(store.instantChecks.q_1?.status).toBe('correct')
    expect(store.instantChecks.q_1?.question.explanation).toBe('背景补全生成的题库解析')
    expect(requestLanguageReview).toHaveBeenCalledTimes(0)

    store.setAnswer('short_1', '进程分配资源，线程负责调度执行。')
    await store.checkQuestionNow('short_1')
    expect(requestLanguageReview).toHaveBeenCalledTimes(1)
    expect(store.instantChecks.short_1?.languageReview).toEqual(review)

    await store.submitQuiz()
    // Reused instant review -> zero extra AI calls at submit
    expect(requestLanguageReview).toHaveBeenCalledTimes(1)

    // 2. Submit mode: moving to next question silently pre-grades in background and submit reuses it
    vi.mocked(requestLanguageReview).mockClear()
    store.setUiPrefs({ gradingMode: 'submit' })
    store.startQuiz()
    const shortIndex = store.quizQuestions.findIndex((q) => q.id === 'short_1')
    store.activeQuestionIndex = shortIndex
    store.setAnswer('short_1', '进程拥有独立地址空间，线程共享进程资源。')
    store.jumpToQuestion(shortIndex === 0 ? 1 : 0)
    await Promise.resolve()
    await Promise.resolve()
    expect(requestLanguageReview).toHaveBeenCalledTimes(1)
    expect(store.prefetchedReviews.short_1?.review).toEqual(review)

    await store.submitQuiz()
    expect(requestLanguageReview).toHaveBeenCalledTimes(1)
    expect(store.results.find((item) => item.question.id === 'short_1')?.languageReview).toEqual(review)

    // 3. Persistent cache: actual requestLanguageReview returns cached result without calling judgeRequest twice
    const actual = await vi.importActual<typeof import('../services/judge/languageReview')>('../services/judge/languageReview')
    vi.mocked(judgeRequest).mockReset().mockResolvedValue(review)
    const graded = gradeQuestion(shortQuestion, '进程拥有独立地址空间。')
    const first = await actual.requestLanguageReview(graded)
    const second = await actual.requestLanguageReview(graded)
    expect(first).toEqual(review)
    expect(second).toEqual(review)
    expect(judgeRequest).toHaveBeenCalledTimes(1)
  })

  it('keeps typed formulas editable in a saved attempt and sends their source for grading', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const result = String.raw`\frac{4\pi}{5}`
    const steps = String.raw`外半径为 1，内半径为 $x^2$。
由垫片法，$V=\pi\int_0^1(1-x^4)\,dx$。`
    set.questions = [{ ...set.questions[0], id: 'washer', type: 'calculation',
      stem: '求区域绕 x 轴旋转所得的体积。', answer: result, options: [] }]
    const actual = await vi.importActual<typeof import('../services/judge/languageReview')>('../services/judge/languageReview')
    vi.mocked(requestLanguageReview).mockImplementation(actual.requestLanguageReview)
    vi.mocked(judgeRequest).mockResolvedValue(review)
    store.currentSet = set
    store.startQuiz()
    const working = steps + '\n' + result
    store.setAnswer('washer', ['', working, ''])
    await store.submitQuiz()
    const payload = JSON.parse(String(vi.mocked(judgeRequest).mock.calls[0]?.[1]?.body))
    expect(payload).toMatchObject({ type: 'calculation', answer: working, reference: result })
    expect(payload.image).toBeUndefined()
    expect(saveAttempt).toHaveBeenCalledWith(expect.objectContaining({
      answers: [{ questionId: 'washer', value: ['', working, ''] }],
    }))
  })

  it('submits math photos, drawings and typed proofs through the grading route before saving', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const base = { ...set.questions[0], options: [], answer: '' }
    set.questions = [
      { ...base, id: 'calc', type: 'calculation', stem: '计算 6×7', answer: '42', explanation: '检查乘法步骤' },
      { ...base, id: 'draw', type: 'drawing', stem: '画出一个直角' },
      { ...base, id: 'proof', type: 'proof', stem: '证明奇数的平方为奇数' },
      { ...base, id: 'empty', type: 'drawing', stem: '画出直线' },
    ]
    const actual = await vi.importActual<typeof import('../services/judge/languageReview')>('../services/judge/languageReview')
    vi.mocked(requestLanguageReview).mockImplementation(actual.requestLanguageReview)
    const mathReview = { ...review, score: 65, summary: '关键步骤正确，标注需要补全。', model: 'vision' }
    vi.mocked(judgeRequest).mockResolvedValue(mathReview)
    const photo = 'data:image/jpeg;base64,Y2FsYw=='
    const drawing = 'data:image/png;base64,ZHJhdw=='
    const proof = '设 n=2k+1，n²=4k(k+1)+1，因此 n² 为奇数。'

    store.currentSet = set
    store.startQuiz()
    store.setAnswer('calc', ['42', '', photo])
    store.setAnswer('draw', ['', '', drawing])
    store.setAnswer('proof', ['', proof, ''])
    store.setAnswer('empty', ['', '过原点', ''])
    expect(store.answeredCount).toBe(3)
    await store.submitQuiz()

    expect(vi.mocked(judgeRequest).mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/language/review'))
    const requests = vi.mocked(judgeRequest).mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
    expect(requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'calculation', answer: '42', image: photo, reference: '42', rubric: '检查乘法步骤' }),
      expect.objectContaining({ type: 'drawing', answer: '', image: drawing }),
      { type: 'proof', stem: '证明奇数的平方为奇数', answer: proof, reference: '' },
    ]))
    expect(saveAttempt).toHaveBeenCalledWith(expect.objectContaining({
      answers: expect.arrayContaining([{ questionId: 'calc', value: ['42', '', photo] }]),
      results: expect.arrayContaining([
        expect.objectContaining({ question: expect.objectContaining({ id: 'draw' }), userAnswer: ['', '', drawing], languageReview: mathReview }),
        expect.objectContaining({ question: expect.objectContaining({ id: 'empty' }), detail: '未提交作答' }),
      ]),
      score: 65,
    }))
  })

  it('reopens and grades a previously submitted fill-in using the stored explanation and original attempt id', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const question = { ...set.questions[0], type: 'blank' as const, sourceType: 'blank' as const,
      stem: 'Fill in a phrase meaning “主要原因”: ____ is that people lack awareness.',
      explanation: 'The main reason 表示“主要原因”。', answer: '', options: [] }
    const existing = gradeQuestion(question, ['Important factors'])
    const attempt: Attempt = {
      id: 'old-attempt', studySetId: set.id, createdAt: 123, score: 0,
      answers: [{ questionId: question.id, value: ['Important factors'] }],
      results: [existing],
    }
    const actual = await vi.importActual<typeof import('../services/judge/languageReview')>('../services/judge/languageReview')
    vi.mocked(requestLanguageReview).mockImplementation(actual.requestLanguageReview)
    const blankReview = { ...review, score: 0, summary: '词义与单复数均不符。', referenceAnswer: 'The main reason', issues: [] }
    vi.mocked(judgeRequest).mockResolvedValue(blankReview)
    vi.mocked(listAttempts).mockResolvedValueOnce([attempt])
    vi.mocked(reviseAttemptLanguageReviews).mockImplementationOnce(async (updated) => {
      vi.mocked(listAttempts).mockResolvedValueOnce([updated])
    })
    await store.loadStudySet(set)
    await store.openReview()

    expect(store.attemptId).toBe(attempt.id)
    expect(store.slideIndex).toBe(4)
    const [, request] = vi.mocked(judgeRequest).mock.calls[0]
    expect(JSON.parse(String(request?.body))).toMatchObject({
      type: 'blank', submittedBlanks: ['Important factors'], answer: 'Important factors',
      rubric: 'The main reason 表示“主要原因”。', reference: '',
    })
    expect(store.results[0]).toMatchObject({ languageReview: blankReview, expectedAnswer: 'The main reason', status: 'wrong' })
    expect(reviseAttemptLanguageReviews).toHaveBeenCalledTimes(1)
    expect(saveAttempt).not.toHaveBeenCalled()
    expect(recordReviewStats).not.toHaveBeenCalled()
    await store.openReview()
    expect(judgeRequest).toHaveBeenCalledTimes(1)
  })

  it('retries a failed grade on the current submitted attempt without saving another round', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    set.questions = [{ ...set.questions[0], id: 'fill', type: 'blank', stem: 'Fill in ____ to mean “主要原因”.', options: [], answer: '' }]
    vi.mocked(requestLanguageReview).mockRejectedValueOnce(new Error('模型未启动'))
    store.currentSet = set
    store.startQuiz()
    store.setAnswer('fill', ['Important factors'])
    await store.submitQuiz()
    const attemptId = store.attemptId
    expect(store.results[0].detail).toContain('模型未启动')
    vi.mocked(reviseAttemptLanguageReviews).mockImplementationOnce(async (updated) => {
      vi.mocked(listAttempts).mockResolvedValueOnce([updated])
    })
    await store.openReview()
    expect(store.attemptId).toBe(attemptId)
    expect(store.results[0].languageReview).toEqual(review)
    expect(saveAttempt).toHaveBeenCalledTimes(1)
    expect(reviseAttemptLanguageReviews).toHaveBeenCalledTimes(1)
  })
})

describe('review store learning loop', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('updates memory, the mistake book, the trend and the round summary after a round', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.knowledge = [{ id: 'k1', title: '点', chapter: '', summary: 's', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] }]
    studySet.questions = [
      { ...studySet.questions[0], id: 'q_right', knowledgeIds: ['k1'] },
      { ...studySet.questions[0], id: 'q_wrong', knowledgeIds: ['k1'] },
    ]
    store.currentSet = studySet
    store.quizConfig.count = 2
    store.startQuiz()
    store.setAnswer('q_right', 'A')
    store.setAnswer('q_wrong', 'B')
    await store.submitQuiz()

    expect(store.knowledgeStats.map((stat) => stat.lastRating)).toEqual(['again'])
    expect(store.mistakes.map((entry) => entry.questionId)).toEqual(['q_wrong'])
    expect(store.snapshots).toHaveLength(1)
    expect(store.roundSummary).toMatchObject({ knowledgeIds: ['k1'], before: { k1: null }, ratings: { k1: 'again' }, mistakesAdded: 1 })
    expect(store.roundSummary?.after.k1).toBeGreaterThan(0)

    await store.updateMistake('q_wrong', { reason: 'concept', note: '概念混了' })
    expect(store.mistakes[0]).toMatchObject({ reason: 'concept', note: '概念混了' })
    store.practiceMistakes(['q_wrong'])
    expect(store.quizQuestions.map((question) => question.id)).toEqual(['q_wrong'])
  })

  it('skips code questions during background prefetch and preserves codeReview on submit', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.questions = [{
      ...studySet.questions[0],
      id: 'q_code',
      type: 'code',
      stem: '编写函数返回两数之和',
      options: [],
      answer: 'def add(a, b): return a + b',
    }]
    store.currentSet = studySet
    store.startQuiz()
    store.setAnswer('q_code', 'def add(a, b): return a + b')
    store.prefetchQuestionReview('q_code')
    await Promise.resolve()
    expect(requestLanguageReview).not.toHaveBeenCalled()

    await store.submitQuiz()
    expect(requestCodeReview).toHaveBeenCalledTimes(1)
    expect(store.results[0].codeReview).toBeTruthy()
    expect(store.results[0].languageReview).toBeUndefined()
  })

  it('never prefetches explanations for an offline import, a paused bank, or exhausted retries', async () => {
    const { pauseBank, explanationVersion } = await import('../services/importers/questionExplanation')
    const store = useReviewStore()
    const set = makeStudySet()
    set.questions[0].options.push({ label: 'B', text: '其他' })
    set.aiReviewDisabled = true
    store.currentSet = set
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
    try {
      await store.ensureQuestionExplanation('q_1', false)
      store.currentSet.aiReviewDisabled = false
      pauseBank(set.id, true)
      await store.ensureQuestionExplanation('q_1', false)
      pauseBank(set.id, false)
      const q = store.currentSet.questions[0]
      q.explanationTask = { status: 'retry', attempts: 3, version: explanationVersion(q) }
      await store.ensureQuestionExplanation('q_1', false)
      expect(fetch).not.toHaveBeenCalled()
      q.explanation = '旧版'
      q.explanationSource = 'ai'
      store.updateQuestion('q_1', { answer: 'B' })
      expect(q.explanation).toBeUndefined()
      store.updateQuestion('q_1', { explanation: '人工核对' })
      store.updateQuestion('q_1', { answer: 'A' })
      expect(q.explanation).toBe('人工核对')
    } finally {
      pauseBank(set.id, false)
      fetch.mockRestore()
    }
  })

  it('deduplicates concurrent explanation requests and syncs stats/mistakes after manual review', async () => {
    const store = useReviewStore()
    const studySet = makeStudySet()
    studySet.questions = [{
      ...studySet.questions[0],
      id: 'q_exp',
      type: 'choice',
      stem: '死锁的四个必要条件是什么？',
      options: [
        { label: 'A', text: '互斥、占有并等待、不可剥夺、循环等待' },
        { label: 'B', text: '仅需互斥与抢占' },
      ],
      answer: 'A',
      explanation: '',
    }]
    store.currentSet = studySet
    store.startQuiz()
    store.setAnswer('q_exp', 'A')

    let resolveBatch: ((v: Response) => void) | undefined
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>((resolve) => {
      resolveBatch = resolve
    }))
    try {
      const p1 = store.ensureQuestionExplanation('q_exp')
      const p2 = store.ensureQuestionExplanation('q_exp')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      resolveBatch!(new Response(JSON.stringify({
        explanations: { q_exp: '四个必要条件缺一不可。' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      const [e1, e2] = await Promise.all([p1, p2])
      expect(e1).toBe('四个必要条件缺一不可。')
      expect(e2).toBe('四个必要条件缺一不可。')
    } finally {
      fetchSpy.mockRestore()
    }

    // Requesting on-demand AI review refreshes reviewStats & mistakes alongside attempts
    await store.submitQuiz()
    vi.mocked(requestLanguageReview).mockResolvedValueOnce({
      score: 100, summary: '正确', referenceAnswer: 'A', issues: [], model: 'm',
    })
    const callsStatsBefore = vi.mocked(listReviewStats).mock.calls.length
    const callsMistakesBefore = vi.mocked(listMistakes).mock.calls.length
    await store.requestReviewForResult('q_exp')
    expect(reviseAttemptLanguageReviews).toHaveBeenCalled()
    expect(vi.mocked(listReviewStats).mock.calls.length).toBeGreaterThan(callsStatsBefore)
    expect(vi.mocked(listMistakes).mock.calls.length).toBeGreaterThan(callsMistakesBefore)
  })

  it('revises an existing bank in place across 5 turns without duplicating banks or figure assets, and supports rollback', async () => {
    const store = useReviewStore()
    const initialSet: StudySet = {
      ...makeStudySet(),
      id: 'set_video_base',
      bankVersion: 1,
      questions: [
        {
          id: 'q_keep',
          type: 'choice',
          stem: '含图原题',
          options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }],
          answer: 'A',
          figureAssetIds: ['fig_orig'],
          raw: '含图原题',
          confidence: 1,
          warnings: [],
          enabled: true,
        },
        {
          id: 'q_edit',
          type: 'short',
          stem: '简述二分查找前提',
          options: [],
          answer: '数组有序',
          raw: '简述二分查找前提',
          confidence: 1,
          warnings: [],
          enabled: true,
        },
      ],
    }
    let stored: StudySet = initialSet
    store.recentSets = [initialSet]
    vi.mocked(getStoredStudySet).mockImplementation(async (id) => (id === stored.id ? stored : undefined))
    vi.mocked(saveStudySet).mockImplementation(async (next) => { stored = next })
    vi.mocked(listStudyAssets).mockResolvedValue([
      { id: 'fig_orig', studySetId: 'set_video_base', mimeType: 'image/png', width: 100, height: 80, blob: new Blob(['img']), createdAt: 1 },
    ])
    vi.mocked(saveStudyAssets).mockClear()

    for (let i = 1; i <= 5; i += 1) {
      const updated = await store.persistImportedFile(
        {
          title: `算法题库 v${i + 1}`,
          sourceFile: 'algo.txt',
          text: '',
          revisionSummary: `第 ${i} 轮修订`,
          revisionOps: [
            { op: 'keep', sourceIndex: 1, sourceId: 'q_keep', targetIndex: 1 },
            { op: 'revise', sourceIndex: 2, sourceId: 'q_edit', targetIndex: 2 },
          ],
          questions: [
            { ...stored.questions[0] },
            { ...stored.questions[1], answer: `有序数组（第 ${i} 版）`, explanation: `补充说明 ${i}` },
          ],
        },
        `video_turn_${i}`,
        undefined,
        'set_video_base',
      )
      expect(updated.id).toBe('set_video_base')
      expect(updated.bankVersion).toBe(i + 1)
    }

    // Still exactly 1 bank in recentSets, and existing figure asset was never copied/duplicated
    expect(store.recentSets).toHaveLength(1)
    expect(store.recentSets[0].id).toBe('set_video_base')
    expect(store.recentSets[0].bankVersion).toBe(6)
    expect(store.recentSets[0].questions[0].id).toBe('q_keep')
    expect(store.recentSets[0].questions[0].figureAssetIds).toEqual(['fig_orig'])
    expect(store.recentSets[0].questions[1].id).toBe('q_edit')
    expect(store.recentSets[0].questions[1].contentVersion).toBe(6)
    expect(saveStudyAssets).not.toHaveBeenCalled()

    // Roll back to v1 generates v7 while preserving history
    store.currentSet = stored
    const restored = await store.rollbackStudySetVersion(1)
    expect(restored.id).toBe('set_video_base')
    expect(restored.bankVersion).toBe(7)
    expect(restored.questions[1].answer).toBe('数组有序')
    expect(restored.revisionHistory?.map((h) => h.version)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('attaches a mistake variant directly to the parent bank with derivedFrom and bumps bankVersion', async () => {
    const store = useReviewStore()
    const parentSet: StudySet = {
      ...makeStudySet(),
      id: 'set_parent',
      bankVersion: 1,
      questions: [
        {
          id: 'q_parent',
          type: 'short',
          stem: '原错题：简述死锁四个必要条件',
          options: [],
          answer: '互斥、占有且等待、不可剥夺、循环等待',
          knowledgeIds: ['kp_deadlock'],
          raw: '原错题',
          confidence: 1,
          warnings: [],
          enabled: true,
        },
      ],
    }
    let saved: StudySet = parentSet
    store.recentSets = [parentSet]
    store.currentSet = parentSet
    vi.mocked(getStoredStudySet).mockImplementation(async (id) => (id === saved.id ? saved : undefined))
    vi.mocked(saveStudySet).mockImplementation(async (next) => { saved = next })
    vi.mocked(listStudyAssets).mockResolvedValue([])

    const { studySet, variant } = await store.attachVariantQuestion('set_parent', 'q_parent', {
      id: 'q_var_raw',
      type: 'short',
      stem: '变式题：银行家算法破坏了哪个死锁条件？',
      options: [],
      answer: '避免进入不安全状态（破坏循环等待/资源分配风险）',
      knowledgeIds: ['fresh_unrelated_backend_kp'],
      raw: '变式题',
      confidence: 1,
      warnings: [],
      enabled: true,
    })

    expect(studySet.id).toBe('set_parent')
    expect(studySet.bankVersion).toBe(2)
    expect(studySet.questions).toHaveLength(2)
    expect(variant.derivedFrom).toBe('q_parent')
    expect(variant.originKind).toBe('source_variant')
    expect(variant.knowledgeIds).toEqual(['kp_deadlock'])
    expect(store.recentSets).toHaveLength(1)
  })

  it('persists unfinished quiz draft after in-place answer correction and preserves subjective score floor on AI regrade', async () => {
    const store = useReviewStore()
    const set = makeStudySet()
    const updatedSet: StudySet = {
      ...set,
      questions: [{ ...set.questions[0], answer: 'B', contentVersion: 2 }],
    }
    const { applyManualAnswerCorrection } = await import('../services/db/indexedDb')
    vi.mocked(applyManualAnswerCorrection).mockResolvedValueOnce({
      studySet: updatedSet,
      updatedQuestion: updatedSet.questions[0],
      regradedAttempts: [],
      answerCorrected: false,
    })
    const persistSpy = vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
    store.currentSet = set
    store.quizQuestions = [{ ...set.questions[0], sourceType: 'choice' }]
    store.prefetchedReviews = {
      q_1: {
        signature: 'old',
        review: { score: 20, summary: '旧答案评价', referenceAnswer: 'A', issues: [], model: 'm' },
      },
    }
    store.results = []

    await store.correctQuestionAnswer('q_1', 'B')
    expect(store.quizQuestions[0].answer).toBe('B')
    expect(store.prefetchedReviews.q_1).toBeUndefined()
    expect(persistSpy).toHaveBeenCalledTimes(1)

    // Subjective score floor protection during subsequent AI regrade
    const subjResult: GradedQuestion = {
      question: {
        id: 'q_subj',
        type: 'short',
        sourceType: 'short',
        stem: '简述原因',
        options: [],
        answer: '更正后答案',
        raw: '简述原因',
        confidence: 1,
        warnings: [],
        enabled: true,
      },
      userAnswer: '我的回答',
      expectedAnswer: '更正后答案',
      score: 0.7,
      status: 'review',
      detail: '参考答案已更正，待重新评分',
      correction: {
        previousAnswer: '旧答案',
        correctedAnswer: '更正后答案',
        previousStatus: 'partial',
        previousScore: 0.7,
        correctedAt: 1000,
      },
    }
    vi.mocked(requestLanguageReview).mockResolvedValueOnce({
      score: 30,
      summary: '偏离新答案',
      referenceAnswer: '更正后答案',
      issues: [],
      model: 'm',
    })
    await store.reviewLanguageAnswers([subjResult], () => true, true, true)
    expect(subjResult.score).toBe(0.7)
    expect(subjResult.status).toBe('partial')
    expect(subjResult.correction?.scoreProtected).toBe(true)
  })
})

function makeStudySet(): StudySet {
  return {
    id: 'set_1',
    title: '选择题题库',
    sourceFile: '选择题题库.docx',
    createdAt: 1,
    updatedAt: 2,
    questions: [
      {
        id: 'q_1',
        type: 'choice',
        stem: '题目',
        options: [{ label: 'A', text: '选项' }],
        answer: 'A',
        raw: 'raw',
        confidence: 0.9,
        warnings: [],
        enabled: true,
      },
    ],
  }
}

function makeOcrPage(pageNumber: number, stem: string, candidateId: string): OcrPage {
  return {
    pageNumber,
    assetId: 'asset_1',
    width: 100,
    height: 100,
    engine: 'rapidocr',
    pageReviewState: 'needs_review',
    candidateCount: 1,
    lines: [
      {
        id: `p${pageNumber}_l1`,
        text: stem,
        confidence: 0.9,
        box: { x: 0.1, y: 0.1, width: 0.6, height: 0.1 },
      },
    ],
    candidates: [
      {
        id: candidateId,
        pageNumber,
        type: 'short',
        stem,
        options: [],
        answer: '',
        raw: stem,
        confidence: 0.9,
        warnings: ['未识别到标准答案'],
        ignored: false,
        reviewState: 'needs_review',
        engine: 'rapidocr',
        visual: {
          source: 'ocr',
          assetId: 'asset_1',
          pageNumber,
          pageWidth: 100,
          pageHeight: 100,
          box: { x: 0.1, y: 0.1, width: 0.6, height: 0.1 },
          lineIds: [`p${pageNumber}_l1`],
          confidence: 0.9,
          engine: 'rapidocr',
        },
      },
    ],
  }
}
