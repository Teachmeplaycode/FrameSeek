import { describe, expect, it } from 'vitest'
import type { GradedQuestion, GradeStatus, KnowledgePoint, ParsedQuestion } from '../../types'
import { applyResults } from './mistakeBook'
import { ratingsFromRound } from '../knowledge/roundMemory'
import { filteredResults } from '../../stores/reviewGetters'
import { filterQuestionPool } from '../quiz/session'
import type { ReviewState } from '../../stores/reviewState'

function result(
  id: string,
  status: GradeStatus,
  score: number,
  knowledgeIds: string[] = [],
  hintsUsed?: number,
  overrides: Partial<GradedQuestion> = {},
): GradedQuestion {
  return {
    question: { id, type: 'choice', stem: id, options: [], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true, sourceType: 'choice', knowledgeIds },
    userAnswer: 'B',
    expectedAnswer: 'A',
    score,
    status,
    detail: '',
    hintsUsed,
    ...overrides,
  }
}

describe('mistake book', () => {
  it('adds wrong answers, keeps notes, and resolves after two correct answers in a row', () => {
    const first = applyResults([], [result('q1', 'wrong', 0), result('q2', 'correct', 1), result('q3', 'review', 0)], 's', 1)
    expect(first.added).toBe(1)
    expect(first.changed.map((entry) => entry.questionId)).toEqual(['q1'])
    const noted = [{ ...first.changed[0], note: '把训练集和验证集记反了', reason: 'memory' as const }]

    const second = applyResults(noted, [result('q1', 'correct', 1)], 's', 2)
    expect(second.changed[0].correctStreak).toBe(1)
    expect(second.changed[0].resolved).toBe(false)

    const third = applyResults(second.changed, [result('q1', 'correct', 1)], 's', 3)
    expect(third.resolved).toBe(1)
    expect(third.changed[0]).toMatchObject({ resolved: true, resolvedAt: 3, note: '把训练集和验证集记反了', reason: 'memory' })

    const relapse = applyResults(third.changed, [result('q1', 'partial', 0.5)], 's', 4)
    expect(relapse.added).toBe(1)
    expect(relapse.changed[0]).toMatchObject({ resolved: false, wrongCount: 2, correctStreak: 0, firstWrongAt: 1 })
  })

  it('never adds unanswered or unverified-answer questions to mistakes or wrong knowledge ratings', () => {
    const unanswered = result('q_empty', 'wrong', 0, ['k1'], undefined, { userAnswer: '' })
    const unverified = result('q_unver', 'wrong', 0, ['k2'], undefined, {
      question: {
        id: 'q_unver', type: 'choice', stem: '待核对题', options: [], answer: 'A', raw: '', confidence: 0.55,
        warnings: ['答案存在分歧'], enabled: true, sourceType: 'choice', knowledgeIds: ['k2'],
        verification: { status: 'needs_review', blindMatch: false },
      },
    })
    const realWrong = result('q_real', 'wrong', 0, ['k3'])

    const folded = applyResults([], [unanswered, unverified, realWrong], 's', 10)
    expect(folded.added).toBe(1)
    expect(folded.changed.map((entry) => entry.questionId)).toEqual(['q_real'])

    const points = ['k1', 'k2', 'k3'].map((id) => ({ id } as KnowledgePoint))
    expect(ratingsFromRound([unanswered, unverified, realWrong], points)).toEqual({ k3: 'again' })

    const pending = result('q_pend', 'review', 0, [], undefined, { userAnswer: '我的简答' })
    const state = { results: [unanswered, pending, realWrong], resultFilter: 'wrong' } as ReviewState
    expect(filteredResults(state).map((r) => r.question.id)).toEqual(['q_real'])
    expect(filteredResults({ ...state, resultFilter: 'unanswered' }).map((r) => r.question.id)).toEqual(['q_empty'])
    expect(filteredResults({ ...state, resultFilter: 'review' }).map((r) => r.question.id)).toEqual(['q_pend'])
  })

  it('includes partially consolidated open mistakes and explicitly deferred items in mistakes_only session pool', () => {
    const qs: ParsedQuestion[] = [
      { id: 'q1', type: 'choice', stem: '1', options: [{ label: 'A', text: 'a' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true },
      { id: 'q2', type: 'choice', stem: '2', options: [{ label: 'A', text: 'a' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true },
      { id: 'q3', type: 'short', stem: '3', options: [], answer: '答案', raw: '', confidence: 1, warnings: [], enabled: true },
    ]
    const stats = [
      { id: 's::q1', studySetId: 's', questionId: 'q1', attempts: 2, correctCount: 1, reviewCount: 0, wrongCount: 1, correctStreak: 1, lastStatus: 'correct' as const, lastScore: 1, lastAttemptAt: 2, updatedAt: 2 },
      { id: 's::q2', studySetId: 's', questionId: 'q2', attempts: 1, correctCount: 0, reviewCount: 1, wrongCount: 0, correctStreak: 0, lastStatus: 'review' as const, lastScore: 0, lastAttemptAt: 1, updatedAt: 1 },
      { id: 's::q3', studySetId: 's', questionId: 'q3', attempts: 1, correctCount: 0, reviewCount: 1, wrongCount: 0, correctStreak: 0, lastStatus: 'review' as const, lastScore: 0, deferred: true, lastAttemptAt: 1, updatedAt: 1 },
    ]
    const pool = filterQuestionPool(qs, { count: 10, types: ['choice', 'short'], enableCloze: false, clozeRatio: 0.3, reviewMode: 'mistakes_only' }, stats, new Set(['q1']))
    expect(pool.map((q) => q.id)).toEqual(['q1', 'q3'])
  })

  it('treats partially filled multi-blank answers as attempted mistakes rather than unanswered', () => {
    const partialBlank = result('q_mb', 'partial', 0.5, ['k1'], undefined, {
      question: {
        id: 'q_mb', type: 'blank', sourceType: 'blank', stem: 'A ______ B ______', options: [],
        answer: 'red；blue', blankAnswers: [['red'], ['blue']], raw: '', confidence: 1, warnings: [], enabled: true, knowledgeIds: ['k1'],
      },
      userAnswer: ['red', ''],
      expectedAnswer: 'red；blue',
    })
    const emptyBlank = result('q_eb', 'wrong', 0, ['k2'], undefined, {
      question: {
        id: 'q_eb', type: 'blank', sourceType: 'blank', stem: 'A ______ B ______', options: [],
        answer: 'red；blue', blankAnswers: [['red'], ['blue']], raw: '', confidence: 1, warnings: [], enabled: true, knowledgeIds: ['k2'],
      },
      userAnswer: ['', ''],
      expectedAnswer: 'red；blue',
    })
    const folded = applyResults([], [partialBlank, emptyBlank], 's', 20)
    expect(folded.changed.map((entry) => entry.questionId)).toEqual(['q_mb'])
    const state = { results: [partialBlank, emptyBlank], resultFilter: 'wrong' } as ReviewState
    expect(filteredResults(state).map((r) => r.question.id)).toEqual(['q_mb'])
    expect(filteredResults({ ...state, resultFilter: 'unanswered' }).map((r) => r.question.id)).toEqual(['q_eb'])
  })

  it('writes variant practice outcomes back to the parent mistake and supports original + variant mastery', () => {
    const firstWrong = applyResults([], [result('q1', 'wrong', 0)], 's', 100)
    const origRightOnce = applyResults(firstWrong.changed, [result('q1', 'correct', 1)], 's', 200)
    expect(origRightOnce.changed[0].correctStreak).toBe(1)
    expect(origRightOnce.changed[0].resolved).toBe(false)

    // Passing a derived variant advances streak to 2 and resolves the parent mistake
    const variantPass = result('q1_var', 'correct', 1, [], undefined, {
      question: {
        id: 'q1_var', type: 'choice', sourceType: 'choice', stem: '变式题', options: [],
        answer: 'A', derivedFrom: 'q1', originKind: 'source_variant', raw: '', confidence: 1, warnings: [], enabled: true,
      },
    })
    const afterVariant = applyResults(origRightOnce.changed, [variantPass], 's', 300)
    expect(afterVariant.resolved).toBe(1)
    expect(afterVariant.changed).toHaveLength(1)
    expect(afterVariant.changed[0]).toMatchObject({
      questionId: 'q1',
      resolved: true,
      variantAttempts: 1,
      variantPassed: 1,
      lastVariantAt: 300,
    })

    // Semantic revision descendants (derivedFrom without originKind='source_variant') do not mutate parent mistake
    const semanticRewriteFail = result('q1_sem', 'wrong', 0, [], undefined, {
      question: {
        id: 'q1_sem', type: 'choice', sourceType: 'choice', stem: '改写题', options: [],
        answer: 'A', derivedFrom: 'q1', raw: '', confidence: 1, warnings: [], enabled: true,
      },
    })
    const afterSemantic = applyResults(afterVariant.changed, [semanticRewriteFail], 's', 350)
    expect(afterSemantic.changed.map((e) => e.questionId)).toEqual(['q1_sem'])

    // Failing another variant reopens the parent mistake
    const variantFail = result('q1_var2', 'wrong', 0, [], undefined, {
      question: {
        id: 'q1_var2', type: 'choice', sourceType: 'choice', stem: '变式题2', options: [],
        answer: 'A', derivedFrom: 'q1', originKind: 'source_variant', raw: '', confidence: 1, warnings: [], enabled: true,
      },
    })
    const reopened = applyResults(afterVariant.changed, [variantFail], 's', 400)
    const parentAfterFail = reopened.changed.find((e) => e.questionId === 'q1')
    expect(parentAfterFail).toMatchObject({ resolved: false, correctStreak: 0, variantAttempts: 2, variantPassed: 1 })
    const variantMistake = reopened.changed.find((e) => e.questionId === 'q1_var2')
    expect(variantMistake).toMatchObject({ resolved: false, wrongCount: 1 })

    // Retrying the failed variant twice resolves BOTH its own mistake entry and advances parent
    const variantRetry1 = applyResults(reopened.changed, [result('q1_var2', 'correct', 1, [], undefined, { question: variantFail.question })], 's', 500)
    const variantRetry2 = applyResults(variantRetry1.changed, [result('q1_var2', 'correct', 1, [], undefined, { question: variantFail.question })], 's', 600)
    expect(variantRetry2.changed.find((e) => e.questionId === 'q1_var2')?.resolved).toBe(true)
  })
})

describe('round memory', () => {
  const points = ['k1', 'k2', 'k3', 'k4'].map((id) => ({ id } as KnowledgePoint))

  it('rates each knowledge point from its questions in the round', () => {
    const ratings = ratingsFromRound([
      result('a', 'correct', 1, ['k1']),
      result('b', 'correct', 1, ['k2']), result('c', 'partial', 0.5, ['k2']),
      result('d', 'wrong', 0, ['k3']),
      result('e', 'correct', 0.85, ['k4'], 1),
      result('f', 'review', 0, ['k1', 'unknown']),
    ], points)
    expect(ratings).toEqual({ k1: 'good', k2: 'hard', k3: 'again', k4: 'hard' })
  })
})
