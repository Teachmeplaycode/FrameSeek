import katex from 'katex'
import { withoutFencedCode } from '../parser/markdownFences'
import type { ParsedQuestion } from '../../types'
import { hasStudyMath, studyMathParts } from './mathText'

export function hasPendingWordMath(question: Pick<ParsedQuestion, 'stem' | 'answer' | 'options' | 'explanation'>): boolean {
  return [question.stem, question.answer, question.explanation, ...question.options.map(option => option.text)]
    .some(value => value?.includes('【公式待核对】') && withoutFencedCode(value).includes('【公式待核对】'))
}

export interface FormulaIssue {
  questionId: string
  questionIndex: number
  field: string
  message: string
  source: string
}

function hasUnbalancedDollars(text: string): boolean {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i += 1
      continue
    }
    if (text[i] === '$') {
      if (text[i + 1] === '$') i += 1
      count += 1
    }
  }
  return count % 2 === 1
}

export function validateFormulaText(
  text: string | undefined | null,
  field: string,
  questionId: string,
  questionIndex: number,
  { mathOnly = false, infer = true } = {},
): FormulaIssue[] {
  if (!text || !text.trim()) return []
  const issues: FormulaIssue[] = []
  if (hasUnbalancedDollars(text)) {
    issues.push({
      questionId,
      questionIndex,
      field,
      message: '存在未闭合的 $ 公式定界符',
      source: text.slice(0, 80),
    })
    return issues
  }
  const tokens = studyMathParts(text, mathOnly, infer)
  for (const part of tokens) {
    if (part.type !== 'math') continue
    try {
      katex.renderToString(part.text, {
        displayMode: Boolean(part.display),
        throwOnError: true,
        trust: false,
        strict: 'ignore',
        maxSize: 20,
        maxExpand: 1000,
      })
    } catch (error) {
      issues.push({
        questionId,
        questionIndex,
        field,
        message: error instanceof Error ? error.message.replace(/^KaTeX parse error:\s*/i, '') : '公式语法有误',
        source: part.source.slice(0, 80),
      })
    }
  }
  return issues
}

export function validateQuestionBankFormulas(
  questions: Array<{
    id: string
    type: string
    enabled?: boolean
    ignored?: boolean
    stem: string
    options: Array<{ label: string; text: string }>
    answer: string
    explanation?: string
  }>,
): { checked: number; formulaFields: number; issues: FormulaIssue[] } {
  const issues: FormulaIssue[] = []
  let checked = 0
  let formulaFields = 0
  questions.forEach((q, index) => {
    if (q.ignored || q.enabled === false) return
    checked += 1
    const isMath = ['calculation', 'proof', 'drawing'].includes(q.type)
    const fields: Array<[string, string | undefined, boolean]> = [
      ['题干', q.stem, false],
      ...q.options.map((opt): [string, string, boolean] => [`选项 ${opt.label}`, opt.text, false]),
      ['标准答案', q.answer, q.type === 'calculation'],
      ['解析', q.explanation, false],
    ]
    for (const [label, raw, mathOnly] of fields) {
      const value = raw && withoutFencedCode(raw)
      if (hasStudyMath(value, mathOnly, isMath) || (value && value.includes('$'))) {
        formulaFields += 1
        issues.push(...validateFormulaText(value, label, q.id, index, { mathOnly, infer: isMath }))
      }
    }
  })
  return { checked, formulaFields, issues }
}
