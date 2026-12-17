import { isPromptCrop } from '../questions/questionFigureFields'
import type { ImportMode, ParsedQuestion } from '../../types'
import { isCodeReferenceOnly } from '../questions/codeStatement'
import { inspectBlankAnswer } from '../questions/blankAnswers'
import { canConfirmSuggestedAnswer, hasCompleteChoiceOptions, needsReadingPassage } from '../questions/questionTypes'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../questions/visualQuestion'
import { aiRequest } from './aiImporter'

type AnswerSuggestion = { suggestedAnswer: string; answerRepairNote?: string }

export function isDiagramPlaceholder(question: ParsedQuestion) {
  return Boolean(question.figureAssetIds?.length && /^(?:第\s*\d+\s*题\s*)?[（(]?题目见原图[）)]?$/.test(question.stem.trim()))
}

export function canSuggestAnswer(question: ParsedQuestion) {
  if (question.ocrReviewState === 'needs_review' || question.ignored || question.answer.trim() || !question.stem.trim() || isVisualOnlyQuestion(question) || question.type === 'cloze') return false
  // The Word importer may retain an isolated diagram behind a numbered placeholder.
  if (isDiagramPlaceholder(question) || isCodeReferenceOnly(question)) return false
  if (inspectBlankAnswer(question)?.groups.length) return false
  if (isChoiceQuestion(question)) return hasCompleteChoiceOptions(question.options)
  return !question.optionNeedsReview && !question.options.length
}

export function needsAnswerSuggestion(question: ParsedQuestion, origin?: ImportMode) {
  return canSuggestAnswer(question) && (!question.suggestedAnswer?.trim() || !question.answerRepairNote?.trim())
    && !needsReadingPassage(question, origin)
}

export function answerSuggestionInput(question: ParsedQuestion) {
  return {
    id: question.id,
    type: question.type,
    stem: question.stem.trim(),
    options: question.options.map(({ label, text }) => ({ label: label.trim().toUpperCase(), text: text.trim() })),
    ...(question.passage?.trim() ? { passage: question.passage.trim() } : {}),
    ...(question.figureAssetIds?.length || isPromptCrop(question.visual)
      ? { hasQuestionFigure: true } : {}),
  }
}

export function requestAnswerSuggestions(questions: ParsedQuestion[], signal?: AbortSignal) {
  return aiRequest<{ suggestions: Record<string, AnswerSuggestion> }>('/answers/suggest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ questions: questions.map(answerSuggestionInput) }),
    signal,
  })
}

export function applyAnswerSuggestion(question: ParsedQuestion, suggestion?: AnswerSuggestion) {
  const answer = suggestion?.suggestedAnswer?.trim()
  const explanation = suggestion?.answerRepairNote?.trim()
  if (!answer || !explanation || !canSuggestAnswer(question)
    || !canConfirmSuggestedAnswer({ ...question, suggestedAnswer: answer, suggestedOptions: undefined, answerNeedsReview: true })) return false
  if (question.suggestedAnswer?.trim() && question.suggestedAnswer.trim() !== answer) return false
  question.answerNeedsReview = true
  question.suggestedAnswer = answer
  question.suggestedOptions = undefined
  question.answerRepairNote = explanation
  return true
}
