import { describe, expect, it } from 'vitest'
import type { GradedQuestion, ParsedQuestion } from '../../types'
import { hasActiveManualOverride, regradeWithScoreProtection } from './answerCorrection'

function makeChoice(overrides: Partial<ParsedQuestion> = {}): ParsedQuestion {
  return {
    id: 'q1',
    type: 'choice',
    stem: '下列哪项属于对称加密？',
    options: [
      { label: 'A', text: 'AES' },
      { label: 'B', text: 'RSA' },
    ],
    answer: 'B',
    raw: '下列哪项属于对称加密？',
    confidence: 1,
    warnings: [],
    enabled: true,
    contentVersion: 1,
    ...overrides,
  }
}

describe('answerCorrection (S1-2)', () => {
  it('upgrades an objective wrong result to correct and requests mistake recomputation', () => {
    const original = makeChoice({ answer: 'B' })
    const graded: GradedQuestion = {
      question: { ...original, sourceType: 'choice' },
      userAnswer: 'A',
      expectedAnswer: 'B',
      score: 0,
      status: 'wrong',
      detail: '正确答案是 B',
    }
    const fixed = makeChoice({
      answer: 'A',
      contentVersion: 2,
      manualOverride: { answer: 'A', contentVersion: 2, confirmedAt: 1000 },
    })
    const { result, mistakeAction } = regradeWithScoreProtection(graded, fixed, 2000)
    expect(result.status).toBe('correct')
    expect(result.score).toBe(1)
    expect(result.expectedAnswer).toBe('A')
    expect(result.correction).toMatchObject({
      previousAnswer: 'B',
      correctedAnswer: 'A',
      previousStatus: 'wrong',
      previousScore: 0,
      correctedAt: 2000,
    })
    expect(result.correction?.scoreProtected).toBeUndefined()
    expect(mistakeAction).toBe('recompute')
  })

  it('enforces score-only-goes-up when correcting an answer invalidates a previously correct attempt', () => {
    const original = makeChoice({ answer: 'B' })
    const graded: GradedQuestion = {
      question: { ...original, sourceType: 'choice' },
      userAnswer: 'B',
      expectedAnswer: 'B',
      score: 1,
      status: 'correct',
      detail: '回答正确',
    }
    const fixed = makeChoice({ answer: 'A', contentVersion: 2 })
    const { result, mistakeAction } = regradeWithScoreProtection(graded, fixed, 3000)
    // Score and status are protected; user is not penalized retroactively
    expect(result.status).toBe('correct')
    expect(result.score).toBe(1)
    expect(result.expectedAnswer).toBe('A')
    expect(result.correction?.scoreProtected).toBe(true)
    expect(mistakeAction).toBe('mark_corrected_review')
  })

  it('transitions unmastered subjective questions to pending review while protecting full-credit scores', () => {
    const shortQ: ParsedQuestion = {
      id: 'q_short',
      type: 'short',
      stem: '简述进程与线程区别',
      options: [],
      answer: '旧参考答案',
      raw: '简述进程与线程区别',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const wrongResult: GradedQuestion = {
      question: { ...shortQ, sourceType: 'short' },
      userAnswer: '进程分配资源，线程调度执行。',
      expectedAnswer: '旧参考答案',
      score: 0.4,
      status: 'wrong',
      detail: '原点评',
      languageReview: { score: 40, summary: '旧评语', referenceAnswer: '旧参考答案', issues: [], model: 'm' },
    }
    const updated = { ...shortQ, answer: '进程是资源分配单位，线程是调度单位。', contentVersion: 2 }
    const { result, mistakeAction } = regradeWithScoreProtection(wrongResult, updated, 4000)
    expect(result.status).toBe('review')
    expect(result.score).toBe(0.4)
    expect(result.languageReview).toBeUndefined()
    expect(mistakeAction).toBe('recompute')

    const correctResult: GradedQuestion = { ...wrongResult, score: 1, status: 'correct' }
    const protectedOut = regradeWithScoreProtection(correctResult, updated, 4000)
    expect(protectedOut.result.status).toBe('correct')
    expect(protectedOut.result.score).toBe(1)
    expect(protectedOut.result.correction?.scoreProtected).toBe(true)
    expect(protectedOut.mistakeAction).toBe('mark_corrected_review')
  })

  it('checks manualOverride version alignment', () => {
    const active = makeChoice({ contentVersion: 2, manualOverride: { answer: 'A', contentVersion: 2, confirmedAt: 1 } })
    const stale = makeChoice({ contentVersion: 3, manualOverride: { answer: 'A', contentVersion: 2, confirmedAt: 1 } })
    expect(hasActiveManualOverride(active)).toBe(true)
    expect(hasActiveManualOverride(stale)).toBe(false)
  })

  it('re-grades a previously wrong fill-in-the-blank question as objective when corrected to match user answer', () => {
    const blankQ: ParsedQuestion = {
      id: 'q_blank',
      type: 'blank',
      stem: 'HTTP 默认端口是 ______，HTTPS 默认端口是 ______。',
      options: [],
      answer: '8080；443',
      blankAnswers: [['8080'], ['443']],
      raw: 'HTTP 默认端口是 ______，HTTPS 默认端口是 ______。',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const oldPartial: GradedQuestion = {
      question: { ...blankQ, sourceType: 'blank' },
      userAnswer: ['80', '443'],
      expectedAnswer: '8080；443',
      score: 0.5,
      status: 'partial',
      detail: '部分正确',
    }
    const fixedBlank: ParsedQuestion = {
      ...blankQ,
      answer: '80；443',
      blankAnswers: [['80'], ['443']],
      contentVersion: 2,
    }
    const { result, mistakeAction } = regradeWithScoreProtection(oldPartial, fixedBlank, 5000)
    expect(result.status).toBe('correct')
    expect(result.score).toBe(1)
    expect(mistakeAction).toBe('recompute')
  })
})
