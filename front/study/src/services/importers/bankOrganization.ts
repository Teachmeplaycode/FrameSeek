import { onUnmounted, watch } from 'vue'
import type { AiImportJob, ImportedText, ParsedQuestion, QuestionOption, StudySet, StudySetAiOrganization } from '../../types'
import type { useReviewStore } from '../../stores/review'
import { getStoredStudySet, listStudyAssets, updateOrganizingStudySet, updateCompletedOrganization, updateBankSupplement } from '../db/indexedDb'
import { applyOrganizationSnapshot } from '../db/organizationSnapshot'
import { normalizeAnswer } from '../grading/normalize'
import { canConfirmQuestionAnswer } from '../questions/questionTypes'
import { isChoiceQuestion } from '../questions/visualQuestion'
import { applyQuestionExplanation, explanationQuestionKey, normalizeQuestionText } from '../questions/questionExplanation'
import { questionFigureFields, questionFigureIds } from '../questions/questionFigureFields'
import { prepareQuestionFigureAssets } from './figureAssets'
import { buildQuestionsFromImport } from './importedQuestions'
import { finishDocumentInspection } from './inspectedQuestionBank'
import { aiRequest, isRetryableOrganizationTransport, startAiImport, waitForAiImport } from './aiImporter'
import { applyAnswerSuggestion, needsAnswerSuggestion, answerSuggestionInput, requestAnswerSuggestions } from './answerSuggestions'
import { canGenerateQuestionExplanation, questionExplanationInput, requestQuestionExplanations } from './questionExplanation'

type ReviewStore = ReturnType<typeof useReviewStore>

function indexQuestions(questions: ParsedQuestion[]) {
  const byStem = new Map<string, ParsedQuestion | null>()
  for (const question of questions) {
    const key = explanationQuestionKey(question)
    byStem.set(key, byStem.has(key) ? null : question)
  }
  return byStem
}

function matchingChoiceKey(answer: string, source: QuestionOption[], target: QuestionOption[]): string {
  if (source.length !== target.length) return ''
  const matchingLabels = new Map<string, string>()
  for (const option of source) {
    const text = normalizeQuestionText(option.text)
    const matches = target.filter((candidate) => normalizeQuestionText(candidate.text) === text)
    if (matches.length !== 1) return ''
    matchingLabels.set(option.label.trim().toUpperCase(), matches[0].label.trim().toUpperCase())
  }
  if (new Set(matchingLabels.values()).size !== target.length) return ''
  const labels = [...normalizeAnswer(answer).toUpperCase()].map((label) => matchingLabels.get(label))
  return labels.every(Boolean) ? labels.join('') : ''
}

function applySuggestion(question: ParsedQuestion, candidate: ParsedQuestion) {
  if (!(question.answerNeedsReview || question.optionNeedsReview) || question.answer.trim() || question.ignored
    || question.suggestedAnswer || normalizeQuestionText(question.passage ?? '') !== normalizeQuestionText(candidate.passage ?? '')) return false
  const answer = candidate.suggestedAnswer || candidate.answer
  const note = candidate.answerRepairNote || (!candidate.suggestedAnswer ? candidate.explanation : undefined)
  const options = candidate.suggestedOptions ?? candidate.options
  if (!note?.trim() || !canConfirmQuestionAnswer({ ...candidate, options, answer })) return false
  if (!isChoiceQuestion(question)) return applyAnswerSuggestion(question, { suggestedAnswer: answer, answerRepairNote: note })
  const suggestedAnswer = question.optionNeedsReview ? answer : matchingChoiceKey(answer, options, question.options)
  const suggestedOptions = question.optionNeedsReview ? options : undefined
  if (!canConfirmQuestionAnswer({ ...question, options: suggestedOptions ?? question.options, answer: suggestedAnswer })) return false
  // A rationale can name a letter, so ask on the original options if the model renumbered them.
  if (!suggestedOptions && suggestedAnswer !== normalizeAnswer(answer).toUpperCase()) return false
  question.suggestedAnswer = suggestedAnswer
  question.suggestedOptions = suggestedOptions
  question.answerRepairNote = note
  return true
}

function mergeResult(set: StudySet, result: ImportedText, figureIds: Map<string, string>) {
  const rows = buildQuestionsFromImport(result)
  const refs = (ids: string[] | undefined) => (ids ?? []).flatMap((id) => {
    const stored = figureIds.get(id)
    return stored ? [stored] : []
  })
  let suggestedCount = 0
  if (!set.questions.length) {
    set.questions = rows.map((question) => ({
      ...question,
      figureAssetIds: [...new Set(refs(question.figureAssetIds))],
      explanationFigureAssetIds: [...new Set(refs(question.explanationFigureAssetIds))],
    }))
    suggestedCount = set.questions.filter((question) => question.answerNeedsReview && question.suggestedAnswer).length
    if (result.typeReview) set.typeReview = result.typeReview
  } else {
    const candidates = indexQuestions(rows)
    const sources = indexQuestions(set.questions)
    const assigned = new Set(set.questions.flatMap(questionFigureIds))
    for (const question of set.questions) {
      const key = explanationQuestionKey(question)
      const candidate = sources.get(key) === question ? candidates.get(key) : null
      if (!candidate || question.ignored) continue
      applyQuestionExplanation(question, candidate)
      suggestedCount += Number(applySuggestion(question, candidate))
      for (const field of questionFigureFields) {
        for (const id of new Set(refs(candidate[field]))) {
          if (assigned.has(id)) continue
          question[field] = [...(question[field] ?? []), id]
          assigned.add(id)
        }
      }
    }
  }
  const assigned = new Set(set.questions.flatMap(questionFigureIds))
  const known = new Set([...(set.unassignedFigureAssetIds ?? []), ...figureIds.values()])
  set.unassignedFigureAssetIds = [...known].filter((id) => !assigned.has(id))
  return suggestedCount
}

export async function recoverBankExplanations(set: StudySet) {
  const organization = set.aiOrganization
  if (organization?.status !== 'complete' || !organization.jobId || organization.explanationsMerged) return
  const { requestId, jobId } = organization
  const latest = await getStoredStudySet(set.id)
  if (!latest || latest.aiOrganization?.requestId !== requestId || latest.aiOrganization.jobId !== jobId) return
  if (latest.aiOrganization.explanationsMerged) return latest

  let job: AiImportJob | undefined
  try {
    job = await aiRequest<AiImportJob>(`/imports/${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(8000) })
    if (job.status !== 'complete') return
  } catch (error) {
    if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 404) throw error
  }
  const candidates = indexQuestions(job?.result ? buildQuestionsFromImport(job.result) : [])
  return updateCompletedOrganization(set.id, requestId, jobId, (bank) => {
    const sources = indexQuestions(bank.questions)
    for (const question of bank.questions) {
      const key = explanationQuestionKey(question)
      const candidate = sources.get(key) === question ? candidates.get(key) : null
      if (candidate) applyQuestionExplanation(question, candidate)
    }
  })
}

const pending = (state?: StudySetAiOrganization) => state?.status === 'queued' || state?.status === 'processing'

async function retryTransport<T>(request: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    try {
      return await request()
    } catch (error) {
      if (attempt === 2 || signal.aborted || !isRetryableOrganizationTransport(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1000))
    }
  }
}

function supplementCandidates(set: StudySet) {
  return {
    answers: set.questions.filter((question) => needsAnswerSuggestion(question, set.origin)),
    explanations: set.questions.filter((question) => canGenerateQuestionExplanation(question, set.origin)),
  }
}

async function collectBatches<T>(
  questions: ParsedQuestion[], size: number, request: (rows: ParsedQuestion[]) => Promise<Record<string, T>>,
  signal: AbortSignal, onBatch?: (rows: ParsedQuestion[], result: Record<string, T>) => Promise<void>,
) {
  const results: Record<string, T> = Object.create(null)
  for (let index = 0; index < questions.length; index += size) {
    try {
      signal.throwIfAborted()
      const rows = questions.slice(index, index + size)
      const result = await request(rows)
      signal.throwIfAborted()
      await onBatch?.(rows, result)
      Object.assign(results, result)
    } catch {
      signal.throwIfAborted()
      return { results, interrupted: true }
    }
  }
  return { results, interrupted: false }
}

type Supplements = {
  candidates: ReturnType<typeof supplementCandidates>
  answers: Awaited<ReturnType<typeof requestAnswerSuggestions>>['suggestions']
  explanations: Awaited<ReturnType<typeof requestQuestionExplanations>>['explanations']
  interrupted: boolean
}

async function collectSupplements(
  candidates: Supplements['candidates'], signal: AbortSignal,
  onBatch?: (result: Supplements) => Promise<void>,
): Promise<Supplements> {
  const answers = await collectBatches(candidates.answers, 12,
    async (rows) => (await requestAnswerSuggestions(rows, signal)).suggestions, signal,
    onBatch && ((rows, results) => onBatch({
      candidates: { answers: rows, explanations: [] }, answers: results, explanations: {}, interrupted: true,
    })),
  )
  const explanations = await collectBatches(candidates.explanations, 20,
    async (rows) => (await requestQuestionExplanations(rows, signal)).explanations, signal,
    onBatch && ((rows, results) => onBatch({
      candidates: { answers: [], explanations: rows }, answers: {}, explanations: results, interrupted: true,
    })),
  )
  return { candidates, answers: answers.results, explanations: explanations.results, interrupted: answers.interrupted || explanations.interrupted }
}

function applySupplements(bank: StudySet, result: Supplements) {
  const answerFingerprints = new Map(result.candidates.answers.map((question) => [question.id, JSON.stringify(answerSuggestionInput(question))]))
  const explanationFingerprints = new Map(result.candidates.explanations.map((question) => [question.id, JSON.stringify(questionExplanationInput(question))]))
  let suggestions = 0
  for (const question of bank.questions) {
    if (needsAnswerSuggestion(question, bank.origin) &&
      answerFingerprints.get(question.id) === JSON.stringify(answerSuggestionInput(question))) {
      suggestions += Number(applyAnswerSuggestion(question, result.answers[question.id]))
    }
    if (canGenerateQuestionExplanation(question, bank.origin) &&
      explanationFingerprints.get(question.id) === JSON.stringify(questionExplanationInput(question))) {
      const explanation = result.explanations[question.id]
      if (typeof explanation === 'string' && explanation.trim()) {
        question.explanation = explanation.trim()
        question.explanationSource = 'ai'
      }
    }
  }
  bank.aiSupplemented = !result.interrupted
  return suggestions
}

export function useBankOrganization(store: ReviewStore) {
  const abort = new AbortController()
  let running = false
  const unavailable = new Set<string>()

  function publish(saved: StudySet, applySupplement = false) {
    store.recentSets = store.recentSets.map((set) => set.id === saved.id ? saved : set)
    const current = store.currentSet
    if (current?.id !== saved.id) return
    const imported = saved.aiOrganization?.status === 'complete' &&
      (current.aiOrganization?.requestId !== saved.aiOrganization.requestId || current.aiOrganization.status !== 'complete')
    if (imported || applySupplement || (saved.aiSupplemented && !current.aiSupplemented)) {
      const wasEmpty = current.questions.length === 0
      applyOrganizationSnapshot(current, saved)
      if (wasEmpty) store.quizConfig.count = Math.min(20, Math.max(1, store.enabledQuestions.length))
      store.clampQuizCount()
      if (imported) void store.loadAssetUrls(saved.id)
    }
    current.aiSupplemented = saved.aiSupplemented
    current.aiOrganization = saved.aiOrganization
  }

  async function organize(id: string, requestId: string) {
    const set = await getStoredStudySet(id)
    if (set?.aiOrganization?.requestId !== requestId || !pending(set.aiOrganization)) return
    const assets = await listStudyAssets(id)
    const original = assets.find((asset) => asset.id === set.sourceAssetId)
    let state = set.aiOrganization
    const update = async (next: StudySetAiOrganization) => {
      if (JSON.stringify(next) === JSON.stringify(state)) return
      const saved = await updateOrganizingStudySet(id, requestId, (bank) => { bank.aiOrganization = next })
      state = next
      if (saved) publish(saved)
    }
    try {
      if (!original) throw new Error('找不到已保存的源文件')
      const file = new File([original.blob], set.sourceFile, { type: original.mimeType })
      let jobId = state.jobId
      if (jobId && state.resumeFromFile) {
        const body = new FormData()
        body.append('file', file)
        await aiRequest<AiImportJob>(`/imports/${encodeURIComponent(jobId)}/resume`, {
          method: 'POST', body, signal: abort.signal,
        })
        await update({ ...state, resumeFromFile: false, stage: '正在恢复未完成的批次' })
      }
      if (!jobId) {
        await update({ ...state, status: 'processing', stage: '正在提交原文件' })
        const job = await retryTransport(
          () => startAiImport(file, 'questions', undefined, {
            requestId, signal: abort.signal, inspectWordLayout: set.inspectedDocument && /\.docx$/i.test(set.sourceFile),
          }),
          abort.signal,
        )
        jobId = job.id
        await update({ ...state, jobId })
      }
      const progress = (job: AiImportJob) => update({
        ...state, status: 'processing',
        stage: job.typeReview?.total ? `${job.stage} ${job.typeReview.reviewed}/${job.typeReview.total} 题` : job.stage,
        completedBatches: job.completedBatches, totalBatches: job.totalBatches,
      })
      const activeJobId = jobId
      const response = await retryTransport(() => waitForAiImport(activeJobId, progress, abort.signal), abort.signal)
      const result = set.inspectedDocument ? await finishDocumentInspection(response, file, abort.signal) : response
      if (!result.questions?.length) throw Object.assign(new Error('AI 未返回可核对的题目'), { terminal: true })
      const figures = await prepareQuestionFigureAssets(set, result, assets)
      const warnings = (result.importWarnings ?? []).filter((notice) => set.inspectedDocument || /批未完整整理|缺少可用题目字段/.test(notice))
      if (result.typeReview?.interrupted) warnings.push(`题型复核检查了 ${result.typeReview.reviewed}/${result.typeReview.total} 题后中断。`)
      if (set.inspectedDocument) {
        const saved = await updateOrganizingStudySet(id, requestId, (bank) => {
          const suggestedCount = mergeResult(bank, result, figures.byId)
          bank.importWarnings = result.importWarnings
          bank.aiOrganization = {
            requestId, jobId, status: 'complete', explanationsMerged: true, suggestedCount,
            warning: warnings.join(' ') || undefined,
          }
        }, figures.assets)
        if (saved) publish(saved)
        return
      }
      const preview = await getStoredStudySet(id)
      if (!preview || preview.aiOrganization?.requestId !== requestId) return
      mergeResult(preview, result, figures.byId)
      const candidates = supplementCandidates(preview)
      if (candidates.answers.length || candidates.explanations.length) {
        await update({ ...state, stage: 'AI 正在补全缺失答案与解析' })
      }
      const supplemental = await collectSupplements(candidates, abort.signal)
      const saved = await updateOrganizingStudySet(id, requestId, (bank) => {
        const suggestedCount = mergeResult(bank, result, figures.byId) + applySupplements(bank, supplemental)
        bank.aiOrganization = {
          requestId, jobId, status: 'complete', explanationsMerged: true, suggestedCount,
          warning: warnings.join(' ') || undefined,
        }
      }, figures.assets)
      if (saved) publish(saved)
    } catch (error) {
      if (abort.signal.aborted) return
      await update({
        ...state, status: 'failed',
        error: error instanceof Error ? error.message : 'AI 整理暂时失败',
        retrySameRequest: isRetryableOrganizationTransport(error),
        resumeFromFile: Boolean(error && typeof error === 'object' && 'canResume' in error && error.canResume),
      })
    }
  }

  async function supplementSavedBank(id: string) {
    let set = await getStoredStudySet(id)
    if (!set || set.aiReviewDisabled || set.aiSupplemented || pending(set.aiOrganization)) return
    store.answerBackfillBankId = id
    try {
      const cached = await recoverBankExplanations(set).catch(() => undefined)
      if (cached) {
        publish(cached, true)
        set = cached
      }
      const persist = async (supplemental: Supplements) => {
        const saved = await updateBankSupplement(id, (bank) => {
          const suggestions = applySupplements(bank, supplemental)
          if (bank.aiOrganization && suggestions) {
            bank.aiOrganization.suggestedCount = (bank.aiOrganization.suggestedCount ?? 0) + suggestions
          }
        })
        if (saved) publish(saved, true)
      }
      const supplemental = await collectSupplements(supplementCandidates(set), abort.signal, persist)
      await persist(supplemental)
    } finally {
      store.answerBackfillBankId = ''
    }
  }

  async function run() {
    if (running || abort.signal.aborted || store.importing) return
    const request = store.recentSets.find((set) =>
      pending(set.aiOrganization) && set.aiOrganization && !unavailable.has(set.aiOrganization.requestId),
    )
    const current = store.currentSet
    const oldBank = current && current.id === store.loadedStudySetId && !current.aiReviewDisabled &&
      !current.aiSupplemented && !pending(current.aiOrganization) && !unavailable.has(current.id) &&
      (current.origin === 'questions' || (current.sourceAssetId && /\.docx$/i.test(current.sourceFile))) &&
      current.questions.some((question) =>
        needsAnswerSuggestion(question, current.origin) || canGenerateQuestionExplanation(question, current.origin),
      ) ? current : undefined
    const target = request ?? oldBank
    if (!target) return
    const { id } = target
    const requestId = request?.aiOrganization?.requestId
    const operationId = requestId ?? id
    running = true
    try {
      const work = () => requestId ? organize(id, requestId) : supplementSavedBank(id)
      if (navigator.locks) {
        await navigator.locks.request(`recall-organize-${id}`, { signal: abort.signal }, work)
      } else await work()
      // Another tab may have finished while this one waited for the lock.
      const saved = await getStoredStudySet(id)
      if (saved && !pending(saved.aiOrganization)) publish(saved)
      if (!saved || pending(saved.aiOrganization) || (!requestId && !saved.aiSupplemented)) unavailable.add(operationId)
    } catch {
      unavailable.add(operationId)
    } finally {
      running = false
      void run()
    }
  }

  watch(() => [store.importing, store.recentSets, store.loadedStudySetId], () => void run(), { flush: 'post', immediate: true })
  onUnmounted(() => abort.abort())
}
