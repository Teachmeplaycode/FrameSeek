import { describe, expect, it } from 'vitest'
import { READING_WRITING_QUESTION_TYPES, type QuestionType, type QuizQuestion } from '../../types'
import { inspectBlankAnswer } from './blankAnswers'
import { restorePracticeTypes, restoreQuestionType } from './questionTypes'

describe('saved question types', () => {
  it('restores an old cloze question and its configured alternatives without changing the ID', () => {
    const legacy = {
      id: 'saved-question',
      type: 'english',
      sourceType: 'english',
      english: { kind: 'cloze', acceptedAnswers: [['after', 'following']] },
      options: [],
    } as unknown as QuizQuestion

    const restored = restoreQuestionType(legacy)
    expect(restored).toEqual({
      id: 'saved-question', type: 'passage_cloze', sourceType: 'passage_cloze', options: [], blankAnswers: [['after', 'following']],
    })
    expect(restorePracticeTypes(['choice', 'english', 'reading'] as QuestionType[])).toEqual(['choice', ...READING_WRITING_QUESTION_TYPES])
  })
})

describe('blank alignment', () => {
  it('respects per-slot synonyms, missing keys and older stems with no visible slots', () => {
    const row = { type: 'blank' as const, stem: '甲____乙____', answer: '' }
    expect(inspectBlankAnswer(row)).toMatchObject({ inputCount: 2, gradable: false, warning: '' })
    const groups = [['标准化', '归一化'], ['抽样']]
    expect(inspectBlankAnswer({ ...row, blankAnswers: groups })).toMatchObject({ gradable: true, groups })
    expect(inspectBlankAnswer({ ...row, stem: '列出两种方法', blankAnswers: groups }))
      .toMatchObject({ inputCount: 2, gradable: true })
    expect(inspectBlankAnswer({ ...row, stem: '甲____乙____丙____', answer: '一；二' })?.warning).toContain('2 组')
    expect(inspectBlankAnswer({ ...row, answer: '标准化 / 归一化', blankAnswers: [groups[0]] })?.gradable).toBe(false)
  })
})
