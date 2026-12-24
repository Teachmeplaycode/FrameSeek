import { onScopeDispose, watch, ref } from 'vue'
import type { AiImportJob, ImportedText, ParsedQuestion, QuestionOption, StudySet, StudySetAiOrganization } from '../../types'
import type { useReviewStore } from '../../stores/review'
import { getStoredStudySet, listStudyAssets, updateOrganizingStudySet, updateCompletedOrganization, updateBankSupplement } from '../db/indexedDb'
import { applyOrganizationSnapshot } from '../db/organizationSnapshot'
import { studyStorageKey } from '../studyIdentity'
import { normalizeAnswer } from '../grading/normalize'
import { annotatedAnswerMarker } from '../parser/annotatedQuestions'
import { withoutFencedCode } from '../parser/markdownFences'
import { canConfirmQuestionAnswer } from '../questions/questionTypes'
import { isChoiceQuestion } from '../questions/visualQuestion'
import { applyQuestionExplanation, explanationQuestionKey, normalizeQuestionText } from '../questions/questionExplanation'
import { questionFigureFields, questionFigureIds } from '../questions/questionFigureFields'
import { importedAssetsToStudyAssets } from './ocrVisuals'
import { prepareQuestionFigureAssets } from './figureAssets'
import { supportsWorkbench } from '../workbench/schema'
import { buildQuestionsFromImport } from './importedQuestions'
import { sourceCandidates, sourceNumber } from './sourceIntegrity'
import { aiImportFile, aiRequest, isRetryableOrganizationTransport, startAiImport, waitForAiImport } from './aiImporter'
import { applyAnswerSuggestion, needsAnswerSuggestion, answerSuggestionInput, requestAnswerSuggestions } from './answerSuggestions'
import { applyExplanation, bankPaused, pauseBank, explanationState, canGenerateQuestionExplanation, explanationSummary, fillExplanations, hasFigures } from './questionExplanation'

type ReviewStore = ReturnType<typeof useReviewStore>

function indexQuestions(questions: ParsedQuestion[]) {
  const byStem = new Map<string, ParsedQuestion | null>()
  for (const question of questions) {
    const key = explanationQuestionKey(question)
    byStem.set(key, byStem.has(key) ? null : question)
  }
  return byStem
}

/** A generated sourceLabel cannot disambiguate repeated stems. Count raw positions across both batches. */
function uniquelyNumberedRows(questions: ParsedQuestion[]) {
  const sections = new Map<string, string | null>()
  const positions = new Map<string, ParsedQuestion | null>()
  for (const row of questions) {
    const key = explanationQuestionKey(row)
    const number = sourceNumber(row)
    const section = row.sourceSection
    const originalKey = row.answerSource === 'source' || (row.answerNeedsReview && !row.answer.trim())
    if (!number || !section || !originalKey || (sections.has(key) && sections.get(key) !== section) ||
      !withoutFencedCode(row.raw).split('\n').some(line => annotatedAnswerMarker.test(line))) {
      sections.set(key, null)
    } else sections.set(key, section)
    if (section && number) {
      const position = JSON.stringify([section, Number(number)])
      positions.set(position, positions.has(position) ? null : row)
    }
  }
  return new Set([...positions.values()].filter(row => row && sections.get(explanationQuestionKey(row))))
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

export function mergeResult(set: StudySet, result: ImportedText, figureIds: Map<string, string>, recoveredIds?: string[]) {
  const rows = buildQuestionsFromImport(result, id => figureIds.get(id))
  let suggestedCount = 0
  if (!set.questions.length) {
    set.questions = rows
    suggestedCount = set.questions.filter((question) => question.answerNeedsReview && question.suggestedAnswer).length
    if (result.typeReview) set.typeReview = result.typeReview
  } else {
    const candidates = indexQuestions(rows)
    const sources = indexQuestions(set.questions)
    const assigned = new Set(set.questions.flatMap(questionFigureIds))
    for (const question of set.questions) {
      const key = explanationQuestionKey(question)
      const candidate = sources.get(key) === question ? candidates.get(key) : null
      if (!candidate || question.ignored || question.verification?.manuallyConfirmed) continue
      if (recoveredIds && (!sourceCandidates(question, [candidate]).length ||
        (question.options.length && JSON.stringify(question.options) !== JSON.stringify(candidate.options)))) continue
      if (candidate.type === question.type && candidate.answerLayout && !question.answerLayout) {
        question.answerLayout = candidate.answerLayout
      }
      if (!question.workbench && candidate.workbench && !candidate.figureAssetIds?.length
        && supportsWorkbench(question, candidate.workbench)) question.workbench = candidate.workbench
      applyQuestionExplanation(question, candidate)
      suggestedCount += Number(applySuggestion(question, candidate))
      for (const field of questionFigureFields) {
        for (const id of candidate[field] ?? []) {
          if (assigned.has(id)) continue
          question[field] = [...(question[field] ?? []), id]
          assigned.add(id)
        }
      }
    }
    if (recoveredIds) {
      // A resumed batch can contain both old rows and omissions. Never replace a user's edited row.
      const ids = new Set(set.questions.map(q => q.id))
      const labels = new Set(set.questions.filter(q => q.sourceLabel).map(q => JSON.stringify([q.sourceSection, q.sourceLabel])))
      const numbered = uniquelyNumberedRows([...set.questions, ...rows])
      for (const q of rows) {
        const key = explanationQuestionKey(q)
        const label = JSON.stringify([q.sourceSection, q.sourceLabel])
        if (ids.has(q.id) || (q.sourceLabel && labels.has(label))) continue
        if ((sources.has(key) || candidates.get(key) !== q) && !numbered.has(q)) continue
        set.questions.push(q)
        recoveredIds.push(q.id)
        ids.add(q.id)
        labels.add(label)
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

// A failed PDF with no text may still be marked resumable. Keep partial jobs,
// cancellations, transport and quota failures on the existing retry path.
function canImportPdfPages(error: unknown, set: StudySet, state: StudySetAiOrganization) {
  if (!/\.pdf$/i.test(set.sourceFile) || set.questions.length || state.incompleteBatches?.length) return false
  if (!(error instanceof Error) || !('terminal' in error && error.terminal === true)) return false
  if ('jobStatus' in error && error.jobStatus !== 'failed') return false
  if ('errorKind' in error && error.errorKind && error.errorKind !== 'model_output') return false
  return /文字层|扫描件|没有识别到题目|未找到有题干或题图的题目/.test(error.message)
    && !/取消|中止|额度|限额|余额|配额|限流|超时|429|quota|limit|cancel|abort/i.test(error.message)
}

const retryBank = ref({ id: '', serial: 0 })
const controls = new Map<string, AbortController>()
export function cancelExplanations(id: string) { pauseBank(id, true); controls.get(id)?.abort() }
export function retryExplanations(id: string) {
  pauseBank(id, false)
  retryBank.value = { id, serial: retryBank.value.serial + 1 }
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
        body.append('file', await aiImportFile(file, abort.signal))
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
        incompleteBatches: job.incompleteBatches, resumeFromFile: job.canResume,
      })
      const activeJobId = jobId
      let result: ImportedText
      try {
        const response = await retryTransport(() => waitForAiImport(activeJobId, progress, abort.signal), abort.signal)
        result = response
        if (set.inspectedDocument) {
          const { finishDocumentInspection } = await import('./inspectedQuestionBank')
          abort.signal.throwIfAborted()
          result = await finishDocumentInspection(response, file, abort.signal)
        }
      } catch (error) {
        if (abort.signal.aborted || !canImportPdfPages(error, set, state)) throw error
        await update({ ...state, stage: '正在用 OCR 恢复原页与题框' })
        const { importStudyFile } = await import('./fileImporter')
        abort.signal.throwIfAborted()
        const initial = await importStudyFile(file, { textOcrEnabled: false }, abort.signal)
        const imported = await store.collectOcrImport(initial, abort.signal)
        abort.signal.throwIfAborted()
        if (!imported.ocr || (imported.ocr.status && imported.ocr.status !== 'complete')) {
          throw new Error(imported.ocr?.error || 'OCR 未能读取原文件，请重试。')
        }
        const { assets: pages, ...ocr } = imported.ocr
        const rows = buildQuestionsFromImport(imported)
        const rendered = new Set(pages.map(page => page.id))
        if (!rows.length || ocr.pages.some(page => page.engine === 'pending' || !rendered.has(page.assetId))) {
          throw new Error('OCR 未能取得完整的原页图像，请重试。')
        }
        const images = importedAssetsToStudyAssets([...pages, ...(imported.figureAssets ?? [])], id)
        const warning = 'AI 未能从文字整理题目，已改用 OCR 导入，请对照原页复核。'
        const saved = await updateOrganizingStudySet(id, requestId, bank => {
          if (bank.questions.length) throw new Error('题库已更改，已停止 OCR 导入。')
          bank.questions = rows
          bank.ocr = { ...ocr, enabled: true }
          bank.importWarnings = [...(imported.importWarnings ?? []), warning]
          bank.unassignedFigureAssetIds = imported.unassignedFigureAssetIds
          bank.aiOrganization = { requestId, status: 'complete', explanationsMerged: true, warning }
        }, images)
        if (saved) publish(saved)
        return
      }
      if (!result.questions?.length) throw Object.assign(new Error('AI 未返回可核对的题目'), { terminal: true })
      const figures = await prepareQuestionFigureAssets(set, result, assets)
      const warnings = (result.importWarnings ?? []).filter((notice) => set.inspectedDocument || /批未完整整理|缺少可用题目字段/.test(notice))
      if (result.typeReview?.interrupted) warnings.push(`题型复核检查了 ${result.typeReview.reviewed}/${result.typeReview.total} 题后中断。`)
      const saved = await updateOrganizingStudySet(id, requestId, (bank) => {
        const recoveredIds: string[] = []
        const suggestedCount = mergeResult(bank, result, figures.byId, bank.questions.length && set.inspectedDocument ? recoveredIds : undefined)
        bank.importWarnings = result.importWarnings
        bank.aiOrganization = {
          requestId, jobId, status: 'complete', explanationsMerged: true, suggestedCount, recoveredIds,
          incompleteBatches: state.incompleteBatches, resumeFromFile: state.resumeFromFile,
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

  const scheduled = new Set<string>()
  const attempted = new Set<string>()
  async function supplementSavedBank(id: string, reset: boolean) {
    let set = await getStoredStudySet(id)
    if (!set || set.aiReviewDisabled || bankPaused(id) || pending(set.aiOrganization)) return
    const controller = new AbortController()
    const signal = AbortSignal.any([abort.signal, controller.signal])
    controls.set(id, controller)
    store.answerBackfillBankId = id
    const urls: Record<string, string> = {}
    try {
      const cached = await recoverBankExplanations(set).catch(() => undefined)
      if (cached) {
        publish(cached, true)
        set = cached
      }
      if (reset) {
        const saved = await updateBankSupplement(id, bank => {
          for (const q of bank.questions) if (q.explanationTask?.status === 'retry') delete q.explanationTask
          bank.aiSupplemented = false
        })
        if (saved) set = saved
      }
      const answers = set.questions.filter(q => needsAnswerSuggestion(q, set?.origin))
      for (let i = 0; i < answers.length; i += 12) {
        signal.throwIfAborted()
        const batch = answers.slice(i, i + 12)
        const fingerprints = new Map(batch.map(q => [q.id, JSON.stringify(answerSuggestionInput(q))]))
        const result = await requestAnswerSuggestions(batch, signal).catch(() => undefined)
        signal.throwIfAborted()
        if (!result) break
        const saved = await updateBankSupplement(id, bank => {
          let count = 0
          for (const q of bank.questions) {
            if (fingerprints.get(q.id) === JSON.stringify(answerSuggestionInput(q)) && needsAnswerSuggestion(q, bank.origin)) {
              count += Number(applyAnswerSuggestion(q, result.suggestions[q.id]))
            }
          }
          if (bank.aiOrganization) bank.aiOrganization.suggestedCount = (bank.aiOrganization.suggestedCount ?? 0) + count
        })
        if (saved) publish(saved, true)
      }
      if (set.questions.some(q => hasFigures(q) && canGenerateQuestionExplanation(q, set?.origin))) {
        for (const asset of await listStudyAssets(id)) {
          if (asset.id !== set.sourceAssetId && asset.mimeType.startsWith('image/')) urls[asset.id] = URL.createObjectURL(asset.blob)
        }
      }
      await fillExplanations(set, urls, signal, () => store.currentSet?.id === id
        ? store.quizQuestions[store.activeQuestionIndex]?.id : undefined, async items => {
        const saved = await updateBankSupplement(id, bank => {
          for (const q of bank.questions) {
            const result = items.get(q.id)
            if (result) applyExplanation(q, result, bank.origin)
          }
          const summary = explanationSummary(bank)
          bank.aiSupplemented = summary.done === summary.total && !bank.questions.some(q => needsAnswerSuggestion(q, bank.origin))
        })
        if (saved) publish(saved, true)
      }, () => getStoredStudySet(id))
    } finally {
      Object.values(urls).forEach(url => URL.revokeObjectURL(url))
      controls.delete(id)
      store.answerBackfillBankId = ''
    }
  }

  async function run() {
    if (running || abort.signal.aborted || store.importing) return
    const request = store.recentSets.find((set) =>
      pending(set.aiOrganization) && set.aiOrganization && !unavailable.has(set.aiOrganization.requestId),
    )
    const current = store.currentSet
    const eligible = (set: StudySet) => !set.aiReviewDisabled && !bankPaused(set.id) && !attempted.has(set.id) &&
      (!set.aiOrganization || set.aiOrganization.status === 'complete') &&
      (retryBank.value.id === set.id || set.origin === 'questions' || (set.sourceAssetId && /\.docx?$/i.test(set.sourceFile))) &&
      set.questions.some(q => needsAnswerSuggestion(q, set.origin) || (!q.ignored && explanationState(q, set.origin).status !== 'complete'))
    const active = current && current.id === store.loadedStudySetId && eligible(current) ? current : undefined
    const target = request ?? active ?? store.recentSets.find(set => scheduled.has(set.id) && eligible(set))
    if (!target) return
    const { id } = target
    const requestId = request?.aiOrganization?.requestId
    const operationId = requestId ?? id
    const reset = retryBank.value.id === id && !requestId
    if (!requestId) {
      attempted.add(id)
      scheduled.delete(id)
      if (reset) retryBank.value.id = ''
    }
    running = true
    try {
      const work = () => requestId ? organize(id, requestId) : supplementSavedBank(id, reset)
      if (navigator.locks) {
        await navigator.locks.request(studyStorageKey(`recall-organize-${id}`), { signal: abort.signal }, work)
      } else await work()
      // Another tab may have finished while this one waited for the lock.
      const saved = await getStoredStudySet(id)
      if (saved && !pending(saved.aiOrganization)) publish(saved, !requestId)
      if (requestId && saved?.aiOrganization?.status === 'complete') {
        attempted.delete(id)
        scheduled.add(id)
      }
      if (!saved || pending(saved.aiOrganization) || (!requestId && !saved.aiSupplemented)) unavailable.add(operationId)
    } catch {
      unavailable.add(operationId)
    } finally {
      running = false
      void run()
    }
  }

  // Directly parsed Word files in a multi-file import are never opened by the batch UI.
  watch(() => store.importing, importing => {
    if (importing || store.importBatch.length < 2) return
    for (const item of store.importBatch) {
      if (item.status === 'complete' && item.studySetId && /\.docx?$/i.test(item.name)) scheduled.add(item.studySetId)
    }
    void run()
  })
  watch(retryBank, ({ id }) => {
    attempted.delete(id)
    scheduled.add(id)
    void run()
  })
  watch(() => [store.importing, store.recentSets, store.loadedStudySetId], () => void run(), { flush: 'post', immediate: true })
  onScopeDispose(() => abort.abort())
}
