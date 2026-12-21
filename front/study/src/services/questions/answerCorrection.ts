import type { AnswerCorrectionRecord, GradedQuestion, ParsedQuestion, QuizQuestion } from '../../types'
import { gradeQuestion, isUnansweredResult } from '../grading/grader'
import { isVisualOnlyQuestion } from './visualQuestion'
import { orderedChoice } from './orderedChoice'

export function hasActiveManualOverride(question: ParsedQuestion): boolean {
  if (!question.manualOverride) return false
  return question.manualOverride.contentVersion === (question.contentVersion ?? 1)
}

export function isObjectiveCorrectionQuestion(question: ParsedQuestion): boolean {
  if (isVisualOnlyQuestion(question)) return false
  if (question.type === 'choice' || question.type === 'true_false' || question.type === 'blank' || question.type === 'cloze') {
    return true
  }
  return Boolean(orderedChoice(question))
}

export type RegradeOutcome = {
  result: GradedQuestion
  mistakeAction: 'none' | 'recompute' | 'mark_corrected_review'
}

/**
 * Re-grades a previously graded result after a reference-answer correction,
 * enforcing the "score only goes up" (成绩只升不降) user-trust rule:
 * - Objective questions:
 *   - If new score >= previous score (e.g. wrong -> correct): upgrade status/score and recompute mistakes.
 *   - If new score < previous score (e.g. correct -> wrong): preserve score & status (scoreProtected = true),
 *     mark answerCorrected for review without penalizing wrongCount.
 * - Subjective questions:
 *   - Update reference answer, never drop score; if previously unmastered, transition to `review` (待评分).
 */
export function regradeWithScoreProtection(
  existing: GradedQuestion,
  updatedQuestion: ParsedQuestion,
  now = Date.now(),
): RegradeOutcome {
  const previousAnswer = existing.expectedAnswer || existing.question.answer || ''
  const correctedAnswer = updatedQuestion.answer
  const nextQuestion: QuizQuestion = {
    ...existing.question,
    answer: updatedQuestion.answer,
    explanation: updatedQuestion.explanation,
    blankAnswers: updatedQuestion.blankAnswers,
    contentVersion: updatedQuestion.contentVersion ?? existing.question.contentVersion,
    manualOverride: updatedQuestion.manualOverride,
    answerNeedsReview: undefined,
    verification: updatedQuestion.verification ?? existing.question.verification,
  }

  if (isUnansweredResult(existing)) {
    return {
      result: {
        ...existing,
        question: nextQuestion,
        expectedAnswer: correctedAnswer,
      },
      mistakeAction: 'none',
    }
  }

  const baseRecord: AnswerCorrectionRecord = {
    previousAnswer,
    correctedAnswer,
    previousStatus: existing.status,
    previousScore: existing.score,
    correctedAt: now,
  }

  if (isObjectiveCorrectionQuestion(nextQuestion)) {
    const fresh = gradeQuestion(nextQuestion, existing.userAnswer)
    if (fresh.score < existing.score) {
      // Score-only-goes-up protection: never deduct points from an already-submitted round.
      return {
        result: {
          ...existing,
          question: nextQuestion,
          expectedAnswer: fresh.expectedAnswer || correctedAnswer,
          detail: '参考答案已更正（本轮成绩不扣分，已标为建议复查）',
          correction: { ...baseRecord, scoreProtected: true },
        },
        mistakeAction: 'mark_corrected_review',
      }
    }
    const improved = fresh.score > existing.score || (fresh.status === 'correct' && existing.status !== 'correct')
    return {
      result: {
        ...existing,
        question: nextQuestion,
        expectedAnswer: fresh.expectedAnswer || correctedAnswer,
        status: fresh.status,
        score: fresh.score,
        detail: improved ? '参考答案已更正，本题已重新判对' : fresh.detail,
        correction: baseRecord,
      },
      mistakeAction: 'recompute',
    }
  }

  // Subjective / AI-graded questions: never drop score; surface as 待评分 when not already full credit.
  const keepScore = existing.score >= 1 || existing.status === 'correct'
  const clearStaleReview = previousAnswer.trim() !== correctedAnswer.trim()
  return {
    result: {
      ...existing,
      question: nextQuestion,
      expectedAnswer: correctedAnswer,
      ...(clearStaleReview ? { languageReview: undefined } : {}),
      status: keepScore ? existing.status : 'review',
      score: keepScore ? existing.score : existing.score,
      detail: keepScore
        ? '参考答案已更正（本轮成绩不扣分，已标为建议复查）'
        : '参考答案已更正，待重新评分',
      correction: { ...baseRecord, ...(keepScore ? { scoreProtected: true } : {}) },
    },
    mistakeAction: keepScore ? 'mark_corrected_review' : 'recompute',
  }
}
