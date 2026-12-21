import type { GradedQuestion, MistakeEntry, MistakeReason } from '../../types'
import { isUnansweredResult } from '../grading/grader'
import { isAnswerUnverified } from '../questions/verificationState'

/** Consecutive correct answers needed before a mistake counts as mastered. */
export const RESOLVE_STREAK = 2

export const MISTAKE_REASONS: { id: MistakeReason; label: string }[] = [
  { id: 'concept', label: '概念不清' },
  { id: 'memory', label: '记忆模糊' },
  { id: 'reading', label: '审题不清' },
  { id: 'calculation', label: '计算失误' },
  { id: 'careless', label: '粗心' },
]

export function mistakeId(studySetId: string, questionId: string) {
  return `${studySetId}::${questionId}`
}

/**
 * Fold one round of results into the mistake book. Answered wrong or partly right items are added
 * (or reopened); a correct answer advances the streak of an open entry and resolves it at
 * RESOLVE_STREAK. Unanswered, pending-grading, and unverified-answer items never pollute mistakes.
 */
export function applyResults(existing: MistakeEntry[], results: GradedQuestion[], studySetId: string, at = Date.now()) {
  const byQuestion = new Map(existing.map((entry) => [entry.questionId, entry]))
  const changed: MistakeEntry[] = []
  let added = 0
  let resolved = 0
  for (const result of results) {
    if (isUnansweredResult(result) || isAnswerUnverified(result.question)) continue
    const questionId = result.question.id
    const entry = byQuestion.get(questionId)
    if (result.status === 'wrong' || result.status === 'partial') {
      if (!entry || entry.resolved) added += 1
      const next: MistakeEntry = {
        id: mistakeId(studySetId, questionId),
        studySetId,
        questionId,
        wrongCount: (entry?.wrongCount ?? 0) + 1,
        firstWrongAt: entry?.firstWrongAt ?? at,
        lastWrongAt: at,
        lastAnswer: result.userAnswer,
        lastStatus: result.status,
        lastScore: result.score,
        reason: entry?.reason,
        note: entry?.note ?? '',
        correctStreak: 0,
        resolved: false,
      }
      byQuestion.set(questionId, next)
      changed.push(next)
    } else if (result.status === 'correct' && entry && !entry.resolved) {
      const streak = entry.correctStreak + 1
      const done = streak >= RESOLVE_STREAK
      if (done) resolved += 1
      const next = { ...entry, correctStreak: streak, resolved: done, resolvedAt: done ? at : undefined, lastStatus: result.status, lastScore: result.score }
      byQuestion.set(questionId, next)
      changed.push(next)
    }
  }
  return { changed, added, resolved }
}
