import { expect, it } from 'vitest'
import type { ParsedQuestion } from '../../types'
import { parseQuestions } from '../parser/questionParser'
import { reconcileExportedWordKeys } from './exportedWordRecovery'

const text = `一、单选题
1、第一题
A、甲
B、乙
正确答案： B
解析：第二项正确。
2、第二题
A、甲
B、乙
正确答案： A
解析：A、B 对照后选甲。
二、填空题
1、填______。
正确答案： 第1空:丙`
const source = parseQuestions(text)
function prior(row: ParsedQuestion, id: string): ParsedQuestion {
  const suffix = '\n' + row.raw.slice(row.raw.indexOf('正确答案：')).trimEnd()
  return { ...row, id, stem: row.stem + suffix, answer: '', answerSource: 'missing', explanation: '',
    confidence: 0.5, warnings: ['未识别到标准答案'], blankAnswers: undefined, answerNeedsReview: true,
    options: row.options.map((o, i) => i === row.options.length - 1 ? { ...o, text: o.text + suffix } : o) }
}

it('restores source order, stable IDs, original explanations and only demonstrably dropped rows', () => {
  const old = [prior(source[0], 'first'), prior(source[2], 'last')]
  const fixed = reconcileExportedWordKeys(old, source)
  expect(fixed.map(q => [q.id, q.stem, q.answer, q.explanation])).toEqual([
    ['first', '第一题', 'B', '第二项正确。'],
    [source[1].id, '第二题', 'A', 'A、B 对照后选甲。'],
    ['last', '填______。', '丙', ''],
  ])
  expect(fixed[0].options[1].text).toBe('乙')
  expect(reconcileExportedWordKeys(fixed, source)).toBe(fixed)
})

it('does not restore deleted rows or overwrite edits, ignored entries or confirmed answers', () => {
  const base = prior(source[0], 'first')
  const blank = prior(source[2], 'last')
  const absent = [blank]
  expect(reconcileExportedWordKeys(absent, source)).toBe(absent)
  for (const row of [{ ...base, stem: 'edited' }, { ...base, ignored: true }, { ...base, answer: 'A' },
    { ...base, options: [{ label: 'A', text: 'edited' }] }, { ...base, explanationEdited: true }]) {
    const fixed = reconcileExportedWordKeys([row, blank], source)
    expect(fixed[0]).toBe(row)
    expect(fixed.at(-1)?.answer).toBe('丙')
  }
  const duplicate = [base, { ...base, id: 'copy' }, blank]
  expect(reconcileExportedWordKeys(duplicate, [...source.slice(0, 1), ...source])).toBe(duplicate)
})
