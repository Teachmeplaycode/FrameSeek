import { describe, expect, it } from 'vitest'
import type { ParsedQuestion, QuizQuestion } from '../../types'
import { canRequestLanguageReview } from '../judge/languageReview'
import { gradeQuestion, isScoreIncluded } from '../grading/grader'
import { canSuggestAnswer } from '../importers/answerSuggestions'
import { canGenerateQuestionExplanation } from '../importers/questionExplanation'
import { buildQuizSession } from '../quiz/session'
import { isPracticeQuestion } from './questionTypes'
import { codeStatementIssue, codeStatementLink, isCodeReferenceOnly, prepareCodeStatement, statementSamples, storedStatement } from './codeStatement'

const listing: ParsedQuestion = {
  id: 'old', type: 'code', stem: '【Codeforces 999999A】Example（Rating 1300）\n考查算法标签：dp。\n请打开原题链接阅读完整输入输出格式与样例后，编写代码。',
  programming: { language: 'python', tests: [] }, answer: '', options: [], originKind: 'authoritative', raw: '', warnings: [], confidence: 0.9, enabled: true,
}
const sample = { input: '2 3', expected: '5', public: true }
const complete = '给定两个整数，求它们的和。\n输入格式：两个整数 a 和 b\n输出格式：两数之和\n样例输入\n2 3\n样例输出\n5'

describe('code question sources', () => {
  it('keeps an old public listing out of the question pool, answers and scoring even if a cached verdict exists', () => {
    const q = { ...listing, programming: { language: 'python' as const, tests: [sample] }, sourceType: 'code' as const }
    expect(codeStatementLink(q)?.url).toBe('https://codeforces.com/problemset/problem/999999/A')
    expect(isCodeReferenceOnly(q)).toBe(true)
    expect(isPracticeQuestion(q)).toBe(false)
    expect(canSuggestAnswer(q)).toBe(false)
    expect(canGenerateQuestionExplanation({ ...q, answer: 'stale' })).toBe(false)
    const result = gradeQuestion(q, 'old code', { source: 'old code', language: 'python',
      result: { verdict: 'accepted', passed: 1, total: 1, cases: [], durationMs: 1 } })
    expect(result.status).toBe('review')
    expect(isScoreIncluded(result)).toBe(false)
    expect(canRequestLanguageReview(result)).toBe(false)
    const questions = buildQuizSession([q, { ...q, id: 'good', stem: complete }], {
      count: 1, types: ['code'], reviewMode: 'mistakes_first', enableCloze: false, clozeRatio: 0,
    })
    expect(questions.map(q => q.id)).toEqual(['good'])
  })

  it('accepts real inline and structured examples or a function contract, including an Anki code task', () => {
    const structured = { ...listing, stem: '读入两个整数，输出二者的和。', programming: { language: 'cpp' as const, tests: [sample] } }
    for (const q of [structured, { ...listing, stem: complete }, { ...listing, stem: '实现函数 add(a, b)，返回两数之和。' },
      { ...listing, stem: 'Implement maxOf(nums) and return the largest item.', sourceTag: 'Anki 牌组' },
      { ...listing, stem: '普通训练题', originKind: undefined }, { ...listing, stem: '题目见图', figureAssetIds: ['diagram'] },
      { ...listing, type: 'short' as const, stem: '什么是二分查找的前提？', sourceTag: '公开题源 · Codeforces' }]) {
      expect(isPracticeQuestion(q)).toBe(true)
    }
    expect(isCodeReferenceOnly({ ...listing, type: 'short', sourceTag: 'Anki 牌组' })).toBe(true)
    for (const bad of [{ ...sample, expected: 'TODO' }, { ...sample, input: '...' }, { ...sample, public: false }]) {
      expect(isCodeReferenceOnly({ ...structured, programming: { language: 'cpp', tests: [bad] } })).toBe(true)
    }
    expect(codeStatementIssue('输入两个数，输出两数之和\n样例输入\n1 2\n样例输出\n...')).not.toBe('')
    expect(codeStatementIssue('标题\n样例输入\n1\n样例输出\n1')).not.toBe('')
  })

  it('reads multi-line examples and keeps solutions out of a recovered statement', () => {
    expect(statementSamples(complete)).toEqual([sample])
    expect(statementSamples('Example\nInput\n2\n1 2\n2 3\nOutput\n3\n5\nNote\nExplanation')).toEqual([
      { input: '2\n1 2\n2 3', expected: '3\n5', public: true },
    ])
    expect(statementSamples('样例输入：2 3\n样例输出：5\n样例输入：3 4\n样例输出：7')).toEqual([sample, { input: '3 4', expected: '7', public: true }])
    const q = { ...listing, raw: complete + '\n参考答案：private', answer: 'private' }
    expect(storedStatement(q)).toBe(complete)
    expect(storedStatement({ ...q, raw: complete + '\nprivate' })).toBeUndefined()
    expect(codeStatementLink({ ...listing, stem: '题目', reference: { url: 'javascript:void(0)', title: 'link' } })).toBeUndefined()
    expect(() => prepareCodeStatement(q, listing.stem)).toThrow('题意')
    const fixed = prepareCodeStatement(q, complete)
    expect(fixed).toMatchObject({ id: 'old', sourceTag: '手动补录题面', programming: { tests: [sample] } })
    expect(fixed.originKind).toBeUndefined()
    expect(gradeQuestion({ ...fixed, sourceType: 'code' } as QuizQuestion, 'draft').status).toBe('review')
  })
})
