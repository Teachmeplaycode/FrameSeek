import type { ImportMode, ParsedQuestion, StudySet } from '../../types'
import { explanationComplete, needsOptionReasons } from '../questions/choiceReasons'
import { isCodeReferenceOnly } from '../questions/codeStatement'
import { canConfirmQuestionAnswer, needsReadingPassage } from '../questions/questionTypes'
import { isVisualOnlyQuestion } from '../questions/visualQuestion'
import { ExplanationImageError, isPromptCrop } from '../questions/questionFigureFields'
import { readLocal, writeLocal, removeLocal } from '../db/browserStorage'
import { studyFetch } from '../studyFetch'
import { inspectBlankAnswer } from '../questions/blankAnswers'
import { answerSuggestionInput, isDiagramPlaceholder } from './answerSuggestions'
import { promptNeedsImage } from './conditionReference'
import { aiRequest } from './aiImporter'

type Task = NonNullable<ParsedQuestion['explanationTask']>
export type ExplanationResult = Task & { text?: string }
type Urls = Record<string, string>
export const hasFigures = (q: ParsedQuestion) => Boolean(q.figureAssetIds?.length || isPromptCrop(q.visual))

const paused = new Set<string>()
export function pauseBank(id: string, pause: boolean) {
  if (pause) {
    paused.add(id)
    writeLocal('study.pause.' + id, 'true')
  } else {
    paused.delete(id)
    removeLocal('study.pause.' + id)
  }
}
export function bankPaused(id: string) { return paused.has(id) || readLocal('study.pause.' + id) === 'true' }

export function explanationBlock(q: ParsedQuestion, origin?: ImportMode) {
  if (q.ocrReviewState === 'needs_review') return '原页题框待核对'
  if (isCodeReferenceOnly(q)) return '编程题面未补齐'
  if (q.explanationEdited && !q.explanation?.trim()) return '手动清空了原解析'
  if (!q.stem.trim() || (!q.answer.trim() && isDiagramPlaceholder(q)) || q.optionNeedsReview || q.verification?.status === 'needs_review') return '原题条件待核对'
  if (q.answerNeedsReview || !canConfirmQuestionAnswer(q)) return '标答缺失或待核对'
  if (needsReadingPassage(q, origin) || isVisualOnlyQuestion(q)) return '缺少可核对的材料'
  if (!hasFigures(q) && promptNeedsImage(q, q.answer)) return '缺少原题图表'
  return ''
}

export function canGenerateQuestionExplanation(q: ParsedQuestion, origin?: ImportMode) {
  return !q.ignored && !explanationComplete(q) && !explanationBlock(q, origin)
}

export function questionExplanationInput(question: ParsedQuestion) {
  return { ...answerSuggestionInput(question), answer: question.answer.trim() }
}

// Store a content token, never a duplicate copy of the supplied problem or its answer.
export function explanationVersion(q: ParsedQuestion) {
  const input = JSON.stringify([questionExplanationInput(q), q.figureAssetIds, q.visual, q.blankAnswers, q.explanationEdited])
  let a = 2166136261, b = 5381
  for (let i = 0; i < input.length; i++) {
    a = Math.imul(a ^ input.charCodeAt(i), 16777619)
    b = Math.imul(b, 33) ^ input.charCodeAt(i)
  }
  return (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36)
}

/** Only the on-load, deterministic rendering of the same numbered slots can reuse an existing task. */
export function retainAlignedExplanation(before: ParsedQuestion, after: ParsedQuestion): ParsedQuestion {
  const task = after.explanationTask
  if (before === after || before.type !== 'blank' || after.type !== 'blank' || before.stem === after.stem ||
    task?.status !== 'complete' || after.explanationSource !== 'ai' || after.explanationEdited ||
    !after.explanation?.trim() || after.answerNeedsReview || !/^①[\s\S]*②/u.test(after.answer.trim())) return after
  if (task.version !== explanationVersion(before) || task.version !== explanationVersion({ ...after, stem: before.stem })) return after
  const aligned = inspectBlankAnswer(before)
  if (!aligned?.gradable || aligned.stem !== after.stem || aligned.slots < 2 ||
    before.stem.replace(/[\s_]/g, '') !== after.stem.replace(/[\s_]/g, '')) return after
  return { ...after, explanationTask: { ...task, version: explanationVersion(after) } }
}

export function invalidateGenerated(q: ParsedQuestion, changed = false) {
  if (q.explanationEdited || q.explanationSource !== 'ai') return
  if (!changed && (q.explanationTask?.status !== 'complete' || q.explanationTask.version === explanationVersion(q))) return
  if (q.originalExplanation) q.explanation = q.originalExplanation
  else delete q.explanation
  delete q.originalExplanation
  delete q.explanationSource
  delete q.explanationTask
}

export function explanationState(q: ParsedQuestion, origin?: ImportMode): Task {
  const version = explanationVersion(q)
  const task = q.explanationTask?.version === version ? q.explanationTask : undefined
  const attempts = task?.attempts ?? 0
  if (q.explanationSource === 'ai' && q.explanationTask?.status === 'complete' && !task && !q.explanationEdited) return { version, attempts: 0, status: 'pending' }
  if (explanationComplete(q)) return { version, attempts, status: 'complete' }
  const reason = explanationBlock(q, origin)
  if (reason) return { version, attempts, status: 'review', reason }
  if (task?.status === 'retry' || task?.reason === '题目编号重复') return task
  return { version, attempts, status: 'pending' }
}

export function explanationSummary(set: StudySet) {
  const active = set.questions.filter(q => !q.ignored)
  const blocked: ParsedQuestion[] = []
  const counts = new Map<string, number>()
  let done = 0, failed = 0
  for (const question of active) {
    const task = explanationState(question, set.origin)
    if (task.status === 'review') blocked.push(question)
    if (task.status === 'complete') done++
    if (task.status === 'retry') failed++
    if (task.reason) counts.set(task.reason, (counts.get(task.reason) ?? 0) + 1)
  }
  return { total: active.length, done, failed, blocked, canRetry: active.length > done + blocked.length,
    reasons: [...counts].map(([key, count]) => key + ' ' + count + ' 题').join(' · ') }
}

export function applyExplanation(q: ParsedQuestion, result: ExplanationResult, origin?: ImportMode) {
  if (q.ignored || explanationVersion(q) !== result.version) return false
  invalidateGenerated(q)
  if (explanationComplete(q)) return false
  const { text, ...task } = result
  if (text && !explanationComplete(q, text)) {
    q.explanationTask = { ...task, status: 'retry', reason: '未得到完整的逐项解析' }
    return false
  }
  if (text && !explanationBlock(q, origin)) {
    if (q.explanation?.trim() && !q.explanationSource) q.originalExplanation = q.explanation
    q.explanation = text
    q.explanationSource = 'ai'
    q.explanationTask = task
    return true
  }
  if (!text && task.attempts >= explanationState(q, origin).attempts) q.explanationTask = task
  return false
}

export function requestQuestionExplanations(questions: ParsedQuestion[], signal?: AbortSignal) {
  return aiRequest<{ explanations: Record<string, string> }>('/answers/explain/batch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ questions: questions.map(questionExplanationInput) }), signal,
  })
}

async function explainFigure(q: ParsedQuestion, urls: Urls, signal: AbortSignal) {
  const { collectExplanationImages } = await import('../assist/questionTutor')
  signal.throwIfAborted()
  const images = await collectExplanationImages(q, urls)
  const expected = new Set(q.figureAssetIds ?? [])
  if (isPromptCrop(q.visual)) expected.add(q.visual.assetId)
  if (!images.length || images.length !== expected.size) throw new ExplanationImageError('题图不完整或无法读取')
  const response = await studyFetch('/api/assist/explain-figure', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ type: q.type, stem: q.stem, answer: q.answer, passage: q.passage ?? '', images,
      options: q.options.map(o => o.label + '. ' + o.text) }),
  })
  if (response.status === 413) throw new ExplanationImageError('题图合计过大，请缩小后重试')
  if (!response.ok) throw new Error('视觉模型不可用或未配置')
  return { [q.id]: (await response.json()).explanation }
}

const inflight = new Map<string, Promise<ExplanationResult>>()

/** A queue batch contains either text questions or one picture question. Manual requests join it by version. */
export async function explainBatch(bankId: string, rows: ParsedQuestion[], urls: Urls, signal?: AbortSignal) {
  const keys = rows.map(q => JSON.stringify([bankId, q.id, explanationVersion(q)]))
  const fresh = rows.filter((_q, i) => !inflight.has(keys[i]))
  if (fresh.length) {
    const timeout = AbortSignal.timeout(75_000)
    const active = signal ? AbortSignal.any([timeout, signal]) : timeout
    const vision = hasFigures(fresh[0])
    const request = vision ? explainFigure(fresh[0], urls, active)
      : requestQuestionExplanations(fresh, active).then(r => r.explanations)
    for (const q of fresh) {
      const version = explanationVersion(q)
      const key = JSON.stringify([bankId, q.id, version])
      const attempts = explanationState(q).attempts + 1
      const task = request.then((results): ExplanationResult => {
        const text = typeof results?.[q.id] === 'string' ? results[q.id].trim() : ''
        return explanationComplete(q, text) ? { version, attempts, status: 'complete', text } :
          { version, attempts, status: 'retry', reason: needsOptionReasons(q) ? '未得到完整的逐项解析' : '模型未返回有效解析' }
      }).catch((error): ExplanationResult => {
        signal?.throwIfAborted()
        const reason = timeout.aborted || error?.name === 'TimeoutError' ? '请求超时'
          : error instanceof ExplanationImageError ? error.message : vision ? '视觉模型不可用或未配置' : '解析请求失败'
        return { version, attempts, status: 'retry', reason }
      }).finally(() => inflight.delete(key))
      inflight.set(key, task)
    }
  }
  return Promise.all(keys.map(key => inflight.get(key)!))
}

/** Persist successful rows before retrying only the missing IDs, even after a partial HTTP 200. */
export async function fillExplanations(set: StudySet, urls: Urls, signal: AbortSignal, currentId: () => string | undefined,
  save: (items: Map<string, ExplanationResult>) => Promise<void>,
  latest?: () => Promise<StudySet | undefined>) {
  const pending: ParsedQuestion[] = []
  const blocked = new Map<string, ExplanationResult>()
  const ids = new Set<string>()
  const duplicates = new Set<string>()
  for (const q of set.questions) {
    if (ids.has(q.id)) duplicates.add(q.id)
    ids.add(q.id)
  }
  for (const q of set.questions) {
    invalidateGenerated(q)
    if (q.ignored || explanationComplete(q)) continue
    const state = explanationState(q, set.origin)
    if (duplicates.has(q.id)) blocked.set(q.id, { ...state, status: 'review', reason: '题目编号重复' })
    else if (state.status === 'review') blocked.set(q.id, state)
    else if (state.attempts < 3) pending.push(q)
  }
  if (blocked.size) await save(blocked)
  while (pending.length) {
    signal.throwIfAborted()
    const selected = currentId()
    const i = pending.findIndex(q => q.id === selected)
    const first = pending.splice(Math.max(0, i), 1)[0]
    const batch = [first]
    if (!hasFigures(first) && !explanationState(first).attempts && i < 0) {
      while (batch.length < 12 && pending.length && !hasFigures(pending[0]) && !explanationState(pending[0]).attempts) {
        batch.push(pending.shift()!)
      }
    }
    let work = batch
    if (latest) {
      const live = await latest()
      if (!live || live.aiReviewDisabled) return
      const byId = new Map(live.questions.map(q => [q.id, q]))
      work = batch.filter(q => {
        const now = byId.get(q.id)
        if (!now || explanationVersion(now) !== explanationVersion(q)) return false
        invalidateGenerated(now)
        return canGenerateQuestionExplanation(now, live.origin) && explanationState(now, live.origin).attempts < 3
      })
    }
    if (!work.length) continue
    signal.throwIfAborted()
    const results = await explainBatch(set.id, work, urls, signal)
    signal.throwIfAborted()
    await save(new Map(work.map((q, index) => [q.id, results[index]])))
    work.forEach((q, index) => {
      const task = results[index]
      if (task.status === 'retry' && task.attempts < 3 && !hasFigures(q)) {
        q.explanationTask = task
        pending.push(q)
      }
    })
  }
}
