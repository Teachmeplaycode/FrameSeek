import type {
  Attempt,
  AttemptEventPayload,
  CorrectionEventPayload,
  GradeStatus,
  GradedQuestion,
  KnowledgeStat,
  LearningEvent,
  LegacyAttemptRecord,
  LegacyBaselinePayload,
  MistakeEntry,
  MistakeMetaEventPayload,
  ParsedQuestion,
  QuestionOriginKind,
  QuestionReviewStat,
  RecallRatingEventPayload,
  SelfAssessEventPayload,
  StudySet,
} from '../../types'
import { frameSeekBase } from '../recallApi'
import { accountBanksEnabled, getStudyScope, studyRequestHeaders, studyStorageKey } from '../studyIdentity'
import { isUnansweredResult } from '../grading/grader'
import { scheduleRecall } from '../knowledge/recall'
import { RESOLVE_STREAK, isAttachedVariant, mistakeId } from '../mistakes/mistakeBook'
import { regradeWithScoreProtection } from '../questions/answerCorrection'
import { resolveBlankAnswers } from '../questions/blankAnswers'
import { isAnswerUnverified } from '../questions/verificationState'
import { checkAccount } from './accountBanks'
import { getDb, listStudySets } from './indexedDb'

const PUSH_BATCH_SIZE = 200
const PULL_PAGE_LIMIT = 200
const MAX_PULL_PAGES = 50
const EVENT_ENDPOINT = '/api/study/learning-events'
const SYNC_DEBOUNCE_MS = 1200
const BASELINE_PREFIX = '__baseline__::'
const MAX_PAYLOAD_BYTES = 16000

export type AppliedCorrection = {
  answer: string
  explanation?: string
  contentVersion: number
  at: number
}

export type ReducedLearningState = {
  reviewStats: QuestionReviewStat[]
  mistakes: MistakeEntry[]
  removedMistakeIds: string[]
  knowledgeStats: KnowledgeStat[]
  corrections: Map<string, AppliedCorrection>
}

class LearningEventHttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function baselineEventId(studySetId: string): string {
  return `${BASELINE_PREFIX}${studySetId}`
}

export function isBaselineEvent(event: LearningEvent): boolean {
  return event.kind === 'baseline' || event.eventId.startsWith(BASELINE_PREFIX)
}

export function createLearningEventId(prefix = 'ev', order = 0, at = Date.now()): string {
  const bytes = new Uint8Array(6)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  const ord = String(Math.max(0, Math.floor(order))).padStart(4, '0')
  return `${prefix}_${Math.max(0, Math.floor(at)).toString(36)}_${ord}_${hex}`
}

function reviewStatId(studySetId: string, questionId: string): string {
  return `${studySetId}::${questionId}`
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function clampString(value: string, maxLen: number): string {
  return value.length <= maxLen ? value : value.slice(0, maxLen)
}

function sanitizeUserAnswer(value: string | string[] | undefined): string | string[] | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return clampString(value, 1000)
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => clampString(String(item ?? ''), 300))
  return undefined
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function clampUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  const chars = Array.from(text)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (utf8Bytes(chars.slice(0, mid).join('')) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return chars.slice(0, lo).join('')
}

/** Clamp event payload fields to server schema & UTF-8 byte limits before enqueueing so no oversized note/correction blocks sync. */
export function sanitizeEventForQueue(
  event: Omit<LearningEvent, 'eventId' | 'synced' | 'seq'>,
): Omit<LearningEvent, 'eventId' | 'synced' | 'seq'> {
  if (event.kind === 'attempt') {
    const p = event.payload as AttemptEventPayload
    const cleaned: AttemptEventPayload = {
      status: p.status,
      score: Math.min(1, Math.max(0, Number(p.score) || 0)),
      ...(p.attemptId ? { attemptId: p.attemptId } : {}),
      ...(p.userAnswer !== undefined ? { userAnswer: sanitizeUserAnswer(p.userAnswer) } : {}),
      ...(p.derivedFrom ? { derivedFrom: p.derivedFrom } : {}),
      ...(p.originKind ? { originKind: p.originKind } : {}),
      ...(p.deferred ? { deferred: true } : {}),
      ...(typeof p.hintsUsed === 'number' && p.hintsUsed > 0 ? { hintsUsed: Math.min(20, Math.floor(p.hintsUsed)) } : {}),
      ...(p.codeTested ? { codeTested: true } : {}),
    }
    if (utf8Bytes(JSON.stringify(cleaned)) > MAX_PAYLOAD_BYTES && cleaned.userAnswer !== undefined) {
      if (typeof cleaned.userAnswer === 'string') cleaned.userAnswer = clampUtf8Bytes(cleaned.userAnswer, 1000)
      else cleaned.userAnswer = cleaned.userAnswer.slice(0, 10).map((s) => clampUtf8Bytes(s, 200))
    }
    return { ...event, payload: cleaned }
  }
  if (event.kind === 'mistake_meta') {
    const p = event.payload as MistakeMetaEventPayload
    const cleaned: MistakeMetaEventPayload = {}
    if ('reason' in p) cleaned.reason = p.reason ?? null
    if ('note' in p && typeof p.note === 'string') cleaned.note = clampString(p.note, 2000)
    if ('resolved' in p && typeof p.resolved === 'boolean') cleaned.resolved = p.resolved
    if ('removed' in p && typeof p.removed === 'boolean') cleaned.removed = p.removed
    if (utf8Bytes(JSON.stringify(cleaned)) > MAX_PAYLOAD_BYTES && cleaned.note) {
      cleaned.note = clampUtf8Bytes(cleaned.note, MAX_PAYLOAD_BYTES - 256)
    }
    return { ...event, payload: cleaned }
  }
  if (event.kind === 'correction') {
    const p = event.payload as CorrectionEventPayload
    const cleaned: CorrectionEventPayload = {
      answer: clampString(p.answer.trim(), 2000),
      ...(p.explanation !== undefined ? { explanation: clampString(p.explanation.trim(), 4000) } : {}),
      ...(p.answerChanged !== undefined ? { answerChanged: p.answerChanged } : {}),
      ...(p.answerCorrected ? { answerCorrected: true } : {}),
      ...(p.regradedAttempts?.length ? { regradedAttempts: p.regradedAttempts.slice(-50) } : {}),
    }
    while (utf8Bytes(JSON.stringify(cleaned)) > MAX_PAYLOAD_BYTES) {
      if (cleaned.explanation && cleaned.explanation.length > 0) {
        const excess = utf8Bytes(JSON.stringify(cleaned)) - MAX_PAYLOAD_BYTES
        const targetBytes = Math.max(0, utf8Bytes(cleaned.explanation) - excess - 64)
        cleaned.explanation = clampUtf8Bytes(cleaned.explanation, targetBytes)
      } else if (cleaned.regradedAttempts && cleaned.regradedAttempts.length > 1) {
        cleaned.regradedAttempts = cleaned.regradedAttempts.slice(-Math.floor(cleaned.regradedAttempts.length / 2))
      } else if (cleaned.regradedAttempts?.length) {
        delete cleaned.regradedAttempts
      } else {
        const excess = utf8Bytes(JSON.stringify(cleaned)) - MAX_PAYLOAD_BYTES
        cleaned.answer = clampUtf8Bytes(cleaned.answer, Math.max(1, utf8Bytes(cleaned.answer) - excess - 64))
        break
      }
    }
    return { ...event, payload: cleaned }
  }
  return event
}

function sortEventsChronologically(events: readonly LearningEvent[]): LearningEvent[] {
  const deduped = new Map<string, LearningEvent>()
  for (const event of events) {
    if (!event?.eventId || isBaselineEvent(event)) continue
    const prev = deduped.get(event.eventId)
    if (!prev || (event.synced === 1 && prev.synced !== 1)) {
      deduped.set(event.eventId, event)
    }
  }
  return [...deduped.values()].sort((a, b) => (a.at - b.at) || a.eventId.localeCompare(b.eventId))
}

function applyVariantToParentMistake(
  mistakesByQuestion: Map<string, MistakeEntry>,
  parentId: string,
  status: GradeStatus,
  at: number,
) {
  const parent = mistakesByQuestion.get(parentId)
  if (!parent) return
  const variantAttempts = (parent.variantAttempts ?? 0) + 1
  if (status === 'correct') {
    const variantPassed = (parent.variantPassed ?? 0) + 1
    const nextStreak = parent.resolved ? parent.correctStreak : parent.correctStreak + 1
    const justResolved = !parent.resolved && nextStreak >= RESOLVE_STREAK
    mistakesByQuestion.set(parentId, {
      ...parent,
      variantAttempts,
      variantPassed,
      lastVariantAt: at,
      correctStreak: nextStreak,
      resolved: parent.resolved || justResolved,
      resolvedAt: justResolved ? at : parent.resolvedAt,
    })
  } else if (status === 'wrong' || status === 'partial') {
    mistakesByQuestion.set(parentId, {
      ...parent,
      variantAttempts,
      lastVariantAt: at,
      correctStreak: 0,
      resolved: false,
      resolvedAt: undefined,
    })
  }
}

function applyOutcomeToMistake(
  mistakesByQuestion: Map<string, MistakeEntry>,
  removedMistakeIds: Set<string>,
  studySetId: string,
  questionId: string,
  status: GradeStatus,
  score: number,
  at: number,
  userAnswer?: string | string[],
  fallbackLastAnswer?: string | string[],
) {
  const mId = mistakeId(studySetId, questionId)
  const entry = mistakesByQuestion.get(questionId)
  if (status === 'wrong' || status === 'partial') {
    removedMistakeIds.delete(mId)
    mistakesByQuestion.set(questionId, {
      id: mId,
      studySetId,
      questionId,
      wrongCount: (entry?.wrongCount ?? 0) + 1,
      firstWrongAt: entry?.firstWrongAt ?? at,
      lastWrongAt: at,
      lastAnswer: userAnswer ?? entry?.lastAnswer ?? fallbackLastAnswer ?? '',
      lastStatus: status,
      lastScore: score,
      reason: entry?.reason,
      note: entry?.note ?? '',
      correctStreak: 0,
      resolved: false,
      ...(entry?.answerCorrected ? { answerCorrected: false } : {}),
      ...(entry?.variantAttempts ? { variantAttempts: entry.variantAttempts } : {}),
      ...(entry?.variantPassed ? { variantPassed: entry.variantPassed } : {}),
      ...(entry?.lastVariantAt ? { lastVariantAt: entry.lastVariantAt } : {}),
    })
  } else if (status === 'correct' && entry && !entry.resolved) {
    const streak = entry.correctStreak + 1
    const done = streak >= RESOLVE_STREAK
    mistakesByQuestion.set(questionId, {
      ...entry,
      correctStreak: streak,
      resolved: done,
      resolvedAt: done ? at : undefined,
      lastStatus: status,
      lastScore: score,
      ...(entry.answerCorrected && done ? { answerCorrected: false } : {}),
    })
  }
}

type AttemptNode = {
  attemptKey: string
  attemptId?: string
  questionId: string
  contentVersion: number
  at: number
  updatedAt: number
  eventId: string
  status: GradeStatus
  score: number
  userAnswer?: string | string[]
  derivedFrom?: string
  originKind?: QuestionOriginKind
  deferred?: boolean
  hintsUsed?: number
  codeTested?: boolean
  isLegacy?: boolean
  scoreProtected?: boolean
}

type TimelineAction =
  | { kind: 'attempt'; at: number; orderKey: string; node: AttemptNode }
  | { kind: 'mistake_meta'; at: number; orderKey: string; questionId: string; payload: MistakeMetaEventPayload }
  | { kind: 'correction_mark'; at: number; orderKey: string; questionId: string; lastStatus: GradeStatus; lastScore: number; userAnswer?: string | string[] }

function buildSyntheticGraded(question: ParsedQuestion, node: AttemptNode): GradedQuestion {
  return {
    question: { ...question, sourceType: question.type },
    userAnswer: node.userAnswer ?? '',
    expectedAnswer: question.answer,
    score: node.score,
    status: node.status,
    detail: '',
    ...(node.hintsUsed ? { hintsUsed: node.hintsUsed } : {}),
    ...(node.codeTested ? {
      codeResult: {
        verdict: node.status === 'correct' ? 'accepted' : 'wrong_answer',
        passed: node.status === 'correct' ? 1 : 0,
        total: 1,
        durationMs: 0,
        cases: [],
      },
    } : {}),
  }
}

function applyCorrectionToQuestion(base: ParsedQuestion, answer: string, explanation?: string): ParsedQuestion {
  const next: ParsedQuestion = { ...clone(base), answer }
  if (base.answer.trim() !== answer.trim()) {
    const hasStructuredLanguageBlanks = (base.type === 'passage_cloze' && !base.options?.length)
      || (base.type === 'vocabulary' && Boolean(base.blankAnswers?.length))
    if (base.type === 'blank' || hasStructuredLanguageBlanks) {
      const rebuilt = resolveBlankAnswers({ ...next, type: 'blank', answer, blankAnswers: undefined })
      if (rebuilt.length) next.blankAnswers = rebuilt
      else delete next.blankAnswers
    } else if (next.blankAnswers) {
      delete next.blankAnswers
    }
  }
  if (explanation !== undefined) {
    if (explanation) next.explanation = explanation
    else delete next.explanation
  }
  return next
}

/**
 * Pure deterministic reducer: given all learning events for one bank (in any order,
 * possibly with duplicates) plus an immutable legacy baseline (captured once before
 * event tracking began), produces converged reviewStats, mistakes, removedMistakeIds,
 * knowledgeStats, and question-level corrections.
 */
export function reduceLearningEvents(
  studySetId: string,
  rawEvents: readonly LearningEvent[],
  options: {
    /** Immutable pre-event baseline for banks that had learning history before S2-1. */
    baseline?: LegacyBaselinePayload
    /** Current projections used ONLY for preserving local-only fields like `followUp`. */
    currentReviewStats?: readonly QuestionReviewStat[]
    currentMistakes?: readonly MistakeEntry[]
    questions?: readonly ParsedQuestion[]
  } = {},
): ReducedLearningState {
  const events = sortEventsChronologically(rawEvents.filter((ev) => ev.studySetId === studySetId))
  const baselineStatsByQ = new Map((options.baseline?.reviewStats ?? []).map((s) => [s.questionId, s]))
  const baselineMistakesByQ = new Map((options.baseline?.mistakes ?? []).map((m) => [m.questionId, m]))
  const baselineKnowledgeById = new Map((options.baseline?.knowledgeStats ?? []).map((k) => [k.knowledgeId, k]))
  const currentStatsByQ = new Map((options.currentReviewStats ?? []).map((s) => [s.questionId, s]))
  const currentMistakesByQ = new Map((options.currentMistakes ?? []).map((m) => [m.questionId, m]))
  const questionById = new Map((options.questions ?? []).map((q) => [q.id, q]))

  // Pass 1: Build resolved attempt nodes (seeding legacy attempts when present, binding
  // self_assess to its attemptId, and applying correction regrades cleanly) and collect
  // knowledge ratings + corrections.
  const attemptNodes: AttemptNode[] = []
  const attemptByKey = new Map<string, AttemptNode>()
  const lastAttemptByQ = new Map<string, AttemptNode>()
  const questionsWithLegacyAttemptNodes = new Set<string>()
  const unmatchedRegradesByQ = new Map<string, Map<string, { status: GradeStatus; score: number; scoreProtected?: boolean; at: number }>>()
  const metaEvents: { at: number; orderKey: string; questionId: string; payload: MistakeMetaEventPayload }[] = []
  const correctionMarks: { at: number; orderKey: string; questionId: string }[] = []
  const corrections = new Map<string, AppliedCorrection>()
  const knowledgeById = new Map<string, KnowledgeStat>()
  const touchedQuestions = new Set<string>()
  const touchedKnowledge = new Set<string>()

  const resolveVariantParent = (questionId: string, originKind?: QuestionOriginKind, derivedFrom?: string) => {
    const meta = questionById.get(questionId)
    const ok = originKind ?? meta?.originKind
    const df = derivedFrom ?? (ok === 'source_variant' ? meta?.derivedFrom : undefined)
    return ok === 'source_variant' && df && df !== questionId ? df : undefined
  }

  for (const [legacyIdx, legacy] of [...(options.baseline?.legacyAttempts ?? [])].entries()) {
    const attemptKey = `${legacy.attemptId}::${legacy.questionId}`
    if (attemptByKey.has(attemptKey)) continue
    const parentId = resolveVariantParent(legacy.questionId, legacy.originKind, legacy.derivedFrom)
    const node: AttemptNode = {
      attemptKey,
      attemptId: legacy.attemptId,
      questionId: legacy.questionId,
      contentVersion: 0,
      at: legacy.at,
      updatedAt: legacy.at,
      eventId: `legacy_${String(legacyIdx).padStart(6, '0')}_${legacy.attemptId}_${legacy.questionId}`,
      status: legacy.status,
      score: legacy.score,
      userAnswer: legacy.userAnswer,
      derivedFrom: parentId,
      originKind: parentId ? 'source_variant' : legacy.originKind,
      deferred: legacy.deferred,
      hintsUsed: legacy.hintsUsed,
      codeTested: legacy.codeTested,
      isLegacy: true,
    }
    attemptNodes.push(node)
    attemptByKey.set(attemptKey, node)
    lastAttemptByQ.set(legacy.questionId, node)
    questionsWithLegacyAttemptNodes.add(legacy.questionId)
  }

  for (const ev of events) {
    if (ev.kind === 'recall_rating') {
      const p = ev.payload as RecallRatingEventPayload
      const kid = p.knowledgeId || ev.questionId
      touchedKnowledge.add(kid)
      const prev = knowledgeById.get(kid) ?? (baselineKnowledgeById.has(kid) ? clone(baselineKnowledgeById.get(kid)!) : undefined)
      const next = scheduleRecall(
        prev,
        p.rating,
        { id: `${studySetId}::${kid}`, studySetId, knowledgeId: kid },
        ev.at,
      )
      knowledgeById.set(kid, next)
      continue
    }

    if (ev.kind === 'attempt') {
      const p = ev.payload as AttemptEventPayload
      touchedQuestions.add(ev.questionId)
      const parentId = resolveVariantParent(ev.questionId, p.originKind, p.derivedFrom)
      if (parentId) touchedQuestions.add(parentId)
      const attemptKey = p.attemptId ? `${p.attemptId}::${ev.questionId}` : ev.eventId
      const existingNode = attemptByKey.get(attemptKey)
      if (existingNode) {
        existingNode.status = p.status
        existingNode.score = p.score
        existingNode.updatedAt = Math.max(existingNode.updatedAt, ev.at)
        if (p.userAnswer !== undefined) existingNode.userAnswer = p.userAnswer
      } else {
        const node: AttemptNode = {
          attemptKey,
          attemptId: p.attemptId,
          questionId: ev.questionId,
          contentVersion: ev.contentVersion,
          at: ev.at,
          updatedAt: ev.at,
          eventId: ev.eventId,
          status: p.status,
          score: p.score,
          userAnswer: p.userAnswer,
          derivedFrom: parentId,
          originKind: parentId ? 'source_variant' : p.originKind,
          deferred: p.deferred,
          hintsUsed: p.hintsUsed,
          codeTested: p.codeTested,
        }
        attemptNodes.push(node)
        attemptByKey.set(attemptKey, node)
        lastAttemptByQ.set(ev.questionId, node)
      }
      continue
    }

    if (ev.kind === 'self_assess') {
      const p = ev.payload as SelfAssessEventPayload
      touchedQuestions.add(ev.questionId)
      const parentId = resolveVariantParent(ev.questionId, p.originKind, p.derivedFrom)
      if (parentId) touchedQuestions.add(parentId)
      const target = p.attemptId
        ? attemptByKey.get(`${p.attemptId}::${ev.questionId}`)
        : lastAttemptByQ.get(ev.questionId)
      if (target) {
        target.status = p.status
        target.score = p.score
        target.deferred = p.status === 'review' ? true : undefined
        target.updatedAt = Math.max(target.updatedAt, ev.at)
      } else {
        const attemptKey = p.attemptId ? `${p.attemptId}::${ev.questionId}` : ev.eventId
        const node: AttemptNode = {
          attemptKey,
          attemptId: p.attemptId,
          questionId: ev.questionId,
          contentVersion: ev.contentVersion,
          at: ev.at,
          updatedAt: ev.at,
          eventId: ev.eventId,
          status: p.status,
          score: p.score,
          derivedFrom: parentId,
          originKind: parentId ? 'source_variant' : p.originKind,
          deferred: p.status === 'review' ? true : undefined,
        }
        attemptNodes.push(node)
        attemptByKey.set(attemptKey, node)
        lastAttemptByQ.set(ev.questionId, node)
      }
      continue
    }

    if (ev.kind === 'mistake_meta') {
      touchedQuestions.add(ev.questionId)
      metaEvents.push({
        at: ev.at,
        orderKey: ev.eventId,
        questionId: ev.questionId,
        payload: ev.payload as MistakeMetaEventPayload,
      })
      continue
    }

    if (ev.kind === 'correction') {
      const p = ev.payload as CorrectionEventPayload
      touchedQuestions.add(ev.questionId)
      const parentId = resolveVariantParent(ev.questionId)
      if (parentId) touchedQuestions.add(parentId)
      const prevCorr = corrections.get(ev.questionId)
      if (
        !prevCorr
        || ev.contentVersion > prevCorr.contentVersion
        || (ev.contentVersion === prevCorr.contentVersion && ev.at >= prevCorr.at)
      ) {
        const mergedExplanation = p.explanation !== undefined ? p.explanation : prevCorr?.explanation
        corrections.set(ev.questionId, {
          answer: p.answer,
          ...(mergedExplanation !== undefined ? { explanation: mergedExplanation } : {}),
          contentVersion: ev.contentVersion,
          at: ev.at,
        })
      }

      const explicitByAttemptId = new Map((p.regradedAttempts ?? []).map((item) => [item.attemptId, item]))
      const matchedExplicitIds = new Set<string>()
      const baseQuestion = questionById.get(ev.questionId)
      const answerDidChange = p.answerChanged !== false
      // Build an immutable pre-correction question snapshot independent of whether studySet.questions
      // has already been updated by an earlier reconciliation pass.
      const priorAnswerSnapshot = answerDidChange
        ? (prevCorr?.answer && prevCorr.answer.trim() !== p.answer.trim() ? prevCorr.answer : '\0__prior_answer__')
        : p.answer
      const priorQuestionSnapshot = baseQuestion ? { ...clone(baseQuestion), answer: priorAnswerSnapshot } : undefined
      const correctedQuestion = priorQuestionSnapshot ? applyCorrectionToQuestion(priorQuestionSnapshot, p.answer, p.explanation) : undefined
      let sawScoreProtected = Boolean(p.answerCorrected)

      for (const node of attemptNodes) {
        if (node.questionId !== ev.questionId) continue
        const explicit = node.attemptId ? explicitByAttemptId.get(node.attemptId) : undefined
        if (explicit) {
          matchedExplicitIds.add(node.attemptId!)
          node.status = explicit.status
          node.score = explicit.score
          node.contentVersion = Math.max(node.contentVersion, ev.contentVersion)
          node.updatedAt = Math.max(node.updatedAt, ev.at)
          node.scoreProtected = explicit.scoreProtected
          if (explicit.scoreProtected) sawScoreProtected = true
        } else if (
          answerDidChange
          && priorQuestionSnapshot
          && correctedQuestion
          && node.userAnswer !== undefined
          && node.at <= ev.at
          && node.contentVersion < ev.contentVersion
        ) {
          const { result: regraded, mistakeAction } = regradeWithScoreProtection(
            buildSyntheticGraded(priorQuestionSnapshot, node),
            correctedQuestion,
            ev.at,
          )
          node.status = regraded.status
          node.score = regraded.score
          node.contentVersion = ev.contentVersion
          node.updatedAt = Math.max(node.updatedAt, ev.at)
          if (mistakeAction === 'mark_corrected_review') {
            node.scoreProtected = true
            sawScoreProtected = true
          }
        }
      }

      // Fallback when a legacy baseline lacked legacyAttempts: record unmatched regrade outcomes
      // so baseline reviewStats/mistakes still reflect the corrected grade.
      for (const [attemptId, entry] of explicitByAttemptId) {
        if (matchedExplicitIds.has(attemptId)) continue
        let bucket = unmatchedRegradesByQ.get(ev.questionId)
        if (!bucket) {
          bucket = new Map()
          unmatchedRegradesByQ.set(ev.questionId, bucket)
        }
        bucket.set(attemptId, {
          status: entry.status,
          score: entry.score,
          scoreProtected: entry.scoreProtected,
          at: ev.at,
        })
        if (entry.scoreProtected) sawScoreProtected = true
      }

      if (sawScoreProtected) {
        correctionMarks.push({ at: ev.at, orderKey: ev.eventId, questionId: ev.questionId })
      }
    }
  }

  // Pass 2: Seed projections from IMMUTABLE baseline for all touched questions.
  const statsByQ = new Map<string, QuestionReviewStat>()
  const mistakesByQ = new Map<string, MistakeEntry>()
  const removedMistakeIds = new Set<string>()
  const legacyMistakeMetaByQ = new Map<string, Pick<MistakeEntry, 'reason' | 'note' | 'resolved' | 'resolvedAt'>>()
  const legacyRemovedMistakeQ = new Set<string>()
  const metaTouchedFieldsByQ = new Map<string, { reason?: boolean; note?: boolean }>()

  for (const qId of touchedQuestions) {
    const baseMistake = baselineMistakesByQ.get(qId)
    if (questionsWithLegacyAttemptNodes.has(qId)) {
      if (baseMistake) {
        legacyMistakeMetaByQ.set(qId, {
          reason: baseMistake.reason,
          note: baseMistake.note,
          resolved: baseMistake.resolved,
          resolvedAt: baseMistake.resolvedAt,
        })
      } else if (baselineStatsByQ.has(qId)) {
        // Legacy stats exist for this question, yet it was absent from baseline mistakes:
        // the user removed it from the mistake book prior to event tracking.
        legacyRemovedMistakeQ.add(qId)
      }
      continue
    }
    const baseStat = baselineStatsByQ.get(qId)
    if (baseStat) {
      const seededStat = clone(baseStat)
      const currentFollowUp = currentStatsByQ.get(qId)?.followUp
      if (currentFollowUp) seededStat.followUp = clone(currentFollowUp)
      statsByQ.set(qId, seededStat)
    }
    if (baseMistake) mistakesByQ.set(qId, clone(baseMistake))

    const unmatched = unmatchedRegradesByQ.get(qId)
    if (unmatched?.size && baseStat) {
      const stat = statsByQ.get(qId)!
      for (const regraded of unmatched.values()) {
        if (regraded.status === 'correct') {
          if (stat.wrongCount > 0) {
            stat.wrongCount -= 1
            stat.correctCount += 1
          } else if (stat.reviewCount > 0) {
            stat.reviewCount -= 1
            stat.correctCount += 1
          }
          stat.correctStreak = Math.max(1, stat.correctStreak + 1)
          stat.lastStatus = 'correct'
          stat.lastScore = regraded.score
          stat.updatedAt = Math.max(stat.updatedAt, regraded.at)
          const existingM = mistakesByQ.get(qId)
          if (existingM) {
            const nextWrong = Math.max(0, existingM.wrongCount - 1)
            if (nextWrong === 0) {
              if (existingM.reason || existingM.note.trim()) {
                mistakesByQ.set(qId, {
                  ...existingM,
                  wrongCount: 0,
                  lastStatus: 'correct',
                  lastScore: regraded.score,
                  resolved: true,
                  resolvedAt: regraded.at,
                  answerCorrected: false,
                })
              } else {
                mistakesByQ.delete(qId)
              }
            } else {
              mistakesByQ.set(qId, { ...existingM, wrongCount: nextWrong, lastStatus: 'correct', lastScore: regraded.score })
            }
          }
        } else if (regraded.status === 'partial' || regraded.status === 'review') {
          if (stat.wrongCount > 0) {
            stat.wrongCount -= 1
            stat.reviewCount += 1
          }
          stat.lastStatus = regraded.status
          stat.lastScore = Math.max(stat.lastScore, regraded.score)
          stat.updatedAt = Math.max(stat.updatedAt, regraded.at)
        }
      }
    }
  }

  // Replay attemptNodes for touched questions AND legacy variants whose parent question is touched.
  const activeAttemptNodes = attemptNodes.filter(
    (node) => touchedQuestions.has(node.questionId)
      || (node.originKind === 'source_variant' && Boolean(node.derivedFrom) && touchedQuestions.has(node.derivedFrom!)),
  )

  // Build sorted timeline of resolved attempts + mistake_meta + score-protected correction markers.
  const timeline: TimelineAction[] = [
    ...activeAttemptNodes.map<TimelineAction>((node) => ({ kind: 'attempt', at: node.at, orderKey: node.eventId, node })),
    ...metaEvents.map<TimelineAction>((m) => ({ kind: 'mistake_meta', ...m })),
    ...correctionMarks.map<TimelineAction>((c) => {
      const latest = [...activeAttemptNodes].reverse().find((n) => n.questionId === c.questionId)
      return {
        kind: 'correction_mark',
        at: c.at,
        orderKey: c.orderKey,
        questionId: c.questionId,
        lastStatus: latest?.status ?? statsByQ.get(c.questionId)?.lastStatus ?? 'correct',
        lastScore: latest?.score ?? statsByQ.get(c.questionId)?.lastScore ?? 1,
        userAnswer: latest?.userAnswer,
      }
    }),
  ].sort((a, b) => (a.at - b.at) || a.orderKey.localeCompare(b.orderKey))

  for (const action of timeline) {
    if (action.kind === 'attempt') {
      const node = action.node
      if (node.originKind === 'source_variant' && node.derivedFrom && node.derivedFrom !== node.questionId && touchedQuestions.has(node.derivedFrom)) {
        applyVariantToParentMistake(mistakesByQ, node.derivedFrom, node.status, node.at)
      }
      if (!touchedQuestions.has(node.questionId)) continue
      const prev = statsByQ.get(node.questionId)
      const isCorrect = node.status === 'correct'
      const isReview = node.status === 'partial' || node.status === 'review'
      const isWrong = node.status === 'wrong'
      const followUp = currentStatsByQ.get(node.questionId)?.followUp ?? prev?.followUp
      statsByQ.set(node.questionId, {
        ...(followUp ? { followUp: clone(followUp) } : {}),
        id: reviewStatId(studySetId, node.questionId),
        studySetId,
        questionId: node.questionId,
        attempts: (prev?.attempts ?? 0) + 1,
        correctCount: (prev?.correctCount ?? 0) + (isCorrect ? 1 : 0),
        reviewCount: (prev?.reviewCount ?? 0) + (isReview ? 1 : 0),
        wrongCount: (prev?.wrongCount ?? 0) + (isWrong ? 1 : 0),
        correctStreak: isCorrect ? (prev?.correctStreak ?? 0) + 1 : 0,
        lastStatus: node.status,
        lastScore: node.score,
        ...(node.deferred ? { deferred: true } : {}),
        lastAttemptAt: node.at,
        updatedAt: Math.max(prev?.updatedAt ?? 0, node.updatedAt),
      })

      if (!(node.isLegacy && legacyRemovedMistakeQ.has(node.questionId))) {
        applyOutcomeToMistake(
          mistakesByQ,
          removedMistakeIds,
          studySetId,
          node.questionId,
          node.status,
          node.score,
          node.at,
          node.userAnswer,
          currentMistakesByQ.get(node.questionId)?.lastAnswer,
        )
      }
      // Re-attach pre-event legacy note/reason/manual-resolution independently of regraded contentVersion.
      const legacyMeta = legacyMistakeMetaByQ.get(node.questionId)
      if (legacyMeta && node.isLegacy) {
        const created = mistakesByQ.get(node.questionId)
        if (created) {
          if (legacyMeta.reason && !created.reason) created.reason = legacyMeta.reason
          if (legacyMeta.note && !created.note) created.note = legacyMeta.note
          if (legacyMeta.resolved && (legacyMeta.resolvedAt ?? 0) >= node.at) {
            created.resolved = true
            created.resolvedAt = legacyMeta.resolvedAt
          }
        }
      }
    } else if (action.kind === 'mistake_meta') {
      const p = action.payload
      const mId = mistakeId(studySetId, action.questionId)
      if (p.removed === true) {
        mistakesByQ.delete(action.questionId)
        removedMistakeIds.add(mId)
        continue
      }
      removedMistakeIds.delete(mId)
      const existingEntry = mistakesByQ.get(action.questionId)
      const base: MistakeEntry = existingEntry ?? {
        id: mId,
        studySetId,
        questionId: action.questionId,
        wrongCount: 0,
        firstWrongAt: action.at,
        lastWrongAt: action.at,
        lastAnswer: currentMistakesByQ.get(action.questionId)?.lastAnswer ?? '',
        lastStatus: 'correct',
        lastScore: 1,
        note: '',
        correctStreak: 0,
        resolved: true,
        resolvedAt: action.at,
      }
      const next: MistakeEntry = { ...base }
      const touchedFields = metaTouchedFieldsByQ.get(action.questionId) ?? {}
      if ('reason' in p) {
        next.reason = p.reason ?? undefined
        touchedFields.reason = true
      }
      if ('note' in p && typeof p.note === 'string') {
        next.note = p.note
        touchedFields.note = true
      }
      metaTouchedFieldsByQ.set(action.questionId, touchedFields)
      if ('resolved' in p && typeof p.resolved === 'boolean') {
        next.resolved = p.resolved
        next.resolvedAt = p.resolved ? action.at : undefined
        next.correctStreak = 0
      }
      mistakesByQ.set(action.questionId, next)
    } else if (action.kind === 'correction_mark') {
      const mId = mistakeId(studySetId, action.questionId)
      removedMistakeIds.delete(mId)
      const existingEntry = mistakesByQ.get(action.questionId)
      mistakesByQ.set(action.questionId, existingEntry
        ? { ...existingEntry, resolved: false, resolvedAt: undefined, answerCorrected: true }
        : {
          id: mId,
          studySetId,
          questionId: action.questionId,
          wrongCount: 0,
          firstWrongAt: action.at,
          lastWrongAt: action.at,
          lastAnswer: action.userAnswer ?? currentMistakesByQ.get(action.questionId)?.lastAnswer ?? '',
          lastStatus: action.lastStatus,
          lastScore: action.lastScore,
          note: '',
          correctStreak: 0,
          resolved: false,
          answerCorrected: true,
        })
    }
  }

  // Preserve pre-event annotated mistakes (note/reason) as resolved even when a correction upgrades
  // all wrong attempts to correct, unless explicitly removed or explicitly cleared via mistake_meta.
  for (const [qId, legacyMeta] of legacyMistakeMetaByQ) {
    const mId = mistakeId(studySetId, qId)
    if (removedMistakeIds.has(mId)) continue
    const touched = metaTouchedFieldsByQ.get(qId)
    const effectiveReason = touched?.reason ? undefined : legacyMeta.reason
    const effectiveNote = touched?.note ? '' : legacyMeta.note
    if (!effectiveReason && !effectiveNote.trim()) continue
    const existingEntry = mistakesByQ.get(qId)
    if (existingEntry) {
      if (effectiveReason && !existingEntry.reason) existingEntry.reason = effectiveReason
      if (effectiveNote && !existingEntry.note) existingEntry.note = effectiveNote
    } else {
      const baseMistake = baselineMistakesByQ.get(qId)
      const stat = statsByQ.get(qId)
      mistakesByQ.set(qId, {
        ...(baseMistake ? clone(baseMistake) : {
          id: mId,
          studySetId,
          questionId: qId,
          firstWrongAt: stat?.lastAttemptAt ?? 0,
          lastWrongAt: stat?.lastAttemptAt ?? 0,
          lastAnswer: '',
        }),
        wrongCount: 0,
        lastStatus: stat?.lastStatus ?? 'correct',
        lastScore: stat?.lastScore ?? 1,
        reason: effectiveReason,
        note: effectiveNote,
        correctStreak: 0,
        resolved: true,
        resolvedAt: stat?.updatedAt ?? legacyMeta.resolvedAt ?? baseMistake?.lastWrongAt ?? 0,
        answerCorrected: false,
      })
    }
  }

  // If a question was touched by correction/attempt and has NO active mistake entry (e.g. a correction
  // turned its only wrong attempt into correct, and no note/reason exists), remove any stale mistake row!
  for (const qId of touchedQuestions) {
    if (!mistakesByQ.has(qId)) {
      removedMistakeIds.add(mistakeId(studySetId, qId))
    }
  }

  return {
    reviewStats: [...statsByQ.values()],
    mistakes: [...mistakesByQ.values()],
    removedMistakeIds: [...removedMistakeIds],
    knowledgeStats: [...knowledgeById.values()],
    corrections,
  }
}

function extractLegacyAttempts(
  attempts: readonly Attempt[],
  cutoffByQ?: ReadonlyMap<string, number>,
): LegacyAttemptRecord[] {
  const out: LegacyAttemptRecord[] = []
  for (const attempt of [...attempts].sort((a, b) => a.createdAt - b.createdAt)) {
    for (const res of attempt.results) {
      if (isUnansweredResult(res) || isAnswerUnverified(res.question)) continue
      const cutoff = cutoffByQ?.get(res.question.id)
      if (cutoff !== undefined && attempt.createdAt >= cutoff) continue
      out.push({
        attemptId: attempt.id,
        questionId: res.question.id,
        at: attempt.createdAt,
        status: res.status,
        score: res.score,
        userAnswer: sanitizeUserAnswer(res.userAnswer),
        ...(isAttachedVariant(res.question) && res.question.derivedFrom
          ? { derivedFrom: res.question.derivedFrom, originKind: 'source_variant' as const }
          : {}),
        ...(res.status === 'review' && res.detail === '保留为待复习' ? { deferred: true } : {}),
        ...(res.hintsUsed ? { hintsUsed: res.hintsUsed } : {}),
        ...(res.codeResult && res.question.programming?.tests.length ? { codeTested: true } : {}),
      })
    }
  }
  return out
}

/**
 * Snapshot pre-S2-1 local projections once into an immutable baseline record BEFORE
 * the first post-S2-1 mutation runs on a bank. No-op once captured.
 */
export async function ensureLegacyBaseline(studySetId: string): Promise<void> {
  const db = await getDb()
  const tx = db.transaction(['learningEvents', 'attempts', 'reviewStats', 'mistakes', 'knowledgeStats'], 'readwrite')
  try {
    const baseId = baselineEventId(studySetId)
    const eventsStore = tx.objectStore('learningEvents')
    const existingBaseline = await eventsStore.get(baseId)
    if (existingBaseline) {
      await tx.done
      return
    }
    const existingEvents = await eventsStore.index('studySetId').getAll(studySetId)
    if (existingEvents.some((ev) => !isBaselineEvent(ev))) {
      await tx.done
      return
    }
    const [attempts, reviewStats, mistakes, knowledgeStats] = await Promise.all([
      tx.objectStore('attempts').index('studySetId').getAll(studySetId),
      tx.objectStore('reviewStats').index('studySetId').getAll(studySetId),
      tx.objectStore('mistakes').index('studySetId').getAll(studySetId),
      tx.objectStore('knowledgeStats').index('studySetId').getAll(studySetId),
    ])
    const baselineEvent: LearningEvent = {
      eventId: baseId,
      studySetId,
      questionId: '__baseline__',
      contentVersion: 1,
      kind: 'baseline',
      at: 0,
      synced: 1,
      payload: {
        reviewStats: clone(reviewStats),
        mistakes: clone(mistakes),
        knowledgeStats: clone(knowledgeStats),
        legacyAttempts: extractLegacyAttempts(attempts),
      },
    }
    await eventsStore.put(baselineEvent)
    await tx.done
  } catch (error) {
    try { tx.abort() } catch { /* Already aborted or closed. */ }
    await tx.done.catch(() => {})
    throw error
  }
}

export async function putLearningEvents(events: readonly LearningEvent[]): Promise<void> {
  if (!events.length) return
  const db = await getDb()
  const tx = db.transaction('learningEvents', 'readwrite')
  await Promise.all([
    tx.done,
    ...events.map((event) => tx.store.put(clone(event))),
  ])
}

export async function listLearningEvents(studySetId: string): Promise<LearningEvent[]> {
  const db = await getDb()
  return (await db.getAllFromIndex('learningEvents', 'studySetId', studySetId)).filter((ev) => !isBaselineEvent(ev))
}

export async function listUnsyncedLearningEvents(): Promise<LearningEvent[]> {
  const db = await getDb()
  return (await db.getAllFromIndex('learningEvents', 'synced', 0)).filter((ev) => !isBaselineEvent(ev))
}

async function markLearningEventsState(eventIds: readonly string[], state: 1 | 2): Promise<void> {
  if (!eventIds.length) return
  const db = await getDb()
  const tx = db.transaction('learningEvents', 'readwrite')
  for (const eventId of eventIds) {
    const existing = await tx.store.get(eventId)
    if (existing && existing.synced !== state) await tx.store.put({ ...existing, synced: state })
  }
  await tx.done
}

function cursorStorageKey(): string {
  return studyStorageKey('learning-event-cursor')
}

function pendingBanksStorageKey(): string {
  return studyStorageKey('learning-event-pending-banks')
}

export function readLearningEventCursor(): number {
  try {
    const raw = localStorage.getItem(cursorStorageKey())
    const parsed = raw ? Number.parseInt(raw, 10) : 0
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
  } catch {
    return 0
  }
}

export function writeLearningEventCursor(cursor: number): void {
  if (!Number.isSafeInteger(cursor) || cursor < 0) return
  try {
    localStorage.setItem(cursorStorageKey(), String(cursor))
  } catch { /* ignore storage quota errors */ }
}

function readPendingReconcileBanks(): Set<string> {
  try {
    const raw = localStorage.getItem(pendingBanksStorageKey())
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

function writePendingReconcileBanks(bankIds: ReadonlySet<string>): void {
  try {
    if (!bankIds.size) localStorage.removeItem(pendingBanksStorageKey())
    else localStorage.setItem(pendingBanksStorageKey(), JSON.stringify([...bankIds]))
  } catch { /* ignore storage quota errors */ }
}

function wireEventPayload(event: LearningEvent) {
  return {
    eventId: event.eventId,
    studySetId: event.studySetId,
    questionId: event.questionId,
    contentVersion: event.contentVersion,
    kind: event.kind,
    at: event.at,
    payload: event.payload,
  }
}

async function requestEvents(
  method: 'GET' | 'POST',
  signal: AbortSignal,
  query = '',
  body?: string,
) {
  const scope = getStudyScope()
  checkAccount(scope)
  const url = frameSeekBase() + EVENT_ENDPOINT + query
  const res = await fetch(url, {
    method,
    body,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    headers: {
      ...studyRequestHeaders(),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
  checkAccount(scope)
  if (!res.ok) {
    const detail = (await res.json().catch(() => null))?.detail
    throw new LearningEventHttpError(res.status, typeof detail === 'string' ? detail : '同步学习记录失败，请稍后重试。')
  }
  return res.json()
}

function isPermanentSingleEventRejection(error: unknown): boolean {
  if (!(error instanceof LearningEventHttpError)) return false
  if (error.status === 422) return true
  if (error.status === 413 && !error.message.includes('空间已满')) return true
  return false
}

function computePreEventBaseline(
  events: readonly LearningEvent[],
  existingAttempts: readonly Attempt[],
  existingStats: readonly QuestionReviewStat[],
  existingMistakes: readonly MistakeEntry[],
  existingKnowledge: readonly KnowledgeStat[],
): LegacyBaselinePayload {
  const earliestQAt = new Map<string, number>()
  const earliestKAt = new Map<string, number>()
  for (const ev of sortEventsChronologically(events)) {
    if (ev.kind === 'recall_rating') {
      const kid = (ev.payload as RecallRatingEventPayload).knowledgeId || ev.questionId
      if (!earliestKAt.has(kid)) earliestKAt.set(kid, ev.at)
    } else {
      if (!earliestQAt.has(ev.questionId)) earliestQAt.set(ev.questionId, ev.at)
    }
  }
  return {
    reviewStats: clone(existingStats.filter((s) => {
      const first = earliestQAt.get(s.questionId)
      return first === undefined || s.lastAttemptAt < first
    })),
    mistakes: clone(existingMistakes.filter((m) => {
      const first = earliestQAt.get(m.questionId)
      return first === undefined || m.firstWrongAt < first
    })),
    knowledgeStats: clone(existingKnowledge.filter((k) => {
      const first = earliestKAt.get(k.knowledgeId)
      return first === undefined || k.lastReviewedAt < first
    })),
    legacyAttempts: extractLegacyAttempts(existingAttempts, earliestQAt),
  }
}

/**
 * Atomically read studySet, immutable baseline, learningEvents, and projections in ONE
 * readwrite IndexedDB transaction, compute the deterministic reduction, and commit.
 */
export async function reconcileStudySetFromEvents(studySetId: string): Promise<{ updated: boolean; studySetUpdated: boolean }> {
  const db = await getDb()
  const tx = db.transaction(['studySets', 'learningEvents', 'attempts', 'reviewStats', 'mistakes', 'knowledgeStats'], 'readwrite')
  let studySetUpdated = false
  try {
    const setsStore = tx.objectStore('studySets')
    const eventsStore = tx.objectStore('learningEvents')
    const attemptsStore = tx.objectStore('attempts')
    const statsStore = tx.objectStore('reviewStats')
    const mistakesStore = tx.objectStore('mistakes')
    const knowledgeStore = tx.objectStore('knowledgeStats')

    const [latestSet, allRecords, existingAttempts, existingStats, existingMistakes, existingKnowledge] = await Promise.all([
      setsStore.get(studySetId),
      eventsStore.index('studySetId').getAll(studySetId),
      attemptsStore.index('studySetId').getAll(studySetId),
      statsStore.index('studySetId').getAll(studySetId),
      mistakesStore.index('studySetId').getAll(studySetId),
      knowledgeStore.index('studySetId').getAll(studySetId),
    ])

    const events = allRecords.filter((ev) => !isBaselineEvent(ev))
    if (!latestSet || !events.length) {
      await tx.done
      return { updated: false, studySetUpdated: false }
    }

    const baseId = baselineEventId(studySetId)
    let baselineRecord = allRecords.find((ev) => ev.eventId === baseId)
    let baselinePayload: LegacyBaselinePayload
    if (baselineRecord && baselineRecord.kind === 'baseline') {
      baselinePayload = baselineRecord.payload as LegacyBaselinePayload
    } else {
      baselinePayload = computePreEventBaseline(events, existingAttempts, existingStats, existingMistakes, existingKnowledge)
      baselineRecord = {
        eventId: baseId,
        studySetId,
        questionId: '__baseline__',
        contentVersion: 1,
        kind: 'baseline',
        at: 0,
        synced: 1,
        payload: baselinePayload,
      }
      await eventsStore.put(baselineRecord)
    }

    const reduced = reduceLearningEvents(studySetId, events, {
      baseline: baselinePayload,
      currentReviewStats: existingStats,
      currentMistakes: existingMistakes,
      questions: latestSet.questions,
    })

    if (reduced.corrections.size) {
      for (const question of latestSet.questions) {
        const corr = reduced.corrections.get(question.id)
        if (!corr) continue
        const curVer = question.contentVersion ?? 1
        const curAt = question.manualOverride?.confirmedAt ?? 0
        if (corr.contentVersion > curVer || (corr.contentVersion === curVer && corr.at > curAt)) {
          const answerChanged = question.answer.trim() !== corr.answer.trim()
          question.answer = corr.answer
          if (answerChanged) {
            const hasStructuredLanguageBlanks = (question.type === 'passage_cloze' && !question.options?.length)
              || (question.type === 'vocabulary' && Boolean(question.blankAnswers?.length))
            if (question.type === 'blank' || hasStructuredLanguageBlanks) {
              const rebuilt = resolveBlankAnswers({
                ...question,
                type: 'blank',
                answer: corr.answer,
                blankAnswers: undefined,
              })
              if (rebuilt.length) question.blankAnswers = rebuilt
              else delete question.blankAnswers
            } else if (question.blankAnswers) {
              delete question.blankAnswers
            }
          }
          if (corr.explanation !== undefined) {
            if (corr.explanation) {
              question.explanation = corr.explanation
              question.explanationEdited = true
            } else {
              delete question.explanation
              delete question.explanationEdited
            }
          }
          question.contentVersion = corr.contentVersion
          question.manualOverride = {
            answer: corr.answer,
            contentVersion: corr.contentVersion,
            confirmedAt: corr.at,
            ...(corr.explanation ? { explanation: corr.explanation } : {}),
          }
          question.answerNeedsReview = undefined
          question.answerSource = 'source'
          question.verification = {
            ...(question.verification ?? { status: 'verified' }),
            status: 'verified',
            manuallyConfirmed: true,
            issues: [],
          }
          studySetUpdated = true
        }
      }
      if (studySetUpdated) await setsStore.put(clone(latestSet))
    }

    await Promise.all([
      ...reduced.reviewStats.map((stat) => statsStore.put(clone(stat))),
      ...reduced.mistakes.map((entry) => mistakesStore.put(clone(entry))),
      ...reduced.removedMistakeIds.map((id) => mistakesStore.delete(id)),
      ...reduced.knowledgeStats.map((stat) => knowledgeStore.put(clone(stat))),
      tx.done,
    ])
    return { updated: true, studySetUpdated }
  } catch (error) {
    try { tx.abort() } catch { /* Already aborted or closed. */ }
    await tx.done.catch(() => {})
    throw error
  }
}

let inFlightSync: Promise<{ updatedBankIds: string[]; studySetUpdatedIds: string[]; pushed: number; pulled: number }> | null = null
let pendingTimer: ReturnType<typeof setTimeout> | null = null
let syncListener: ((studySetIds: string[], studySetUpdatedIds: string[]) => void) | null = null

export function setLearningEventSyncListener(
  listener: ((studySetIds: string[], studySetUpdatedIds: string[]) => void) | null,
) {
  syncListener = listener
}

async function storeRemoteEvents(events: readonly LearningEvent[]): Promise<Set<string>> {
  const newBanks = new Set<string>()
  if (!events.length) return newBanks
  const db = await getDb()
  const tx = db.transaction('learningEvents', 'readwrite')
  for (const event of events) {
    if (isBaselineEvent(event)) continue
    const existing = await tx.store.get(event.eventId)
    if (!existing) newBanks.add(event.studySetId)
    await tx.store.put(clone({ ...event, synced: 1 as const }))
  }
  await tx.done
  return newBanks
}

async function pushEventBatchWithQuarantine(
  batch: readonly LearningEvent[],
  signal: AbortSignal,
  scope: string | undefined,
): Promise<number> {
  try {
    const body = JSON.stringify({ events: batch.map(wireEventPayload) })
    await requestEvents('POST', signal, '', body)
    checkAccount(scope)
    await markLearningEventsState(batch.map((ev) => ev.eventId), 1)
    return batch.length
  } catch (error) {
    if (signal.aborted || !isPermanentSingleEventRejection(error)) throw error
    if (batch.length === 1) {
      // Permanently invalid/oversized single event: quarantine so it never blocks future syncs.
      await markLearningEventsState([batch[0].eventId], 2)
      return 0
    }
    // Isolate bad event(s) by sending individually so valid events in the batch still upload.
    let pushed = 0
    for (const item of batch) {
      if (signal.aborted) break
      pushed += await pushEventBatchWithQuarantine([item], signal, scope)
    }
    return pushed
  }
}

async function drainPendingReconciliations(
  localIds: ReadonlySet<string>,
  signal: AbortSignal,
  updatedBankIds: Set<string>,
  studySetUpdatedIds: Set<string>,
): Promise<void> {
  const pending = readPendingReconcileBanks()
  if (!pending.size) return
  for (const bankId of [...pending]) {
    if (signal.aborted) break
    if (!localIds.has(bankId)) {
      pending.delete(bankId)
      continue
    }
    const result = await reconcileStudySetFromEvents(bankId)
    pending.delete(bankId)
    writePendingReconcileBanks(pending)
    if (result.updated) updatedBankIds.add(bankId)
    if (result.studySetUpdated) studySetUpdatedIds.add(bankId)
  }
  writePendingReconcileBanks(pending)
}

async function runSyncAccountLearningEvents(
  signal: AbortSignal,
  options: {
    linkedBankIds?: Iterable<string>
    backfillBankId?: string
    reconcileBankId?: string
  } = {},
): Promise<{ updatedBankIds: string[]; studySetUpdatedIds: string[]; pushed: number; pulled: number }> {
  if (!accountBanksEnabled() || signal.aborted) {
    return { updatedBankIds: [], studySetUpdatedIds: [], pushed: 0, pulled: 0 }
  }
  const scope = getStudyScope()
  checkAccount(scope)

  const localSets: StudySet[] = await listStudySets()
  const localIds = new Set(localSets.map((s) => s.id))
  const linkedIds = new Set<string>(options.linkedBankIds ?? [])
  for (const set of localSets) {
    if (set.bankSync) linkedIds.add(set.id)
  }

  const updatedBankIds = new Set<string>()
  const studySetUpdatedIds = new Set<string>()

  // 0. Recover any pending reconciliations left over from an earlier interrupted pull,
  // plus any explicitly replaced bank so archive refreshes never undo stored corrections.
  if (options.reconcileBankId && localIds.has(options.reconcileBankId)) {
    const pending = readPendingReconcileBanks()
    pending.add(options.reconcileBankId)
    writePendingReconcileBanks(pending)
  }
  await drainPendingReconciliations(localIds, signal, updatedBankIds, studySetUpdatedIds)

  // 1. Push unsynced events belonging to linked account banks (isolating permanently rejected items).
  let pushed = 0
  const unsynced = (await listUnsyncedLearningEvents())
    .filter((ev) => linkedIds.has(ev.studySetId))
    .sort((a, b) => (a.at - b.at) || a.eventId.localeCompare(b.eventId))

  for (let start = 0; start < unsynced.length; start += PUSH_BATCH_SIZE) {
    if (signal.aborted) break
    const batch = unsynced.slice(start, start + PUSH_BATCH_SIZE)
    try {
      pushed += await pushEventBatchWithQuarantine(batch, signal, scope)
    } catch (error) {
      // Auth/account/abort errors stop immediately; server quota (413) still lets pulls proceed.
      if (signal.aborted || !(error instanceof LearningEventHttpError) || error.status === 401 || error.status === 403) {
        throw error
      }
      break
    }
  }

  // 2. Optional targeted backfill for a freshly downloaded bank (recovers history before cursor).
  let pulled = 0
  const addPending = (bankIds: Iterable<string>) => {
    const pending = readPendingReconcileBanks()
    let changed = false
    for (const id of bankIds) {
      if (localIds.has(id) && !pending.has(id)) {
        pending.add(id)
        changed = true
      }
    }
    if (changed) writePendingReconcileBanks(pending)
  }

  if (options.backfillBankId && !signal.aborted) {
    let since = 0
    for (let page = 0; page < MAX_PULL_PAGES && !signal.aborted; page++) {
      const data = await requestEvents(
        'GET',
        signal,
        `?since=${since}&limit=${PULL_PAGE_LIMIT}&study_set_id=${encodeURIComponent(options.backfillBankId)}`,
      )
      checkAccount(scope)
      const items = Array.isArray(data?.items) ? (data.items as LearningEvent[]) : []
      if (items.length) {
        await storeRemoteEvents(items)
        pulled += items.length
      }
      const nextCursor = typeof data?.nextCursor === 'number' ? data.nextCursor : since
      if (!data?.hasMore || nextCursor <= since) break
      since = nextCursor
    }
    addPending([options.backfillBankId])
    await drainPendingReconciliations(localIds, signal, updatedBankIds, studySetUpdatedIds)
  }

  // 3. Incremental pull: persist pending banks & reconcile EACH page BEFORE advancing cursor.
  let cursor = readLearningEventCursor()
  for (let page = 0; page < MAX_PULL_PAGES && !signal.aborted; page++) {
    const data = await requestEvents('GET', signal, `?since=${cursor}&limit=${PULL_PAGE_LIMIT}`)
    checkAccount(scope)
    const items = Array.isArray(data?.items) ? (data.items as LearningEvent[]) : []
    if (items.length) {
      const newBanks = await storeRemoteEvents(items)
      pulled += items.length
      addPending(newBanks)
      await drainPendingReconciliations(localIds, signal, updatedBankIds, studySetUpdatedIds)
    }
    const nextCursor = typeof data?.nextCursor === 'number' ? data.nextCursor : cursor
    if (nextCursor > cursor) {
      cursor = nextCursor
      writeLearningEventCursor(cursor)
    }
    if (!data?.hasMore || !items.length) break
  }

  const updatedList = [...updatedBankIds]
  const setUpdatedList = [...studySetUpdatedIds]
  if (updatedList.length && syncListener) {
    syncListener(updatedList, setUpdatedList)
  }
  return { updatedBankIds: updatedList, studySetUpdatedIds: setUpdatedList, pushed, pulled }
}

/**
 * Push unsynced local events for linked account banks, pull incremental remote events,
 * and deterministically reconcile any locally stored banks that received remote updates.
 */
export async function syncAccountLearningEvents(
  signal: AbortSignal,
  options: {
    linkedBankIds?: Iterable<string>
    backfillBankId?: string
    reconcileBankId?: string
  } = {},
): Promise<{ updatedBankIds: string[]; studySetUpdatedIds: string[]; pushed: number; pulled: number }> {
  if (!accountBanksEnabled() || signal.aborted) {
    return { updatedBankIds: [], studySetUpdatedIds: [], pushed: 0, pulled: 0 }
  }
  if (inFlightSync) {
    await inFlightSync.catch(() => {})
    if (signal.aborted) return { updatedBankIds: [], studySetUpdatedIds: [], pushed: 0, pulled: 0 }
  }
  const task = runSyncAccountLearningEvents(signal, options)
  inFlightSync = task
  try {
    return await task
  } finally {
    if (inFlightSync === task) inFlightSync = null
  }
}

export function scheduleLearningEventSync(delayMs = SYNC_DEBOUNCE_MS): void {
  if (!accountBanksEnabled()) return
  if (pendingTimer !== null) clearTimeout(pendingTimer)
  pendingTimer = setTimeout(() => {
    pendingTimer = null
    const controller = new AbortController()
    void syncAccountLearningEvents(controller.signal).catch(() => {})
  }, delayMs)
}

export async function recordLocalLearningEvents(
  events: readonly Omit<LearningEvent, 'eventId' | 'synced' | 'seq'>[],
): Promise<LearningEvent[]> {
  if (!events.length) return []
  const stamped: LearningEvent[] = events.map((ev, index) => ({
    ...sanitizeEventForQueue(ev),
    eventId: createLearningEventId('ev', index, ev.at),
    synced: 0,
  }))
  await putLearningEvents(stamped)
  scheduleLearningEventSync()
  return stamped
}
