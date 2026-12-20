import type { ParsedQuestion } from '../../types'
import { normalizeAnswer } from '../grading/normalize'
import { isChoiceQuestion } from './visualQuestion'

export function isMultipleChoice(question: ParsedQuestion) {
  return isChoiceQuestion(question) && !orderedChoice(question) && /^[a-h]{2,}$/.test(normalizeAnswer(question.answer))
}

const circled = /[①-⑳]/g
export const orderedChoiceWarning = '分空选择的题干与标答未能逐空对应，请按圈号顺序核对每空的选项。'

/** The numbered key is the source of truth. Never flatten it into a set of letters. */
export function orderedChoice(question: ParsedQuestion) {
  if (question.type !== 'choice') return
  const markers = question.stem.match(circled) ?? []
  const answer = question.answer.trim()
  // Circled statements in ordinary multiple-choice questions are not answer slots.
  if (!/[①-⑳]/.test(answer)) {
    const slots = question.stem.match(/[①-⑳](?=\s*(?:[_＿，；。、,.!?！？;）)]|$))/g)
    if (markers.length < 2 || slots?.length !== markers.length) return
  }
  const pairs = answer.replace(/[。.]$/, '').split(/(?=[①-⑳])/)
  const labels = pairs.map(part => part.match(/^[①-⑳]\s*[:：]?\s*([A-HＡ-Ｈ])[\s,，;；、]*$/i)?.[1]
    .normalize('NFKC').toUpperCase() ?? '')
  const options = question.options.map(option => option.label.trim().toUpperCase())
  const valid = markers.length >= 2 && pairs.length === markers.length &&
    markers.every((marker, i) => marker.charCodeAt(0) === '①'.charCodeAt(0) + i && pairs[i][0] === marker &&
      options.includes(labels[i])) &&
    options.length >= 2 && options.length <= 8 &&
    options.every((_, i) => options.includes('ABCDEFGH'[i]) && question.options[i].text.trim())
  return { markers, labels: valid ? labels : undefined }
}

export function inspectOrderedChoice<T extends ParsedQuestion>(question: T): T {
  const ordered = orderedChoice(question)
  if (!ordered || ordered.labels) return question
  return { ...question, answerNeedsReview: true, warnings: [...new Set([orderedChoiceWarning, ...question.warnings])] }
}

export function orderedAnswerText(markers: string[], value: string | string[] | undefined) {
  if (typeof value === 'string' && value.trim()) return value
  return markers.map((marker, index) => marker + (value?.[index] || '未作答')).join('；')
}
