import type { QuizQuestion } from '../../types'
import { isMathQuestionType, mathResponse } from '../questions/mathResponse'
import { isVisualOnlyQuestion } from '../questions/visualQuestion'

export const REVIEW_LIMIT = 12_000

// Pydantic counts Unicode code points. Never split a surrogate pair while checking or sending.
export function exceedsReviewLimit(text: string) {
  return text.length > REVIEW_LIMIT && Array.from(text).length > REVIEW_LIMIT
}

export function answerTooLong(question: QuizQuestion, value?: string | string[]) {
  if (!value || question.type === 'code') return false
  if (isMathQuestionType(question.type) || isVisualOnlyQuestion(question) || (question.type === 'short' && Array.isArray(value))) {
    return exceedsReviewLimit(mathResponse(value, isMathQuestionType(question.type) ? question.type : 'proof')[1])
  }
  return exceedsReviewLimit(Array.isArray(value) ? value.join('\n') : value)
}
