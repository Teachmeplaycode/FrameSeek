import type { ParsedQuestion } from '../../types'
import { inspectBlankAnswer, withBlankReview } from '../questions/blankAnswers'
import { normalizeAnswer } from '../grading/normalize'
import { inspectOrderedChoice, orderedChoice } from '../questions/orderedChoice'
import { canConfirmQuestionAnswer, hasCompleteChoiceOptions } from '../questions/questionTypes'
import { isChoiceQuestion } from '../questions/visualQuestion'
import { canSuggestAnswer } from './answerSuggestions'

export function canonicalChoiceKey(answer: string): string {
  if (/[①-⑳]/.test(answer)) return answer
  return [...new Set(normalizeAnswer(answer).toUpperCase())].join('')
}

export function validateIntakeQuestion(question: ParsedQuestion) {
  if (orderedChoice(question)) {
    Object.assign(question, inspectOrderedChoice(question))
    return
  }
  const blank = inspectBlankAnswer(question)
  if (blank?.groups.length) {
    Object.assign(question, withBlankReview(question, blank))
    return
  }
  if (question.optionNeedsReview && question.verification?.status === 'needs_review') return
  const partialLanguageOptions = ['reading', 'passage_cloze'].includes(question.type) && question.options.length === 1
  if (!isChoiceQuestion(question) && !partialLanguageOptions) {
    if (canSuggestAnswer(question)) {
      question.answerSource = 'missing'
      question.answerNeedsReview = true
    }
    return
  }
  const completeOptions = hasCompleteChoiceOptions(question.options)
  if (completeOptions && canConfirmQuestionAnswer(question)) {
    question.answer = canonicalChoiceKey(question.answer)
    return
  }

  const originalAnswer = question.answer.trim()
  const detail = originalAnswer ? `本地读到的答案为「${originalAnswer.slice(0, 60)}」。` : ''
  const warning = !completeOptions
    ? `选择项不完整或重复：${detail}请对照原文核对。`
    : `答案与选项不匹配：${detail || '未读到标准答案。'}请对照原文核对。`
  // A printed key that conflicts with its options is evidence, not a missing answer.
  if (!originalAnswer || question.answerSource !== 'source') {
    question.answer = ''
    question.answerSource = 'missing'
  }
  question.answerNeedsReview = true
  if (!completeOptions) question.optionNeedsReview = true
  question.warnings = [warning, ...question.warnings]
}
