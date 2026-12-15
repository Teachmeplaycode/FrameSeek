import { describe, expect, it } from 'vitest'
import { buildQuestionsFromImport, isAnnotatedWordBank } from './importedQuestions'

const text = '一、选择题\n1. 哪个是偶数？\nA. 3\nB. 4\n正确答案：B\n二、填空题\n1. 先____再____。\n标准答案：读'
const bank = { title: '练习', sourceFile: '练习.doc', text }

describe('annotated Word intake', () => {
  it.each(['练习.DOC', '练习.docx'])('recognizes %s while preserving a partial key for review', sourceFile => {
    const input = { ...bank, sourceFile }
    expect(isAnnotatedWordBank(input)).toBe(true)
    expect(buildQuestionsFromImport(input)[1]).toMatchObject({ answerNeedsReview: true, answer: '读' })
  })

  it('requires a Word file and one explicit source key per choice or blank', () => {
    expect(isAnnotatedWordBank({ ...bank, sourceFile: '练习.doc.txt' })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, text: '' })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, text: '一、简答题\n1. 什么是偶数？\n参考答案：二的倍数' })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, text: text.replace('标准答案：读', '') })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, text: text.replace('标准答案：读', '答案：') })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, text: text + '\n答案：写' })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, text: text.replace('哪个是偶数', '据图 2-1 选择') })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, text: text.replace('B. 4', 'C. 4') })).toBe(false)
    const questions = buildQuestionsFromImport(bank)
    expect(isAnnotatedWordBank({ ...bank, questions: [{ ...questions[0], answerSource: 'ai' }, questions[1]] })).toBe(false)
    expect(isAnnotatedWordBank({ ...bank, questions: [questions[0], { ...questions[1], raw: '1. 先____再____。' }] })).toBe(false)
  })
})
