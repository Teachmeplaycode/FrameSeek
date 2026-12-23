import type { GradedQuestion } from '../../types'
import { isManualAssessment, usesRuleBasedScore } from '../grading/grader'
import { isCodeReferenceOnly } from '../questions/codeStatement'
import { inspectBlankAnswer } from '../questions/blankAnswers'
import { isVisualOnlyQuestion } from '../questions/visualQuestion'
import { hasMathAnswer, isMathQuestionType } from '../questions/mathResponse'

function hasReviewableAnswer(result: GradedQuestion): boolean {
  const { question, userAnswer } = result
  if (isCodeReferenceOnly(question) || inspectBlankAnswer(question)?.warning) return false
  if (isMathQuestionType(question.type)) return hasMathAnswer(question.type, userAnswer)
  if (isVisualOnlyQuestion(question)) return hasMathAnswer('proof', userAnswer)
  return Array.isArray(userAnswer) ? userAnswer.some((item) => item.trim()) : Boolean(userAnswer.trim())
}

/** Whether a graded result is eligible for on-demand AI commentary/grading. */
export function canRequestLanguageReview(result: GradedQuestion): boolean {
  return !result.languageReview && !result.codeReview && !isManualAssessment(result) && hasReviewableAnswer(result)
}

/**
 * Whether a result needs automatic AI grading via `/api/language/review`.
 * Rule-scored objective questions (choice/true-false/exact blanks) grade instantaneously and reuse
 * persisted bank explanations (`question.explanation`) rather than calling the subjective grader.
 */
export function needsLanguageReview(result: GradedQuestion): boolean {
  if (!canRequestLanguageReview(result)) return false
  if (usesRuleBasedScore(result)) return false
  return true
}

// Navigation and scoring use the predicates above. Load image preparation,
// answer serialization and the review cache only when a review is requested.
export const requestLanguageReview: typeof import('./languageReviewRequest').requestLanguageReview = async (...args) => {
  if (!hasReviewableAnswer(args[0])) throw new Error('本题没有可判的作答')
  const service = await import('./languageReviewRequest')
  return service.requestLanguageReview(...args)
}
