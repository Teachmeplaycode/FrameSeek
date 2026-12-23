import type { QuizQuestion } from '../../types'
import { isVisualOnlyQuestion } from '../questions/visualQuestion'

/** Whether an existing bank question can be dynamically adapted into an interactive generative UI. */
export function canAdaptQuestion(question: QuizQuestion | undefined): boolean {
  if (!question) return false
  if (isVisualOnlyQuestion(question)) return false
  if (question.type === 'code') return false
  if (question.figureAssetIds?.length || question.passage) return false
  if (question.workbench && !question.dynamicAdapted) return false
  const len = question.stem.trim().length
  return len >= 4 && len <= 4000
}

/** Authoritative reference from the original bank question for grading a dynamically adapted answer. */
export function buildAdaptReference(question: QuizQuestion): string {
  const parts = [`原题题干：${question.stem.trim()}`]
  if (question.options?.length) {
    parts.push('原题选项：\n' + question.options.map(o => `${o.label}. ${o.text}`).join('\n'))
  }
  if (question.answer?.trim()) parts.push(`原题参考答案：${question.answer.trim()}`)
  if (question.explanation?.trim()) parts.push(`原题解析：${question.explanation.trim()}`)
  return parts.join('\n\n').slice(0, 8000)
}
