import { describe, expect, it } from 'vitest'
import type { CodeReview, CodeSubmission, QuizQuestion } from '../../types'
import { canRequestLanguageReview, needsLanguageReview } from '../judge/languageReview'
import { canSelfAssessResult, gradeQuestion, isScoreIncluded, ruleBasedScore, summarizeScore } from './grader'

const baseQuestion: QuizQuestion = {
  id: 'q1',
  type: 'short',
  sourceType: 'short',
  stem: '什么是软件危机？',
  options: [],
  answer: '软件危机是软件开发和维护过程中效率低、质量难以保障、维护困难等严重问题。',
  raw: '',
  confidence: 1,
  warnings: [],
  enabled: true,
}

describe('gradeQuestion', () => {
  it('accepts equivalent answers without treating aliases as separate blanks', () => {
    const question: QuizQuestion = { ...baseQuestion, type: 'blank', sourceType: 'blank', answer: '标准化（归一化）', blankAnswers: [['标准化', '归一化']] }
    expect(gradeQuestion(question, ['归一化']).status).toBe('correct')
    expect(gradeQuestion(question, ['错误']).status).toBe('wrong')
  })

  it('grades multiple choices independent of selection order', () => {
    const options = [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }, { label: 'C', text: '丙' }]
    expect(gradeQuestion({ ...baseQuestion, type: 'choice', answer: 'AC', options }, ['C', 'A']).status).toBe('correct')
    expect(gradeQuestion({ ...baseQuestion, type: 'choice', answer: 'AC', options }, ['A']).status).toBe('wrong')
    expect(gradeQuestion({ ...baseQuestion, type: 'choice', answer: 'D', options }, ['A']).status).toBe('review')
  })

  it('grades reading and cloze selections while leaving open reading for self assessment', () => {
    const options = [ { label: 'A', text: 'By car' }, { label: 'B', text: 'On foot' } ]
    const reading: QuizQuestion = { ...baseQuestion, type: 'reading', sourceType: 'reading', options, answer: 'B' }
    const cloze: QuizQuestion = { ...reading, type: 'passage_cloze', sourceType: 'passage_cloze' }
    const correct = gradeQuestion(reading, 'B')
    const incorrect = gradeQuestion(cloze, 'A')
    const open = gradeQuestion({ ...reading, options: [], answer: 'She walked to school.' }, 'She went on foot.')
    expect([correct.status, incorrect.status, open.status]).toEqual(['correct', 'wrong', 'review'])
    expect(summarizeScore([correct, incorrect, open])).toBe(50)
  })

  it('keeps code and missing answers for self assessment', () => {
    expect(gradeQuestion({ ...baseQuestion, type: 'code' }, 'print(1)').status).toBe('review')
    expect(gradeQuestion({ ...baseQuestion, answer: '' }, '').status).toBe('review')
  })

  it('includes a verdict in the quiz score only for the submitted version of the code', () => {
    const question: QuizQuestion = { ...baseQuestion, type: 'code', sourceType: 'code', programming: {
      language: 'python', tests: [{ input: '', expected: '1', public: true }, { input: '2', expected: '2', public: false }],
    } }
    const submission: CodeSubmission = { language: 'python', source: 'print(1)', result: {
      verdict: 'wrong_answer', passed: 1, total: 2, durationMs: 20, cases: [],
    } }
    const grade = gradeQuestion(question, 'print(1)', submission)
    expect(grade.status).toBe('partial')
    expect(summarizeScore([grade])).toBe(50)
    expect(gradeQuestion(question, 'print(2)', submission).codeResult).toBeUndefined()
  })
  it('grades choice questions by exact normalized answer', () => {
    const question: QuizQuestion = {
      ...baseQuestion,
      type: 'choice',
      sourceType: 'choice',
      options: [
        { label: 'A', text: '错误' },
        { label: 'B', text: '正确' },
      ],
      answer: 'B',
    }

    expect(gradeQuestion(question, 'B').status).toBe('correct')
    expect(gradeQuestion(question, 'A').status).toBe('wrong')
  })

  it.each([
    { answer: '甲', blankAnswers: undefined },
    { answer: '甲；乙；丙', blankAnswers: [['甲'], ['乙'], ['丙']] },
    { answer: '甲', blankAnswers: [['甲'], ['  ']] },
    { answer: '', blankAnswers: [['标准化', '归一化']] },
    { answer: '读；写', blankAnswers: [['读', '阅读']] },
  ])('keeps a misaligned legacy blank out of automatic grading ($answer)', (key) => {
    const question: QuizQuestion = { ...baseQuestion, type: 'blank', sourceType: 'blank', stem: '先____，后____。', ...key }
    const result = gradeQuestion(question, ['甲', '错'])
    expect(result.status).toBe('review')
    expect(result.detail).toContain('核对')
    expect(ruleBasedScore(result)).toBeUndefined()
    expect(isScoreIncluded(result)).toBe(false)
    expect(canSelfAssessResult(result)).toBe(true)
    expect(needsLanguageReview(result)).toBe(false)
    expect(canRequestLanguageReview(result)).toBe(false)
    const valid = gradeQuestion({ ...question, answer: '甲；乙', blankAnswers: undefined }, ['甲', '错'])
    expect(summarizeScore([valid, result])).toBe(50)
  })

  it('grades blanks by position', () => {
    const question: QuizQuestion = {
      ...baseQuestion,
      type: 'blank',
      sourceType: 'blank',
      stem: '模块独立性的两个度量标准为____和____。',
      answer: '内聚性 耦合性',
    }

    const result = gradeQuestion(question, ['内聚性', '耦合性'])
    expect(result.status).toBe('correct')
    expect(result.score).toBe(1)
  })

  it('scores short answers with similarity and keyword coverage', () => {
    const result = gradeQuestion(baseQuestion, '软件危机指开发维护中效率低、质量难保证、维护困难的问题。')
    expect(result.score).toBeGreaterThan(0.45)
    expect(['correct', 'partial']).toContain(result.status)
  })

  it('holds a cropped image question for visual grading', () => {
    const result = gradeQuestion({
      ...baseQuestion,
      visual: {
        source: 'ocr',
        assetId: 'asset_1',
        pageNumber: 1,
        pageWidth: 100,
        pageHeight: 100,
        box: { x: 0, y: 0, width: 1, height: 1 },
        lineIds: [],
        confidence: 1,
      },
    }, ['', '作答过程', ''])

    expect(result.status).toBe('review')
    expect(result.score).toBe(0)
    expect(result.detail).toContain('视觉模型判题')
  })
})

describe('AI-reviewed code', () => {
  const question = { id: 'c1', type: 'code', stem: '训练模型', options: [], answer: '', raw: '', confidence: 1, warnings: [], enabled: true, sourceType: 'code', programming: { language: 'python', tests: [] } } as unknown as QuizQuestion
  const review = { verdict: 'partial', score: 60, summary: '缺少标准化', requirements: [], issues: [], suggestion: '', run: null, model: 'm', reviewedAt: 1, source: 'print(1)', language: 'python' } as CodeReview

  it('scores from the review only while the code is unchanged', () => {
    const graded = gradeQuestion(question, 'print(1)', undefined, review)
    expect(graded.status).toBe('partial')
    expect(graded.score).toBeCloseTo(0.6)
    expect(isScoreIncluded(graded)).toBe(true)
    expect(gradeQuestion(question, 'print(2)', undefined, review).status).toBe('review')
  })
})
