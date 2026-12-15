import { onUnmounted, watch } from 'vue'
import type { useReviewStore } from '../../stores/review'
import type { ParsedQuestion, StudySet } from '../../types'
import { getStoredStudySet, updateBankSupplement } from '../db/indexedDb'
import { applyOrganizationSnapshot } from '../db/organizationSnapshot'
import { publicStudySignedIn, studyStorageKey } from '../studyIdentity'
import { applyAnswerSuggestion, needsAnswerSuggestion, requestAnswerSuggestions } from './answerSuggestions'
import { applyExplanation, canGenerateQuestionExplanation, explanationVersion, hasFigures, questionExplanationInput, requestQuestionExplanations } from './questionExplanation'
import { missingCondition } from './sourceIntegrity'

type Review = ReturnType<typeof useReviewStore>

// No source file, image, completed row or unrelated bank enters a metered request.
function task(q: ParsedQuestion, origin: StudySet['origin']) {
  if (q.ignored || q.verification?.status === 'needs_review' || q.optionNeedsReview || hasFigures(q) || missingCondition(q)) return
  // A single out-of-bounds row would cause the API to reject all answer suggestions.
  if (!q.id.trim() || q.id.length > 120 || q.stem.length > 8000 || q.answer.length > 8000 ||
    (q.passage?.length ?? 0) > 12000 || q.options.length > 8 ||
    q.options.some(o => !o.text.trim() || o.text.length > 2000 || !o.label.trim() || o.label.length > 8)) return
  if (needsAnswerSuggestion(q, origin)) return 'answer'
  if (canGenerateQuestionExplanation(q, origin)) return 'explain'
}

export function repairPlan(set: StudySet) {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { id } of set.questions) {
    if (seen.has(id)) duplicates.add(id)
    seen.add(id)
  }
  const batches: { kind: 'answer' | 'explain'; rows: ParsedQuestion[] }[] = []
  for (const kind of ['answer', 'explain'] as const) {
    let rows: ParsedQuestion[] = []
    let size = 0
    for (const q of set.questions) {
      if (duplicates.has(q.id) || task(q, set.origin) !== kind) continue
      const length = JSON.stringify(questionExplanationInput(q)).length
      if (length > 32_000) continue
      if (rows.length && (rows.length === 12 || size + length > 32_000)) {
        batches.push({ kind, rows })
        rows = []
        size = 0
      }
      rows.push(q)
      size += length
    }
    if (rows.length) batches.push({ kind, rows })
  }
  return batches
}

let active: { id: string; controller: AbortController } | undefined
export function pausePublicRepair(id: string) {
  if (active?.id === id) active.controller.abort()
}

export async function repairPublicBank(store: Review, id: string, signal: AbortSignal, explicit: boolean) {
  const original = await getStoredStudySet(id)
  if (!original || !publicStudySignedIn() || (!explicit && original.aiReviewDisabled)) return
  const batches = repairPlan(original)
  let added = 0
  let missing = 0
  for (const [i, batch] of batches.entries()) {
    signal.throwIfAborted()
    const live = await getStoredStudySet(id)
    if (!live || !publicStudySignedIn() || (!explicit && (!store.aiImportEnabled || live.aiReviewDisabled))) return
    const versions = new Map(batch.rows.map(q => [q.id, explanationVersion(q)]))
    const matches = (q: ParsedQuestion) => versions.has(q.id) && versions.get(q.id) === explanationVersion(q) && task(q, live.origin) === batch.kind
    // Edits in the open editor can be newer than IndexedDB.
    const visible = store.currentSet?.id === id ? new Map(store.currentSet.questions.map(q => [q.id, q])) : null
    const rows = live.questions.filter(q => matches(q) && (!visible || (visible.has(q.id) && matches(visible.get(q.id)!))))
    const sent = new Set(rows.map(q => q.id))
    if (!rows.length) continue
    signal.throwIfAborted()
    store.publicRepairNotes[id] = `AI 正在整理第 ${i + 1} / ${batches.length} 批，已补充 ${added} 题`
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(105000)])
    const suggestions = batch.kind === 'answer' ? (await requestAnswerSuggestions(rows, timeout)).suggestions : undefined
    const explanations = batch.kind === 'explain' ? (await requestQuestionExplanations(rows, timeout)).explanations : undefined
    signal.throwIfAborted()
    if (!publicStudySignedIn() || (!explicit && !store.aiImportEnabled)) return
    const saved = await updateBankSupplement(id, bank => {
      for (const q of bank.questions) {
        if (!sent.has(q.id) || !matches(q)) continue
        if (store.currentSet?.id === id) {
          const current = store.currentSet.questions.find(item => item.id === q.id)
          if (!current || !matches(current)) continue
        }
        const text = explanations?.[q.id]?.trim()
        const applied = suggestions ? applyAnswerSuggestion(q, suggestions[q.id]) :
          text && applyExplanation(q, { version: versions.get(q.id)!, status: 'complete', attempts: 1, text }, bank.origin)
        if (applied) added++
        else missing++
      }
      bank.aiSupplemented = !bank.questions.some(q => task(q, bank.origin))
    }, explicit)
    if (!saved) return
    store.recentSets = store.recentSets.map(s => s.id === id ? saved : s)
    if (store.currentSet?.id === id) applyOrganizationSnapshot(store.currentSet, saved)
  }
  store.publicRepairNotes[id] = batches.length
    ? `AI 已补充 ${added} 题的答案建议或解析。${missing ? `另有 ${missing} 题未返回有效结果，可重试。` : ''}` : ''
}

// The queue is tab-local. Opening an older bank or refreshing never starts paid work.
export function usePublicRepair(store: Review) {
  let stopped = false
  async function run() {
    if (stopped || active || store.importing || !publicStudySignedIn()) return
    const next = store.publicRepairQueue.shift()
    if (!next) return
    const { id, explicit } = next
    const controller = new AbortController()
    active = { id, controller }
    store.answerBackfillBankId = id
    try {
      const work = () => repairPublicBank(store, id, controller.signal, explicit)
      if (navigator.locks) await navigator.locks.request(studyStorageKey('recall-organize-' + id), { signal: controller.signal }, work)
      else await work()
    } catch (error) {
      const why = controller.signal.aborted ? '已暂停' : error instanceof Error ? error.message : '处理失败'
      store.publicRepairNotes[id] = `AI 整理未完成，${why}。已保留原题和已完成的结果。`
    } finally {
      active = undefined
      store.answerBackfillBankId = ''
      void run()
    }
  }
  watch(() => [store.importing, store.publicRepairQueue.length], run, { flush: 'post', immediate: true })
  watch(() => store.aiImportEnabled, enabled => {
    if (!enabled) {
      store.publicRepairQueue = []
      active?.controller.abort()
    }
  })
  onUnmounted(() => { stopped = true; active?.controller.abort() })
}
