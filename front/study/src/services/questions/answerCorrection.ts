import type { AnswerCorrectionRecord, GradedQuestion, ParsedQuestion, QuizQuestion } from '../../types'
import { hintPenalty } from '../assist/answerAssist'
import { gradeQuestion, isUnansweredResult } from '../grading/grader'
import { isLanguageObjective } from '../grading/language'
import { isReadingWritingQuestionType } from './questionTypes'
import { isChoiceQuestion, isVisualOnlyQuestion } from './visualQuestion'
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
  if (isReadingWritingQuestionType(question.type)) {
    return isChoiceQuestion(question) || isLanguageObjective(question)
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
  const staleGeneratedCloze = existing.question.type === 'cloze'
    && Boolean(existing.question.cloze)
    && (existing.question.answer || '').trim() !== correctedAnswer.trim()

  const nextQuestion: QuizQuestion = {
    ...existing.question,
    answer: updatedQuestion.answer,
    answerSource: updatedQuestion.answerSource,
    explanation: updatedQuestion.explanation,
    blankAnswers: updatedQuestion.blankAnswers,
    contentVersion: updatedQuestion.contentVersion ?? existing.question.contentVersion,
    manualOverride: updatedQuestion.manualOverride,
    answerNeedsReview: undefined,
    verification: updatedQuestion.verification ?? existing.question.verification,
    ...(staleGeneratedCloze ? { cloze: undefined } : {}),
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
    previousStatus: existing.status === 'review' && existing.correction ? existing.correction.previousStatus : existing.status,
    previousScore: existing.correction ? Math.max(existing.score, existing.correction.previousScore) : existing.score,
    correctedAt: now,
  }

  if (!staleGeneratedCloze && isObjectiveCorrectionQuestion(nextQuestion)) {
    const answerChanged = (existing.question.answer || '').trim() !== correctedAnswer.trim()
    const fresh = gradeQuestion(nextQuestion, existing.userAnswer)
    const hints = existing.hintsUsed ?? 0
    const adjustedScore = hints ? fresh.score * hintPenalty(hints) : fresh.score
    if (adjustedScore + 1e-9 < existing.score) {
      // Score-only-goes-up protection: never deduct points from an already-submitted round.
      return {
        result: {
          ...existing,
          question: nextQuestion,
          expectedAnswer: fresh.expectedAnswer || correctedAnswer,
          ...(answerChanged ? { languageReview: undefined, aiFeedbackOnly: undefined } : {}),
          detail: '参考答案已更正（本轮成绩不扣分，已标为建议复查）',
          correction: { ...baseRecord, scoreProtected: true },
        },
        mistakeAction: 'mark_corrected_review',
      }
    }
    const improved = adjustedScore > existing.score + 1e-9 || (fresh.status === 'correct' && existing.status !== 'correct')
    const baseDetail = improved ? '参考答案已更正，本题已重新判对' : fresh.detail
    const detail = hints && !baseDetail.includes('提示') ? `${baseDetail} · 使用 ${hints} 次提示` : baseDetail
    return {
      result: {
        ...existing,
        question: nextQuestion,
        expectedAnswer: fresh.expectedAnswer || correctedAnswer,
        ...(answerChanged ? { languageReview: undefined, aiFeedbackOnly: undefined } : {}),
        status: fresh.status,
        score: adjustedScore,
        detail,
        correction: baseRecord,
      },
      mistakeAction: 'recompute',
    }
  }

  // Subjective / AI-graded questions: preserve completed grade on explanation-only edits
  // and on test-backed programming verdicts whose test cases did not change;
  // when the reference answer changes, never drop score and surface as 待评分 if not full credit.
  const clearStaleReview = (existing.question.answer || '').trim() !== correctedAnswer.trim()
  const hasTestBackedCodeVerdict = Boolean(existing.codeResult?.total && existing.codeResult.total > 0)
  if (!clearStaleReview || hasTestBackedCodeVerdict) {
    return {
      result: {
        ...existing,
        question: nextQuestion,
        expectedAnswer: correctedAnswer,
      },
      mistakeAction: 'none',
    }
  }
  const keepScore = existing.score >= 1 || existing.status === 'correct'
  return {
    result: {
      ...existing,
      question: nextQuestion,
      expectedAnswer: correctedAnswer,
      languageReview: undefined,
      codeReview: undefined,
      aiFeedbackOnly: undefined,
      status: keepScore ? existing.status : 'review',
      score: existing.score,
      detail: keepScore
        ? '参考答案已更正（本轮成绩不扣分，已标为建议复查）'
        : '参考答案已更正，待重新评分',
      correction: { ...baseRecord, ...(keepScore ? { scoreProtected: true } : {}) },
    },
    mistakeAction: keepScore ? 'mark_corrected_review' : 'recompute',
  }
}
