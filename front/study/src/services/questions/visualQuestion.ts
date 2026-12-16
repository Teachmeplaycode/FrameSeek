import type { ParsedQuestion, QuestionType } from '../../types'
import { isMathQuestionType } from './mathResponse'

type VisualQuestion = Pick<ParsedQuestion, 'type' | 'visual'>

export function isChoiceQuestion(question: Pick<ParsedQuestion, 'type' | 'options'>): boolean {
  return question.type === 'choice' || (['reading', 'passage_cloze'].includes(question.type) && question.options.length >= 2)
}

export function isVisualOnlyQuestion(question: VisualQuestion): boolean {
  return Boolean(question.visual && !question.visual.structured && question.visual.source !== 'synthetic_text' && !isMathQuestionType(question.type))
}

export function visualQuestionStem(pageNumber: number, ordinal: number): string {
  return `第 ${pageNumber} 页框选题 ${ordinal}`
}

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  choice: '选择题',
  true_false: '判断题',
  blank: '填空题',
  short: '简答题',
  code: '编程题',
  calculation: '计算题',
  drawing: '作图题',
  proof: '证明题',
  cloze: '挖空默写',
  reading: '阅读理解',
  writing: '写作',
  passage_cloze: '完形填空',
  translation: '翻译',
  vocabulary: '词汇',
}

export function visualQuestionTypeLabel(question: VisualQuestion): string {
  if (isVisualOnlyQuestion(question)) return '图片题'
  return QUESTION_TYPE_LABELS[question.type]
}
