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

  it('reapplies existing hint penalties when correcting objective questions', () => {
    const base = makeChoice({ answer: 'B' })
    const hintedCorrect: GradedQuestion = {
      question: { ...base, sourceType: 'choice' },
      userAnswer: 'B',
      expectedAnswer: 'B',
      score: 0.85,
      hintsUsed: 1,
      status: 'correct',
      detail: '回答正确 · 使用 1 次提示',
    }
    const { result } = regradeWithScoreProtection(hintedCorrect, { ...base, explanation: '补充解析', contentVersion: 2 }, 6000)
    expect(result.status).toBe('correct')
    expect(result.score).toBeCloseTo(0.85, 5)
    expect(result.hintsUsed).toBe(1)
  })

  it('recognizes choice reading, passage_cloze, and exact-key vocabulary questions as objective', () => {
    const readingChoice: ParsedQuestion = {
      id: 'q_read_choice',
      type: 'reading',
      passage: 'A short passage.',
      stem: 'What is the main idea?',
      options: [{ label: 'A', text: 'Idea A' }, { label: 'B', text: 'Idea B' }],
      answer: 'A',
      raw: 'reading',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const vocabExact: ParsedQuestion = {
      id: 'q_vocab',
      type: 'vocabulary',
      stem: 'Translate "apple"',
      options: [],
      answer: '苹果',
      raw: 'vocab',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const openReading: ParsedQuestion = {
      id: 'q_read_open',
      type: 'reading',
      passage: 'A short passage.',
      stem: 'Summarize the author attitude in your own words.',
      options: [],
      answer: 'Optimistic yet cautious.',
      raw: 'open reading',
      confidence: 1,
      warnings: [],
      enabled: true,
    }

    const oldWrongReading: GradedQuestion = {
      question: { ...readingChoice, sourceType: 'reading' },
      userAnswer: 'B',
      expectedAnswer: 'A',
      score: 0,
      status: 'wrong',
      detail: '回答错误',
    }
    const readingRes = regradeWithScoreProtection(oldWrongReading, { ...readingChoice, answer: 'B', contentVersion: 2 }, 7000)
    expect(readingRes.result.status).toBe('correct')
    expect(readingRes.result.score).toBe(1)

    const oldWrongVocab: GradedQuestion = {
      question: { ...vocabExact, sourceType: 'vocabulary' },
      userAnswer: 'apple',
      expectedAnswer: '苹果',
      score: 0,
      status: 'wrong',
      detail: '回答错误',
    }
    const vocabRes = regradeWithScoreProtection(oldWrongVocab, { ...vocabExact, answer: 'apple', contentVersion: 2 }, 7100)
    expect(vocabRes.result.status).toBe('correct')
    expect(vocabRes.result.score).toBe(1)

    const oldPartialOpen: GradedQuestion = {
      question: { ...openReading, sourceType: 'reading' },
      userAnswer: 'Positive.',
      expectedAnswer: 'Optimistic yet cautious.',
      score: 0.6,
      status: 'partial',
      detail: 'AI 判题',
    }
    const openRes = regradeWithScoreProtection(oldPartialOpen, { ...openReading, answer: 'Positive and hopeful.', contentVersion: 2 }, 7200)
    expect(openRes.result.status).toBe('review')
    expect(openRes.result.score).toBe(0.6)
  })

  it('invalidates stale generated cloze keys instead of grading against the old cloze blanks', () => {
    const baseShort: ParsedQuestion = {
      id: 'q_cloze_gen',
      type: 'short',
      stem: '简述 TCP 握手',
      options: [],
      answer: '三次握手建立可靠连接',
      raw: '简述 TCP 握手',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const existingCloze: GradedQuestion = {
      question: {
        ...baseShort,
        type: 'cloze',
        sourceType: 'short',
        cloze: {
          text: '___建立可靠连接',
          blanks: [{ id: 'b1', answer: '三次握手' }],
        },
      },
      userAnswer: ['四次挥手'],
      expectedAnswer: '三次握手',
      score: 0,
      status: 'wrong',
      detail: '回答错误',
    }
    const { result } = regradeWithScoreProtection(
      existingCloze,
      { ...baseShort, answer: '通过 SYN 和 ACK 完成连接建立', contentVersion: 2 },
      7300,
    )
    expect(result.question.cloze).toBeUndefined()
    expect(result.expectedAnswer).toBe('通过 SYN 和 ACK 完成连接建立')
    expect(result.status).toBe('review')

    // Explanation-only edit keeps the valid generated cloze intact
    const sameAnswer = regradeWithScoreProtection(
      existingCloze,
      { ...baseShort, explanation: '仅补充解析', contentVersion: 2 },
      7350,
    )
    expect(sameAnswer.result.question.cloze?.blanks[0]?.answer).toBe('三次握手')
    expect(sameAnswer.result.status).toBe('wrong')

    // Propagates confirmed answerSource so previously ai/missing vocabulary keys grade objectively
    const aiVocab: ParsedQuestion = {
      id: 'q_vocab_ai',
      type: 'vocabulary',
      stem: 'Translate "book"',
      options: [],
      answer: '书本',
      answerSource: 'ai',
      raw: 'vocab',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const oldAiVocabRes: GradedQuestion = {
      question: { ...aiVocab, sourceType: 'vocabulary' },
      userAnswer: 'book',
      expectedAnswer: '书本',
      score: 0,
      status: 'review',
      detail: '缺少完整的参考答案',
    }
    const confirmedVocab = regradeWithScoreProtection(
      oldAiVocabRes,
      { ...aiVocab, answer: 'book', answerSource: 'source', contentVersion: 2 },
      7400,
    )
    expect(confirmedVocab.result.question.answerSource).toBe('source')
    expect(confirmedVocab.result.status).toBe('correct')
    expect(confirmedVocab.result.score).toBe(1)
  })

  it('clears stale codeReview on reference change and keeps score-protected subjective results in round score', async () => {
    const { isScoreIncluded, summarizeScore } = await import('../grading/grader')
    const codeQ: ParsedQuestion = {
      id: 'q_code_corr',
      type: 'code',
      stem: 'Write add(a, b)',
      options: [],
      answer: 'return a + b',
      raw: 'code',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const oldCodeRes: GradedQuestion = {
      question: { ...codeQ, sourceType: 'code' },
      userAnswer: 'return a - b',
      expectedAnswer: 'return a + b',
      score: 0.6,
      status: 'partial',
      detail: 'AI 评判 60 分',
      codeReview: {
        verdict: 'partial',
        score: 60,
        summary: '符号错误',
        requirements: [],
        issues: [],
        suggestion: '',
        run: null,
        model: 'm',
        reviewedAt: 1,
        source: 'return a - b',
        language: 'python',
      },
    }
    const codeUpdated = regradeWithScoreProtection(oldCodeRes, { ...codeQ, answer: 'return a - b', contentVersion: 2 }, 7500)
    expect(codeUpdated.result.codeReview).toBeUndefined()
    expect(codeUpdated.result.status).toBe('review')
    expect(codeUpdated.result.score).toBe(0.6)

    const openReading: ParsedQuestion = {
      id: 'q_read_prot',
      type: 'reading',
      passage: 'Passage text.',
      stem: 'Explain the theme.',
      options: [],
      answer: 'Old theme',
      raw: 'reading',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const fullReadingRes: GradedQuestion = {
      question: { ...openReading, sourceType: 'reading' },
      userAnswer: 'Old theme',
      expectedAnswer: 'Old theme',
      score: 1,
      status: 'correct',
      detail: 'AI 判题',
      languageReview: { score: 100, summary: '准确', referenceAnswer: 'Old theme', issues: [], model: 'm' },
    }
    const wrongChoice: GradedQuestion = {
      question: { ...makeChoice({ answer: 'A' }), sourceType: 'choice' },
      userAnswer: 'B',
      expectedAnswer: 'A',
      score: 0,
      status: 'wrong',
      detail: '回答错误',
    }
    const protectedReading = regradeWithScoreProtection(fullReadingRes, { ...openReading, answer: 'New theme', contentVersion: 2 }, 7600)
    expect(protectedReading.result.languageReview).toBeUndefined()
    expect(protectedReading.result.correction?.scoreProtected).toBe(true)
    expect(isScoreIncluded(protectedReading.result)).toBe(true)
    expect(summarizeScore([protectedReading.result, wrongChoice])).toBe(50)

    // Explanation-only edit on a partially credited subjective answer keeps its grade intact
    const partialReadingRes: GradedQuestion = {
      ...fullReadingRes,
      score: 0.6,
      status: 'partial',
      languageReview: { score: 60, summary: '部分准确', referenceAnswer: 'Old theme', issues: [], model: 'm' },
    }
    const explOnly = regradeWithScoreProtection(partialReadingRes, { ...openReading, explanation: '补充解析', contentVersion: 2 }, 7700)
    expect(explOnly.result.status).toBe('partial')
    expect(explOnly.result.score).toBe(0.6)
    expect(explOnly.result.languageReview?.score).toBe(60)
    expect(explOnly.mistakeAction).toBe('none')

    // Test-backed code verdict stays authoritative even if textual reference changes
    const testBackedCode: GradedQuestion = {
      question: { ...codeQ, sourceType: 'code' },
      userAnswer: 'return a - b',
      expectedAnswer: 'return a + b',
      score: 0.5,
      status: 'partial',
      detail: '部分通过 · 1/2 个用例',
      codeResult: { verdict: 'wrong_answer', passed: 1, total: 2, durationMs: 12, cases: [] },
    }
    const codeTestKept = regradeWithScoreProtection(testBackedCode, { ...codeQ, answer: 'return a + b  # alt', contentVersion: 2 }, 7800)
    expect(codeTestKept.result.status).toBe('partial')
    expect(codeTestKept.result.score).toBe(0.5)
    expect(codeTestKept.mistakeAction).toBe('none')

    // Repeated corrections on a pending subjective answer preserve previousStatus floor and clear aiFeedbackOnly
    const firstCorr = regradeWithScoreProtection(
      { ...partialReadingRes, aiFeedbackOnly: true },
      { ...openReading, answer: 'Second theme', contentVersion: 2 },
      7900,
    )
    expect(firstCorr.result.aiFeedbackOnly).toBeUndefined()
    expect(firstCorr.result.status).toBe('review')
    expect(firstCorr.result.correction?.previousStatus).toBe('partial')
    const secondCorr = regradeWithScoreProtection(
      firstCorr.result,
      { ...openReading, answer: 'Third theme', contentVersion: 3 },
      8000,
    )
    expect(secondCorr.result.correction?.previousStatus).toBe('partial')
    expect(secondCorr.result.correction?.previousScore).toBe(0.6)
  })
})
