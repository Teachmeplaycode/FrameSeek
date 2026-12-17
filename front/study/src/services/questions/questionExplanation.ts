import type { ParsedQuestion } from '../../types'
import { explanationComplete } from './choiceReasons'
import { normalizeAnswer } from '../grading/normalize'
import { canConfirmQuestionAnswer } from './questionTypes'
import { isChoiceQuestion } from './visualQuestion'
import { orderedChoice } from './orderedChoice'

export const normalizeQuestionText = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim()

export function explanationQuestionKey(question: ParsedQuestion) {
  const stem = normalizeQuestionText(question.stem).replace(/^\d{1,4}[.、)]\s*/, '').replace(/[.!?。！？]+$/, '')
  return `${question.type}:${stem}`
}

function optionSignature(question: ParsedQuestion) {
  return question.options.map(({ label, text }) =>
    JSON.stringify([normalizeQuestionText(label).toUpperCase(), normalizeQuestionText(text)]),
  ).sort().join('\n')
}

function answerKey(question: ParsedQuestion) {
  if (!isChoiceQuestion(question)) return normalizeQuestionText(question.answer)
  const ordered = orderedChoice(question)
  if (ordered?.labels) return 'ordered:' + ordered.labels.join('')
  return [...new Set(normalizeAnswer(question.answer).toUpperCase())].sort().join('')
}

/** Only adopt an explanation for the same question, evidence, and answer. */
export function applyQuestionExplanation(question: ParsedQuestion, candidate: ParsedQuestion) {
  const explanation = candidate.explanation?.trim()
  if (question.explanationEdited || (candidate.explanationSource === 'ai' && (
    JSON.stringify(question.figureAssetIds ?? []) !== JSON.stringify(candidate.figureAssetIds ?? []) ||
    JSON.stringify(question.visual) !== JSON.stringify(candidate.visual)))) return false
  if (!explanation || !explanationComplete(question, explanation) || explanationComplete(question) || question.ignored || candidate.ignored ||
    question.answerNeedsReview || question.optionNeedsReview || candidate.answerNeedsReview || candidate.optionNeedsReview ||
    explanationQuestionKey(question) !== explanationQuestionKey(candidate) ||
    normalizeQuestionText(question.passage ?? '') !== normalizeQuestionText(candidate.passage ?? '') ||
    !canConfirmQuestionAnswer(question) || !canConfirmQuestionAnswer(candidate) ||
    answerKey(question) !== answerKey(candidate) || optionSignature(question) !== optionSignature(candidate)) return false
  if (candidate.originalExplanation) question.originalExplanation = candidate.originalExplanation
  else if (question.explanation?.trim() && !question.explanationSource) question.originalExplanation = question.explanation
  question.explanation = explanation
  question.explanationSource = candidate.explanationSource
  return true
}
