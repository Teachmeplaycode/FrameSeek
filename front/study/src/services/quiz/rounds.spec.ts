import { describe, expect, it } from 'vitest'
import type { Attempt, GradedQuestion, QuestionReviewStat, QuizQuestion, StudySet } from '../../types'
import { applyResults } from '../mistakes/mistakeBook'
import { gradeQuestion } from '../grading/grader'
import { correctionInputs, freshRound, outcome, practiceScore, progressFor, retryQuestions, savedRound, studyHistory } from './rounds'

function question(id: string): QuizQuestion {
  return { id, stem: id, type: 'choice', sourceType: 'choice', enabled: true, warnings: [], confidence: 1,
    raw: id, answer: 'A', options: ['A', 'B'].map(label => ({ label, text: label })) }
}
const row = (id: string, answer: string) => gradeQuestion(question(id), answer)
function attempt(at: number, ...results: GradedQuestion[]): Attempt {
  return { id: String(at), studySetId: 'bank', createdAt: at, results, score: practiceScore(results), answers: [] }
}

describe('independent practice passes', () => {
  it('separates answers, skips, pending grades, partial responses and guesses', () => {
    const results = [row('miss', 'B'), row('blank', ''), row('lucky', 'A'), row('ok', 'A'),
      { ...row('wait', 'X'), status: 'review' as const },
      { ...row('part', 'B'), status: 'partial' as const, score: .5 }]
    const progress = progressFor(results, { ...freshRound(), marked: ['miss', 'lucky'] })
    expect(progress.pending).toEqual({ wrong: ['miss'], unanswered: ['blank'], unsure: ['lucky'], review: ['wait'], partial: ['part'] })
    expect(progress.initialScore).toBe(63)
    expect(outcome({ ...results[0], userAnswer: [' ', ''] })).toBe('unanswered')
    expect(outcome({ ...results[0], userAnswer: [' ', 'a'] })).toBe('wrong')
    expect(outcome({ ...results[0], userAnswer: '', detail: '已自评为未掌握' })).toBe('wrong')
  })

  it('keeps full self-test scoring while separating skipped questions from mistakes and short practice scores', () => {
    const results = [row('a', 'A'), row('b', ''), { ...row('c', 'A'), status: 'review' as const }]
    const first = progressFor(results, { ...freshRound(), grading: 'submit' })
    expect(first.initialScore).toBe(50)
    expect(first.pending).toMatchObject({ wrong: [], unanswered: ['b'], review: ['c'] })
    expect(practiceScore(results, { ...freshRound(), grading: 'instant' })).toBe(100)
    expect(practiceScore(results, { ...freshRound(), stage: 'wrong', grading: 'submit' })).toBe(100)
  })

  it('never rerolls a batch or fills a disabled ID from a different attempt', () => {
    const bank: StudySet = { id: 'bank', title: '', sourceFile: '', createdAt: 1, updatedAt: 1,
      questions: [question('a'), question('unrelated'), { ...question('b'), enabled: false }, question('c')] }
    expect(retryQuestions(bank, ['c', 'b', 'deleted', 'a'], []).map(q => q.id)).toEqual(['c', 'a'])
    expect(retryQuestions(null, ['a'], [])).toEqual([])
  })

  it('retains an unattempted miss and unrelated work until independent completion', () => {
    const previous = progressFor([row('a', 'B'), row('b', 'B'), row('c', ''), row('d', 'A')], freshRound())
    const second = progressFor([row('a', ''), row('b', 'A')], { stage: 'wrong', pass: 1, previous, marked: [] })
    expect(second.pending.wrong).toEqual(['a'])
    expect(second.pending.unanswered).toEqual(['c'])
    const third = progressFor([row('c', 'B')], { stage: 'unanswered', pass: 1, previous: second, marked: [] })
    expect(third.pending.wrong).toEqual(['a', 'c'])
    const last = progressFor([row('a', 'A'), row('c', 'A')], { stage: 'wrong', pass: 2, previous: third, marked: [] })
    expect(last.initialScore).toBe(previous.initialScore)
    expect(last.initialWrong).toBe(2)
    expect(last.total).toBe(4)
    expect(Object.values(last.pending).flat()).toEqual([])
  })

  it('uses exact adjacent IDs for old correction chains, including the historical score', () => {
    const original = { ...attempt(1, row('a', 'B'), row('b', 'B'), row('c', 'A')), score: 32 }
    const middle = attempt(2, row('b', 'B'), row('a', 'A'))
    const end = attempt(3, row('b', 'A'))
    const state = savedRound([end, middle, original])
    expect(state.pass).toBe(2)
    expect(progressFor(end.results, state)).toMatchObject({ total: 3, initialWrong: 2, initialScore: 32 })
    expect(savedRound([attempt(4, row('c', 'A')), middle]).pass).toBe(0)
    expect(savedRound([attempt(4, row('a', 'A'), row('a', 'B')), original]).pass).toBe(0)
    expect(savedRound([end, { ...middle, studySetId: 'other' }]).pass).toBe(0)
  })

  it('projects old skipped questions without rewriting history, annotations or recent correct answers', () => {
    const first = attempt(1, row('x', 'B'), row('y', 'A'), row('z', ''))
    const second = attempt(2, row('x', 'A'), row('y', ''), row('z', ''))
    const third = attempt(3, row('x', ''))
    const history = [third, second, first]
    const stats = ['x', 'y', 'z'].map(questionId => ({
      questionId, lastAttemptAt: 3, lastStatus: 'wrong', lastScore: 0,
    } as QuestionReviewStat))
    const book = applyResults([], ['x', 'y', 'z'].map(id => row(id, 'B')), 'bank', 3).changed
    book[0].note = '复习记录'
    const original = JSON.stringify({ history, stats, book })
    const next = studyHistory(history, stats, book)
    expect(next.mistakes).toHaveLength(1)
    expect(next.mistakes[0]).toMatchObject({ questionId: 'x', correctStreak: 1, lastWrongAt: 1, note: '复习记录' })
    expect(next.reviewStats.map(r => [r.questionId, r.lastStatus])).toEqual([['x', 'correct'], ['y', 'correct']])
    expect(next.reviewStats[0]).toMatchObject({ attempts: 2, correctCount: 1, wrongCount: 1, correctStreak: 1, lastAttemptAt: 2 })
    expect(next.reviewStats[1]).toMatchObject({ attempts: 1, correctCount: 1, wrongCount: 0, lastAttemptAt: 1 })
    expect(applyResults(book, third.results, 'bank', 4).changed).toEqual([])
    expect(JSON.stringify({ history, stats, book })).toBe(original)
  })

  it('keeps only correct slots, accepts aliases and restores a partial draft for revision', () => {
    const blank: QuizQuestion = { ...question('slots'), type: 'blank', stem: '____ / ____ / ____', answer: '甲；乙；丙',
      options: [], blankAnswers: [['甲', 'A'], ['乙'], ['丙']] }
    const essay: QuizQuestion = { ...question('essay'), type: 'writing', options: [] }
    const grade = gradeQuestion(blank, ['A', '', '丁'])
    expect(grade.status).toBe('partial')
    const grades = new Map([['slots', grade], ['essay', gradeQuestion(essay, 'Original draft')]])
    expect(correctionInputs([blank, essay], grades, 'partial')).toEqual({ slots: ['A', '', ''], essay: 'Original draft' })
    expect(correctionInputs([{ ...essay, stem: 'new prompt' }], grades, 'partial')).toEqual({})
    expect(correctionInputs([essay], grades, 'unanswered')).toEqual({})
  })
})
