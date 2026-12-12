import { describe, expect, it, vi } from 'vitest'
import type { AnswerLayout, QuizQuestion } from '../../types'
import { answerPlan, editorValue, initialGrid, tableMarkdown, validLayout, withTable } from './answerLayout'
import { answerTooLong } from './answerLimits'
import { gradeQuestion } from '../grading/grader'
import { requestLanguageReview } from '../judge/languageReview'
import { hasQuestionAnswer } from '../../stores/reviewHelpers'
import { parseRichTextBlocks } from '../questions/richTextBlocks'

const data = '| 作业 | 到达 | 服务 |\n| --- | --- | --- |\n| J1 | 0 | 3 |\n| J2 | 1 | 4 |'
const question: QuizQuestion = {
  id: 'a', type: 'calculation', sourceType: 'calculation', stem: '求平均周转时间。\n' + data, options: [],
  answer: '| 解答表 | 结果 |\n| --- | --- |\n| J1 | 999 |', raw: '', confidence: 1, enabled: true, warnings: [],
  figureAssetIds: ['graph'], answerLayout: { components: ['paper', 'table'], refs: ['stem'], placement: 'top' },
}
const image = 'data:image/png;base64,AAAA'

describe('answer workspace boundaries', () => {
  it('keeps optional tables out of a calculation and derives required controls from the prompt', () => {
    expect(answerPlan(question)).toMatchObject({ table: false, scratch: 'table', placement: 'top' })
    const requested = { ...question, stem: '请将结果填入下表并说明。\n' + data, answerLayout: undefined }
    const plan = answerPlan(requested)
    expect(plan.table).toBe(true)
    expect(plan.source?.headers).toEqual(['作业', '到达', '服务'])
    expect(JSON.stringify(plan)).not.toContain('999')
    expect(tableMarkdown(initialGrid(plan.source))).toBe('')
    expect(answerPlan({ ...question, stem: '无需填表，作出判断。' })).toMatchObject({ table: false, drawing: false })
    expect(answerPlan({ ...question, stem: '画出甘特图并求平均周转时间。' }).drawing).toBe(true)
    expect(answerPlan({ ...question, type: 'cloze', stem: '请填表并作图。' })).toMatchObject({ table: false, drawing: false })
  })

  it('accepts only whitelisted hints referring to available original assets', () => {
    const hint = { components: ['timeline'], refs: ['figure:0'], placement: 'side' } as AnswerLayout
    expect(validLayout({ ...question, answerLayout: hint }, { graph: 'blob:original' })).toEqual(hint)
    expect(validLayout({ ...question, answerLayout: hint })).toBeUndefined()
    expect(validLayout({ ...question, type: 'cloze' })).toBeUndefined()
    for (const invalid of [{ components: ['html'] }, { answer: 'spoiler' }, { refs: ['figure:1'] },
      { refs: ['answer'] }, { refs: 'stem' }, { placement: 'replace' }, { components: [] }]) {
      const answerLayout = { ...hint, ...invalid } as AnswerLayout
      expect(validLayout({ ...question, answerLayout }, { graph: 'blob:original' })).toBeUndefined()
    }
  })

  it('edits only the matching table while preserving formulas, photos and unrelated free text', () => {
    const rows = [['作业', '结果'], ['J1', 'a|b']]
    const text = '由公式 \\(x^2\\) 可得。'
    const value = ['', text, image]
    const saved = withTable(value, rows)
    expect(saved[2]).toBe(image)
    expect(parseRichTextBlocks(saved[1]).at(-1)).toEqual({ kind: 'table', headers: rows[0], rows: rows.slice(1) })
    expect(editorValue(question, saved, rows)).toEqual(value)
    expect(editorValue(question, saved)).toEqual(saved)
    expect(withTable(withTable('说明', rows), rows, true)).toBe('说明')
    expect(withTable('说明', [['', ''], ['', '']])).toBe('说明')
  })

  it('reviews full Unicode essays at the provider limit and refuses to truncate longer work', async () => {
    const writing: QuizQuestion = { ...question, type: 'writing', answerLayout: undefined, answerLanguage: 'zh' }
    const full = '𠮷'.repeat(12000)
    const mock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ summary: 'ok', issues: [] }))
    vi.stubGlobal('fetch', mock)
    try {
      expect(answerTooLong(writing, full)).toBe(false)
      await requestLanguageReview(gradeQuestion(writing, full), undefined, undefined, { force: true })
      expect(JSON.parse(String(mock.mock.calls[0][1].body)).answer).toBe(full)
      await expect(requestLanguageReview(gradeQuestion(writing, full + '字'))).rejects.toThrow('12000')
      expect(mock).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps a short-answer drawing out of text scoring and sends the image separately', async () => {
    const short: QuizQuestion = { ...question, type: 'short', stem: '画出甘特图' }
    const answer = ['', '说明', image]
    const result = gradeQuestion(short, answer)
    expect(hasQuestionAnswer(short, answer)).toBe(true)
    expect(result.status).toBe('review')
    const mock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ summary: 'ok', issues: [] }))
    vi.stubGlobal('fetch', mock)
    try {
      await requestLanguageReview(result, undefined, undefined, { force: true })
      expect(JSON.parse(String(mock.mock.calls[0][1].body))).toMatchObject({ type: 'short', answer: '说明', image })
    } finally { vi.unstubAllGlobals() }
  })
})

it('separates long prompts and reading passages without changing the answer type or splitting inline blanks', () => {
  const plain = { ...question, stem: '请计算。', figureAssetIds: [], answerLayout: undefined }
  const long = '给定下列一组数据。'.repeat(25)
  expect(answerPlan(plain).placement).toBe('flow')
  expect(answerPlan({ ...plain, stem: long })).toMatchObject({ placement: 'side', conditions: true, drawing: false, table: false })
  expect(answerPlan({ ...plain, type: 'reading', passage: long }).placement).toBe('side')
  expect(answerPlan({ ...plain, type: 'passage_cloze', stem: long + '___' }).placement).toBe('flow')
  expect(answerPlan({ ...plain, type: 'choice', stem: long }).placement).toBe('side')
})
