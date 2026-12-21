import type {
  AttemptEventPayload,
  CorrectionEventPayload,
  GradeStatus,
  KnowledgeStat,
  LearningEvent,
  MistakeEntry,
  MistakeMetaEventPayload,
  ParsedQuestion,
  QuestionReviewStat,
  RecallRatingEventPayload,
  SelfAssessEventPayload,
  StudySet,
} from '../../types'
import { frameSeekBase } from '../recallApi'
import { accountBanksEnabled, getStudyScope, studyRequestHeaders, studyStorageKey } from '../studyIdentity'
import { scheduleRecall } from '../knowledge/recall'
import { RESOLVE_STREAK, mistakeId } from '../mistakes/mistakeBook'
import { resolveBlankAnswers } from '../questions/blankAnswers'
import { checkAccount } from './accountBanks'
import {
  createKnowledgeStatId,
  getDb,
  getStoredStudySet,
  listKnowledgeStats,
  listMistakes,
  listReviewStats,
  listStudySets,
} from './indexedDb'

const PUSH_BATCH_SIZE = 200
const PULL_PAGE_LIMIT = 200
const MAX_PULL_PAGES = 50
const EVENT_ENDPOINT = '/api/study/learning-events'
const SYNC_DEBOUNCE_MS = 1200

export type AppliedCorrection = {
  answer: string
  explanation?: string
  contentVersion: number
  at: number
}

export type ReducedLearningState = {
  reviewStats: QuestionReviewStat[]
  mistakes: MistakeEntry[]
  knowledgeStats: KnowledgeStat[]
  corrections: Map<string, AppliedCorrection>
}

export function createLearningEventId(prefix = 'ev'): string {
  const bytes = new Uint8Array(8)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${prefix}_${Date.now().toString(36)}_${hex}`
}

function reviewStatId(studySetId: string, questionId: string): string {
  return `${studySetId}::${questionId}`
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function sortEventsChronologically(events: readonly LearningEvent[]): LearningEvent[] {
  const deduped = new Map<string, LearningEvent>()
  for (const event of events) {
    if (!event?.eventId) continue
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
  studySetId: string,
  questionId: string,
  status: GradeStatus,
  score: number,
  at: number,
  fallbackLastAnswer?: string | string[],
) {
  const entry = mistakesByQuestion.get(questionId)
  if (status === 'wrong' || status === 'partial') {
    mistakesByQuestion.set(questionId, {
      id: mistakeId(studySetId, questionId),
      studySetId,
      questionId,
      wrongCount: (entry?.wrongCount ?? 0) + 1,
      firstWrongAt: entry?.firstWrongAt ?? at,
      lastWrongAt: at,
      lastAnswer: entry?.lastAnswer ?? fallbackLastAnswer ?? '',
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

/**
 * Pure deterministic reducer: given all learning events for one bank (in any order,
 * possibly with duplicates) plus optional existing local projections, produces the
 * converged reviewStats, mistakes, knowledgeStats, and question-level corrections.
 *
 * Pre-existing local records created strictly before the earliest tracked event for
 * an entity are preserved as legacy baselines; once events cover an entity from its
 * start, replay is 100% order-independent and converges identically across devices.
 */
export function reduceLearningEvents(
  studySetId: string,
  rawEvents: readonly LearningEvent[],
  existing: {
    reviewStats?: readonly QuestionReviewStat[]
    mistakes?: readonly MistakeEntry[]
    knowledgeStats?: readonly KnowledgeStat[]
    questions?: readonly Pick<ParsedQuestion, 'id' | 'derivedFrom' | 'originKind'>[]
  } = {},
): ReducedLearningState {
  const events = sortEventsChronologically(rawEvents.filter((ev) => ev.studySetId === studySetId))
  const existingStatsByQ = new Map((existing.reviewStats ?? []).map((s) => [s.questionId, s]))
  const existingMistakesByQ = new Map((existing.mistakes ?? []).map((m) => [m.questionId, m]))
  const existingKnowledgeById = new Map((existing.knowledgeStats ?? []).map((k) => [k.knowledgeId, k]))
  const questionMetaById = new Map((existing.questions ?? []).map((q) => [q.id, q]))

  const earliestQuestionEventAt = new Map<string, number>()
  const earliestKnowledgeEventAt = new Map<string, number>()
  const touchedQuestions = new Set<string>()
  const touchedKnowledge = new Set<string>()

  for (const ev of events) {
    if (ev.kind === 'recall_rating') {
      const payload = ev.payload as RecallRatingEventPayload
      const kid = payload.knowledgeId || ev.questionId
      touchedKnowledge.add(kid)
      if (!earliestKnowledgeEventAt.has(kid)) earliestKnowledgeEventAt.set(kid, ev.at)
      continue
    }
    if (ev.kind === 'attempt' || ev.kind === 'self_assess' || ev.kind === 'mistake_meta') {
      touchedQuestions.add(ev.questionId)
      if (!earliestQuestionEventAt.has(ev.questionId)) earliestQuestionEventAt.set(ev.questionId, ev.at)
      if (ev.kind === 'attempt' || ev.kind === 'self_assess') {
        const p = ev.payload as AttemptEventPayload | SelfAssessEventPayload
        const meta = questionMetaById.get(ev.questionId)
        const originKind = p.originKind ?? meta?.originKind
        const derivedFrom = p.derivedFrom ?? (originKind === 'source_variant' ? meta?.derivedFrom : undefined)
        if (originKind === 'source_variant' && derivedFrom && derivedFrom !== ev.questionId) {
          touchedQuestions.add(derivedFrom)
          if (!earliestQuestionEventAt.has(derivedFrom)) earliestQuestionEventAt.set(derivedFrom, ev.at)
        }
      }
    }
  }

  const statsByQ = new Map<string, QuestionReviewStat>()
  const mistakesByQ = new Map<string, MistakeEntry>()
  const knowledgeById = new Map<string, KnowledgeStat>()
  const corrections = new Map<string, AppliedCorrection>()

  // Seed legacy pre-event baselines ONLY if local state strictly predates the first tracked event.
  for (const qId of touchedQuestions) {
    const firstAt = earliestQuestionEventAt.get(qId) ?? Infinity
    const oldStat = existingStatsByQ.get(qId)
    if (oldStat && oldStat.lastAttemptAt < firstAt) {
      statsByQ.set(qId, clone(oldStat))
    }
    const oldMistake = existingMistakesByQ.get(qId)
    if (oldMistake && oldMistake.firstWrongAt < firstAt) {
      mistakesByQ.set(qId, clone(oldMistake))
    }
  }
  for (const kid of touchedKnowledge) {
    const firstAt = earliestKnowledgeEventAt.get(kid) ?? Infinity
    const oldK = existingKnowledgeById.get(kid)
    if (oldK && oldK.lastReviewedAt < firstAt) {
      knowledgeById.set(kid, clone(oldK))
    }
  }

  for (const ev of events) {
    if (ev.kind === 'attempt') {
      const p = ev.payload as AttemptEventPayload
      const prev = statsByQ.get(ev.questionId)
      const isCorrect = p.status === 'correct'
      const isReview = p.status === 'partial' || p.status === 'review'
      const isWrong = p.status === 'wrong'
      const followUp = prev?.followUp ?? existingStatsByQ.get(ev.questionId)?.followUp
      statsByQ.set(ev.questionId, {
        ...(followUp ? { followUp: clone(followUp) } : {}),
        id: reviewStatId(studySetId, ev.questionId),
        studySetId,
        questionId: ev.questionId,
        attempts: (prev?.attempts ?? 0) + 1,
        correctCount: (prev?.correctCount ?? 0) + (isCorrect ? 1 : 0),
        reviewCount: (prev?.reviewCount ?? 0) + (isReview ? 1 : 0),
        wrongCount: (prev?.wrongCount ?? 0) + (isWrong ? 1 : 0),
        correctStreak: isCorrect ? (prev?.correctStreak ?? 0) + 1 : 0,
        lastStatus: p.status,
        lastScore: p.score,
        ...(p.deferred ? { deferred: true } : {}),
        lastAttemptAt: ev.at,
        updatedAt: ev.at,
      })

      const meta = questionMetaById.get(ev.questionId)
      const originKind = p.originKind ?? meta?.originKind
      const derivedFrom = p.derivedFrom ?? (originKind === 'source_variant' ? meta?.derivedFrom : undefined)
      if (originKind === 'source_variant' && derivedFrom && derivedFrom !== ev.questionId) {
        applyVariantToParentMistake(mistakesByQ, derivedFrom, p.status, ev.at)
      }
      applyOutcomeToMistake(
        mistakesByQ,
        studySetId,
        ev.questionId,
        p.status,
        p.score,
        ev.at,
        existingMistakesByQ.get(ev.questionId)?.lastAnswer,
      )
    } else if (ev.kind === 'self_assess') {
      const p = ev.payload as SelfAssessEventPayload
      const prev = statsByQ.get(ev.questionId)
      const followUp = prev?.followUp ?? existingStatsByQ.get(ev.questionId)?.followUp
      if (prev) {
        const prevStatus = prev.lastStatus
        const next: QuestionReviewStat = {
          ...prev,
          ...(followUp ? { followUp: clone(followUp) } : {}),
          correctCount: Math.max(0, prev.correctCount + Number(p.status === 'correct') - Number(prevStatus === 'correct')),
          wrongCount: Math.max(0, prev.wrongCount + Number(p.status === 'wrong') - Number(prevStatus === 'wrong')),
          reviewCount: Math.max(
            0,
            prev.reviewCount
              + Number(p.status === 'review' || p.status === 'partial')
              - Number(prevStatus === 'review' || prevStatus === 'partial'),
          ),
          correctStreak: p.status === 'correct' ? Math.max(1, prev.correctStreak) : 0,
          lastStatus: p.status,
          lastScore: p.score,
          deferred: p.status === 'review' ? true : undefined,
          updatedAt: Math.max(prev.updatedAt, ev.at),
        }
        statsByQ.set(ev.questionId, next)
      } else {
        const isCorrect = p.status === 'correct'
        const isReview = p.status === 'partial' || p.status === 'review'
        const isWrong = p.status === 'wrong'
        statsByQ.set(ev.questionId, {
          ...(followUp ? { followUp: clone(followUp) } : {}),
          id: reviewStatId(studySetId, ev.questionId),
          studySetId,
          questionId: ev.questionId,
          attempts: 1,
          correctCount: isCorrect ? 1 : 0,
          reviewCount: isReview ? 1 : 0,
          wrongCount: isWrong ? 1 : 0,
          correctStreak: isCorrect ? 1 : 0,
          lastStatus: p.status,
          lastScore: p.score,
          ...(p.status === 'review' ? { deferred: true } : {}),
          lastAttemptAt: ev.at,
          updatedAt: ev.at,
        })
      }

      const meta = questionMetaById.get(ev.questionId)
      const originKind = p.originKind ?? meta?.originKind
      const derivedFrom = p.derivedFrom ?? (originKind === 'source_variant' ? meta?.derivedFrom : undefined)
      if (originKind === 'source_variant' && derivedFrom && derivedFrom !== ev.questionId) {
        applyVariantToParentMistake(mistakesByQ, derivedFrom, p.status, ev.at)
      }
      applyOutcomeToMistake(
        mistakesByQ,
        studySetId,
        ev.questionId,
        p.status,
        p.score,
        ev.at,
        existingMistakesByQ.get(ev.questionId)?.lastAnswer,
      )
    } else if (ev.kind === 'mistake_meta') {
      const p = ev.payload as MistakeMetaEventPayload
      const existingEntry = mistakesByQ.get(ev.questionId)
      const base: MistakeEntry = existingEntry ?? {
        id: mistakeId(studySetId, ev.questionId),
        studySetId,
        questionId: ev.questionId,
        wrongCount: 0,
        firstWrongAt: ev.at,
        lastWrongAt: ev.at,
        lastAnswer: existingMistakesByQ.get(ev.questionId)?.lastAnswer ?? '',
        lastStatus: 'wrong',
        lastScore: 0,
        note: '',
        correctStreak: 0,
        resolved: false,
      }
      const next: MistakeEntry = { ...base }
      if ('reason' in p) next.reason = p.reason ?? undefined
      if ('note' in p && typeof p.note === 'string') next.note = p.note
      if ('resolved' in p && typeof p.resolved === 'boolean') {
        next.resolved = p.resolved
        next.resolvedAt = p.resolved ? ev.at : undefined
        next.correctStreak = 0
      }
      mistakesByQ.set(ev.questionId, next)
    } else if (ev.kind === 'recall_rating') {
      const p = ev.payload as RecallRatingEventPayload
      const kid = p.knowledgeId || ev.questionId
      const prev = knowledgeById.get(kid)
      const next = scheduleRecall(
        prev,
        p.rating,
        { id: createKnowledgeStatId(studySetId, kid), studySetId, knowledgeId: kid },
        ev.at,
      )
      knowledgeById.set(kid, next)
    } else if (ev.kind === 'correction') {
      const p = ev.payload as CorrectionEventPayload
      const prev = corrections.get(ev.questionId)
      if (
        !prev
        || ev.contentVersion > prev.contentVersion
        || (ev.contentVersion === prev.contentVersion && ev.at >= prev.at)
      ) {
        corrections.set(ev.questionId, {
          answer: p.answer,
          ...(p.explanation !== undefined ? { explanation: p.explanation } : {}),
          contentVersion: ev.contentVersion,
          at: ev.at,
        })
      }
    }
  }

  return {
    reviewStats: [...statsByQ.values()],
    mistakes: [...mistakesByQ.values()],
    knowledgeStats: [...knowledgeById.values()],
    corrections,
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
  return db.getAllFromIndex('learningEvents', 'studySetId', studySetId)
}

export async function listUnsyncedLearningEvents(): Promise<LearningEvent[]> {
  const db = await getDb()
  return db.getAllFromIndex('learningEvents', 'synced', 0)
}

async function markLearningEventsSynced(eventIds: readonly string[]): Promise<void> {
  if (!eventIds.length) return
  const db = await getDb()
  const tx = db.transaction('learningEvents', 'readwrite')
  for (const eventId of eventIds) {
    const existing = await tx.store.get(eventId)
    if (existing && existing.synced !== 1) await tx.store.put({ ...existing, synced: 1 })
  }
  await tx.done
}

function cursorStorageKey(): string {
  return studyStorageKey('learning-event-cursor')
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
    throw new Error(typeof detail === 'string' ? detail : '同步学习记录失败，请稍后重试。')
  }
  return res.json()
}

export async function reconcileStudySetFromEvents(studySetId: string): Promise<{ updated: boolean; studySetUpdated: boolean }> {
  const studySet = await getStoredStudySet(studySetId)
  if (!studySet) return { updated: false, studySetUpdated: false }
  const [events, existingStats, existingMistakes, existingKnowledge] = await Promise.all([
    listLearningEvents(studySetId),
    listReviewStats(studySetId),
    listMistakes(studySetId),
    listKnowledgeStats(studySetId),
  ])
  if (!events.length) return { updated: false, studySetUpdated: false }

  const reduced = reduceLearningEvents(studySetId, events, {
    reviewStats: existingStats,
    mistakes: existingMistakes,
    knowledgeStats: existingKnowledge,
    questions: studySet.questions,
  })

  const db = await getDb()
  const tx = db.transaction(['studySets', 'reviewStats', 'mistakes', 'knowledgeStats'], 'readwrite')
  let studySetUpdated = false
  try {
    const latestSet = await tx.objectStore('studySets').get(studySetId)
    if (!latestSet) {
      await tx.done
      return { updated: false, studySetUpdated: false }
    }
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
      if (studySetUpdated) await tx.objectStore('studySets').put(clone(latestSet))
    }
    await Promise.all([
      ...reduced.reviewStats.map((stat) => tx.objectStore('reviewStats').put(clone(stat))),
      ...reduced.mistakes.map((entry) => tx.objectStore('mistakes').put(clone(entry))),
      ...reduced.knowledgeStats.map((stat) => tx.objectStore('knowledgeStats').put(clone(stat))),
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
    const existing = await tx.store.get(event.eventId)
    if (!existing) newBanks.add(event.studySetId)
    await tx.store.put(clone({ ...event, synced: 1 as const }))
  }
  await tx.done
  return newBanks
}

async function runSyncAccountLearningEvents(
  signal: AbortSignal,
  options: {
    linkedBankIds?: Iterable<string>
    backfillBankId?: string
  } = {},
): Promise<{ updatedBankIds: string[]; studySetUpdatedIds: string[]; pushed: number; pulled: number }> {
  if (!accountBanksEnabled() || signal.aborted) {
    return { updatedBankIds: [], studySetUpdatedIds: [], pushed: 0, pulled: 0 }
  }
  const scope = getStudyScope()
  checkAccount(scope)

  const localSets: StudySet[] = await listStudySets()
  const linkedIds = new Set<string>(options.linkedBankIds ?? [])
  for (const set of localSets) {
    if (set.bankSync) linkedIds.add(set.id)
  }

  // 1. Push unsynced events belonging to linked account banks.
  let pushed = 0
  const unsynced = (await listUnsyncedLearningEvents())
    .filter((ev) => linkedIds.has(ev.studySetId))
    .sort((a, b) => (a.at - b.at) || a.eventId.localeCompare(b.eventId))

  for (let start = 0; start < unsynced.length; start += PUSH_BATCH_SIZE) {
    if (signal.aborted) break
    const batch = unsynced.slice(start, start + PUSH_BATCH_SIZE)
    const body = JSON.stringify({ events: batch.map(wireEventPayload) })
    await requestEvents('POST', signal, '', body)
    checkAccount(scope)
    await markLearningEventsSynced(batch.map((ev) => ev.eventId))
    pushed += batch.length
  }

  // 2. Optional targeted backfill for a freshly downloaded bank (recovers history before cursor).
  const affectedBanks = new Set<string>()
  let pulled = 0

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
        const newBanks = await storeRemoteEvents(items)
        pulled += items.length
        for (const bankId of newBanks) affectedBanks.add(bankId)
      }
      const nextCursor = typeof data?.nextCursor === 'number' ? data.nextCursor : since
      if (!data?.hasMore || nextCursor <= since) break
      since = nextCursor
    }
    affectedBanks.add(options.backfillBankId)
  }

  // 3. Incremental pull from saved cursor.
  let cursor = readLearningEventCursor()
  for (let page = 0; page < MAX_PULL_PAGES && !signal.aborted; page++) {
    const data = await requestEvents('GET', signal, `?since=${cursor}&limit=${PULL_PAGE_LIMIT}`)
    checkAccount(scope)
    const items = Array.isArray(data?.items) ? (data.items as LearningEvent[]) : []
    if (items.length) {
      const newBanks = await storeRemoteEvents(items)
      pulled += items.length
      for (const bankId of newBanks) affectedBanks.add(bankId)
    }
    const nextCursor = typeof data?.nextCursor === 'number' ? data.nextCursor : cursor
    if (nextCursor > cursor) {
      cursor = nextCursor
      writeLearningEventCursor(cursor)
    }
    if (!data?.hasMore || !items.length) break
  }

  // 4. Deterministically reconcile locally stored banks that received new remote events (or backfill).
  const localIds = new Set(localSets.map((s) => s.id))
  const updatedBankIds: string[] = []
  const studySetUpdatedIds: string[] = []
  for (const bankId of affectedBanks) {
    if (signal.aborted || !localIds.has(bankId)) continue
    const result = await reconcileStudySetFromEvents(bankId)
    if (result.updated) updatedBankIds.push(bankId)
    if (result.studySetUpdated) studySetUpdatedIds.push(bankId)
  }

  if (updatedBankIds.length && syncListener) {
    syncListener(updatedBankIds, studySetUpdatedIds)
  }
  return { updatedBankIds, studySetUpdatedIds, pushed, pulled }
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
  const stamped: LearningEvent[] = events.map((ev) => ({
    ...ev,
    eventId: createLearningEventId('ev'),
    synced: 0,
  }))
  await putLearningEvents(stamped)
  scheduleLearningEventSync()
  return stamped
}
