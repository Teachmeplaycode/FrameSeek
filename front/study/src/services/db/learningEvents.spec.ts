import { describe, expect, it } from 'vitest'
import type { KnowledgeStat, LearningEvent, LegacyBaselinePayload, MistakeEntry, ParsedQuestion, QuestionReviewStat } from '../../types'
import { createLearningEventId, reduceLearningEvents, sanitizeEventForQueue } from './learningEvents'

const SET_ID = 'set_sync_test'

function ev(overrides: Partial<LearningEvent> & Pick<LearningEvent, 'eventId' | 'questionId' | 'kind' | 'at' | 'payload'>): LearningEvent {
  return {
    studySetId: SET_ID,
    contentVersion: 1,
    ...overrides,
  }
}

describe('reduceLearningEvents (S2-1 cross-device incremental sync)', () => {
  it('converges identically across two offline devices with userAnswer, reason, note, variant, and recall', () => {
    const deviceA: LearningEvent[] = [
      ev({
        eventId: 'ev_a_wrong_1',
        questionId: 'q1',
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_a1', status: 'wrong', score: 0, userAnswer: 'B' },
      }),
      ev({
        eventId: 'ev_a_reason_1',
        questionId: 'q1',
        kind: 'mistake_meta',
        at: 1_200,
        payload: { reason: 'concept' },
      }),
      ev({
        eventId: 'ev_a_recall_1',
        questionId: 'k1',
        kind: 'recall_rating',
        at: 1_500,
        payload: { knowledgeId: 'k1', rating: 'good' },
      }),
    ]

    const deviceB: LearningEvent[] = [
      ev({
        eventId: 'ev_b_correct_1',
        questionId: 'q1',
        kind: 'attempt',
        at: 2_000,
        payload: { attemptId: 'att_b1', status: 'correct', score: 1, userAnswer: 'A' },
      }),
      ev({
        eventId: 'ev_b_note_1',
        questionId: 'q1',
        kind: 'mistake_meta',
        at: 2_100,
        payload: { note: '边界条件要特判 0' },
      }),
      ev({
        eventId: 'ev_b_variant_1',
        questionId: 'q1_var',
        kind: 'attempt',
        at: 2_500,
        payload: { attemptId: 'att_b2', status: 'correct', score: 1, userAnswer: 'C', derivedFrom: 'q1', originKind: 'source_variant' },
      }),
      ev({
        eventId: 'ev_b_recall_2',
        questionId: 'k1',
        kind: 'recall_rating',
        at: 3_000,
        payload: { knowledgeId: 'k1', rating: 'easy' },
      }),
    ]

    const mergedA = reduceLearningEvents(SET_ID, [...deviceA, ...deviceB, deviceA[0], deviceB[1]])
    const mergedB = reduceLearningEvents(SET_ID, [...[...deviceB].reverse(), ...[...deviceA].reverse()])

    expect(mergedA).toEqual(mergedB)

    const q1Stat = mergedA.reviewStats.find((s) => s.questionId === 'q1')
    expect(q1Stat).toMatchObject({
      attempts: 2,
      wrongCount: 1,
      correctCount: 1,
      correctStreak: 1,
      lastStatus: 'correct',
      lastScore: 1,
    })

    // Mistake carries synchronized userAnswer ('B'), both reason & note, and resolves via original + variant!
    const q1Mistake = mergedA.mistakes.find((m) => m.questionId === 'q1')
    expect(q1Mistake).toMatchObject({
      wrongCount: 1,
      lastAnswer: 'B',
      reason: 'concept',
      note: '边界条件要特判 0',
      variantAttempts: 1,
      variantPassed: 1,
      correctStreak: 2,
      resolved: true,
      resolvedAt: 2_500,
    })

    const k1 = mergedA.knowledgeStats.find((k) => k.knowledgeId === 'k1')
    expect(k1).toMatchObject({
      reviews: 2,
      lapses: 0,
      lastRating: 'easy',
      lastReviewedAt: 3_000,
    })
    expect(k1!.stability).toBeGreaterThan(3)
  })

  it('binds self_assess to its originating attemptId even when another device submits in between', () => {
    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_a_pending',
        questionId: 'q_subj',
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_a', status: 'review', score: 0, userAnswer: 'A answer' },
      }),
      ev({
        eventId: 'ev_b_wrong',
        questionId: 'q_subj',
        kind: 'attempt',
        at: 2_000,
        payload: { attemptId: 'att_b', status: 'wrong', score: 0, userAnswer: 'B wrong' },
      }),
      // Device A later self-assesses att_a as correct; att_b MUST remain wrong and latest!
      ev({
        eventId: 'ev_a_self_ok',
        questionId: 'q_subj',
        kind: 'self_assess',
        at: 3_000,
        payload: { attemptId: 'att_a', status: 'correct', score: 1 },
      }),
    ]

    const reduced = reduceLearningEvents(SET_ID, events)
    expect(reduced.reviewStats.find((s) => s.questionId === 'q_subj')).toMatchObject({
      attempts: 2,
      correctCount: 1,
      wrongCount: 1,
      reviewCount: 0,
      lastStatus: 'wrong',
      lastScore: 0,
      lastAttemptAt: 2_000,
      updatedAt: 3_000,
    })
    expect(reduced.mistakes.find((m) => m.questionId === 'q_subj')).toMatchObject({
      wrongCount: 1,
      lastAnswer: 'B wrong',
      resolved: false,
    })
  })

  it('is 100% idempotent on repeated replays over an immutable legacy baseline', () => {
    const legacyStat: QuestionReviewStat = {
      id: `${SET_ID}::q_legacy`,
      studySetId: SET_ID,
      questionId: 'q_legacy',
      attempts: 3,
      correctCount: 2,
      reviewCount: 0,
      wrongCount: 1,
      correctStreak: 1,
      lastStatus: 'correct',
      lastScore: 1,
      lastAttemptAt: 500,
      updatedAt: 500,
      followUp: { videos: [{ key: 'v1', playedAt: 400 }], retries: 1, passed: 1 },
    }
    const legacyMistake: MistakeEntry = {
      id: `${SET_ID}::q_legacy`,
      studySetId: SET_ID,
      questionId: 'q_legacy',
      wrongCount: 2,
      firstWrongAt: 200,
      lastWrongAt: 400,
      lastAnswer: '旧作答',
      lastStatus: 'wrong',
      lastScore: 0,
      note: '旧笔记',
      correctStreak: 0,
      resolved: false,
    }
    const legacyKnowledge: KnowledgeStat = {
      id: `${SET_ID}::k_legacy`,
      studySetId: SET_ID,
      knowledgeId: 'k_legacy',
      reviews: 2,
      lapses: 0,
      stability: 5,
      difficulty: 0.25,
      lastRating: 'good',
      lastReviewedAt: 500,
      dueAt: 500 + 5 * 86_400_000,
    }
    const immutableBaseline: LegacyBaselinePayload = {
      reviewStats: [legacyStat],
      mistakes: [legacyMistake],
      knowledgeStats: [legacyKnowledge],
    }

    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_wrong_legacy',
        questionId: 'q_legacy',
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_l1', status: 'wrong', score: 0, userAnswer: '错答' },
      }),
      ev({
        eventId: 'ev_recall_legacy',
        questionId: 'k_legacy',
        kind: 'recall_rating',
        at: 1_200,
        payload: { knowledgeId: 'k_legacy', rating: 'hard' },
      }),
    ]

    const firstPass = reduceLearningEvents(SET_ID, events, {
      baseline: immutableBaseline,
      currentReviewStats: [legacyStat],
      currentMistakes: [legacyMistake],
    })
    // Second replay using the mutated projections as currentReviewStats/currentMistakes,
    // while keeping the IMMUTABLE baseline unchanged, must match firstPass exactly!
    const secondPass = reduceLearningEvents(SET_ID, events, {
      baseline: immutableBaseline,
      currentReviewStats: firstPass.reviewStats,
      currentMistakes: firstPass.mistakes,
    })

    expect(secondPass).toEqual(firstPass)
    expect(secondPass.reviewStats.find((s) => s.questionId === 'q_legacy')).toMatchObject({
      attempts: 4,
      wrongCount: 2,
      correctCount: 2,
      followUp: legacyStat.followUp,
    })
    expect(secondPass.mistakes.find((m) => m.questionId === 'q_legacy')).toMatchObject({
      wrongCount: 3,
      lastAnswer: '错答',
    })
    expect(secondPass.knowledgeStats.find((k) => k.knowledgeId === 'k_legacy')?.reviews).toBe(3)
  })

  it('reconciles answer correction regrades (upgrading wrong to correct and protecting previous correct)', () => {
    const question: ParsedQuestion = {
      id: 'q_corr',
      type: 'choice',
      stem: '1 + 1 = ?',
      options: [
        { label: 'A', text: '1' },
        { label: 'B', text: '2' },
      ],
      answer: 'A',
      raw: '',
      confidence: 1,
      warnings: [],
      enabled: true,
    }

    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_att_wrong_before_fix',
        questionId: 'q_corr',
        contentVersion: 1,
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_1', status: 'wrong', score: 0, userAnswer: 'B' },
      }),
      ev({
        eventId: 'ev_corr_v2',
        questionId: 'q_corr',
        contentVersion: 2,
        kind: 'correction',
        at: 2_000,
        payload: {
          answer: 'B',
          explanation: '1+1=2',
          regradedAttempts: [{ attemptId: 'att_1', status: 'correct', score: 1 }],
        },
      }),
    ]

    const reduced = reduceLearningEvents(SET_ID, events, { questions: [question] })
    expect(reduced.reviewStats.find((s) => s.questionId === 'q_corr')).toMatchObject({
      attempts: 1,
      correctCount: 1,
      wrongCount: 0,
      lastStatus: 'correct',
      lastScore: 1,
    })
    // Stale mistake is removed when its only wrong attempt was corrected to right!
    expect(reduced.mistakes.find((m) => m.questionId === 'q_corr')).toBeUndefined()
    expect(reduced.removedMistakeIds).toContain(`${SET_ID}::q_corr`)
    expect(reduced.corrections.get('q_corr')).toEqual({
      answer: 'B',
      explanation: '1+1=2',
      contentVersion: 2,
      at: 2_000,
    })
  })

  it('respects mistake removal tombstones and allows reopening only on a subsequent wrong attempt', () => {
    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_w1',
        questionId: 'q_rm',
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_r1', status: 'wrong', score: 0, userAnswer: 'X' },
      }),
      ev({
        eventId: 'ev_rm1',
        questionId: 'q_rm',
        kind: 'mistake_meta',
        at: 2_000,
        payload: { removed: true },
      }),
    ]

    const afterRemove = reduceLearningEvents(SET_ID, events)
    expect(afterRemove.mistakes.find((m) => m.questionId === 'q_rm')).toBeUndefined()
    expect(afterRemove.removedMistakeIds).toContain(`${SET_ID}::q_rm`)

    // A later wrong attempt reopens it cleanly.
    const afterReWrong = reduceLearningEvents(SET_ID, [
      ...events,
      ev({
        eventId: 'ev_w2',
        questionId: 'q_rm',
        kind: 'attempt',
        at: 3_000,
        payload: { attemptId: 'att_r2', status: 'wrong', score: 0, userAnswer: 'Y' },
      }),
    ])
    expect(afterReWrong.mistakes.find((m) => m.questionId === 'q_rm')).toMatchObject({
      wrongCount: 1,
      lastAnswer: 'Y',
      resolved: false,
    })
    expect(afterReWrong.removedMistakeIds).not.toContain(`${SET_ID}::q_rm`)
  })

  it('clamps oversized mistake notes and user answers before enqueueing', () => {
    const oversizedNote = sanitizeEventForQueue({
      studySetId: SET_ID,
      questionId: 'q_note',
      contentVersion: 1,
      kind: 'mistake_meta',
      at: 1_000,
      payload: { note: 'a'.repeat(3500) },
    })
    expect((oversizedNote.payload as { note: string }).note.length).toBe(2000)

    const oversizedAnswer = sanitizeEventForQueue({
      studySetId: SET_ID,
      questionId: 'q_ans',
      contentVersion: 1,
      kind: 'attempt',
      at: 1_000,
      payload: { status: 'wrong', score: 0, userAnswer: 'x'.repeat(2500) },
    })
    expect((oversizedAnswer.payload as { userAnswer: string }).userAnswer.length).toBe(1000)
  })

  it('applies correction regrades to legacy baseline history and prefers current followUp over baseline copy', () => {
    const legacyStat: QuestionReviewStat = {
      id: `${SET_ID}::q_old`,
      studySetId: SET_ID,
      questionId: 'q_old',
      attempts: 1,
      correctCount: 0,
      reviewCount: 0,
      wrongCount: 1,
      correctStreak: 0,
      lastStatus: 'wrong',
      lastScore: 0,
      lastAttemptAt: 400,
      updatedAt: 400,
      followUp: { videos: [{ key: 'v1', playedAt: 400 }], retries: 1, passed: 0 },
    }
    const currentStatWithNewerFollowUp: QuestionReviewStat = {
      ...legacyStat,
      followUp: { videos: [{ key: 'v1', playedAt: 400 }, { key: 'v2', playedAt: 900 }], retries: 3, passed: 2 },
    }
    const legacyMistake: MistakeEntry = {
      id: `${SET_ID}::q_old`,
      studySetId: SET_ID,
      questionId: 'q_old',
      wrongCount: 1,
      firstWrongAt: 400,
      lastWrongAt: 400,
      lastAnswer: 'B',
      lastStatus: 'wrong',
      lastScore: 0,
      note: '',
      correctStreak: 0,
      resolved: false,
    }
    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_fix_legacy',
        questionId: 'q_old',
        contentVersion: 2,
        kind: 'correction',
        at: 1_000,
        payload: {
          answer: 'B',
          regradedAttempts: [{ attemptId: 'att_legacy_1', status: 'correct', score: 1 }],
        },
      }),
    ]

    // Case 1: baseline carries legacyAttempts (full fidelity)
    const withLegacyAttempts = reduceLearningEvents(SET_ID, events, {
      baseline: {
        reviewStats: [legacyStat],
        mistakes: [legacyMistake],
        knowledgeStats: [],
        legacyAttempts: [{ attemptId: 'att_legacy_1', questionId: 'q_old', at: 400, status: 'wrong', score: 0, userAnswer: 'B' }],
      },
      currentReviewStats: [currentStatWithNewerFollowUp],
    })
    expect(withLegacyAttempts.reviewStats.find((s) => s.questionId === 'q_old')).toMatchObject({
      attempts: 1,
      correctCount: 1,
      wrongCount: 0,
      lastStatus: 'correct',
      followUp: currentStatWithNewerFollowUp.followUp,
    })
    expect(withLegacyAttempts.mistakes.find((m) => m.questionId === 'q_old')).toBeUndefined()
    expect(withLegacyAttempts.removedMistakeIds).toContain(`${SET_ID}::q_old`)

    // Case 2: baseline without legacyAttempts still updates counts & preserves current followUp
    const withoutLegacyAttempts = reduceLearningEvents(SET_ID, events, {
      baseline: {
        reviewStats: [legacyStat],
        mistakes: [legacyMistake],
        knowledgeStats: [],
      },
      currentReviewStats: [currentStatWithNewerFollowUp],
    })
    expect(withoutLegacyAttempts.reviewStats.find((s) => s.questionId === 'q_old')).toMatchObject({
      attempts: 1,
      correctCount: 1,
      wrongCount: 0,
      lastStatus: 'correct',
      followUp: currentStatWithNewerFollowUp.followUp,
    })
    expect(withoutLegacyAttempts.mistakes.find((m) => m.questionId === 'q_old')).toBeUndefined()
  })

  it('regrades remote subjective attempts identically even after studySet.questions already has the corrected answer', () => {
    const preSaveQuestion: ParsedQuestion = {
      id: 'q_short',
      type: 'short',
      stem: '简述闭包',
      options: [],
      answer: '旧参考答案',
      raw: '',
      confidence: 1,
      warnings: [],
      enabled: true,
    }
    const postSaveQuestion: ParsedQuestion = {
      ...preSaveQuestion,
      answer: '新参考答案',
      contentVersion: 2,
    }
    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_remote_wrong',
        questionId: 'q_short',
        contentVersion: 1,
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_remote', status: 'wrong', score: 0, userAnswer: '函数记住了词法作用域' },
      }),
      ev({
        eventId: 'ev_fix_short',
        questionId: 'q_short',
        contentVersion: 2,
        kind: 'correction',
        at: 2_000,
        payload: { answer: '新参考答案', answerChanged: true },
      }),
    ]

    const firstReplay = reduceLearningEvents(SET_ID, events, { questions: [preSaveQuestion] })
    const secondReplay = reduceLearningEvents(SET_ID, events, { questions: [postSaveQuestion] })
    expect(secondReplay).toEqual(firstReplay)
    expect(secondReplay.reviewStats.find((s) => s.questionId === 'q_short')).toMatchObject({
      attempts: 1,
      reviewCount: 1,
      wrongCount: 0,
      lastStatus: 'review',
    })
  })

  it('enforces final UTF-8 byte budget on multibyte correction payloads and preserves within-round result ordering', () => {
    const multibyteCorrection = sanitizeEventForQueue({
      studySetId: SET_ID,
      questionId: 'q_cn',
      contentVersion: 2,
      kind: 'correction',
      at: 2_000,
      payload: {
        answer: '中'.repeat(2000),
        explanation: '解'.repeat(4000),
      },
    })
    expect(new TextEncoder().encode(JSON.stringify(multibyteCorrection.payload)).length).toBeLessThanOrEqual(16000)

    // Same-timestamp round: original (index 0, correct) then variant (index 1, wrong)
    // must leave parent mistake streak at 0 regardless of random suffix.
    const roundAt = 5_000
    const events: LearningEvent[] = [
      ev({
        eventId: createLearningEventId('ev', 0, 1_000),
        questionId: 'q_parent',
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_0', status: 'wrong', score: 0, userAnswer: 'wrong' },
      }),
      ev({
        eventId: createLearningEventId('ev', 0, roundAt),
        questionId: 'q_parent',
        kind: 'attempt',
        at: roundAt,
        payload: { attemptId: 'att_1', status: 'correct', score: 1, userAnswer: 'right' },
      }),
      ev({
        eventId: createLearningEventId('ev', 1, roundAt),
        questionId: 'q_var',
        kind: 'attempt',
        at: roundAt,
        payload: { attemptId: 'att_1', status: 'wrong', score: 0, userAnswer: 'bad', derivedFrom: 'q_parent', originKind: 'source_variant' },
      }),
    ]
    const reduced = reduceLearningEvents(SET_ID, events)
    expect(reduced.mistakes.find((m) => m.questionId === 'q_parent')).toMatchObject({
      correctStreak: 0,
      resolved: false,
      variantAttempts: 1,
    })
  })

  it('preserves legacy annotations after correction, replays legacy variants for touched parents, and keeps hintsUsed on regrade', () => {
    const legacyMistake: MistakeEntry = {
      id: `${SET_ID}::q_ann`,
      studySetId: SET_ID,
      questionId: 'q_ann',
      wrongCount: 1,
      firstWrongAt: 400,
      lastWrongAt: 400,
      lastAnswer: 'B',
      lastStatus: 'wrong',
      lastScore: 0,
      reason: 'concept',
      note: '保留这条错题笔记',
      correctStreak: 0,
      resolved: false,
    }
    const qAnn: ParsedQuestion = {
      id: 'q_ann',
      type: 'choice',
      stem: '1 + 1 = ?',
      options: [{ label: 'A', text: '1' }, { label: 'B', text: '2' }],
      answer: 'A',
      raw: '',
      confidence: 1,
      warnings: [],
      enabled: true,
    }

    // 1. Legacy annotated mistake corrected to right retains resolved annotated card & respects hintsUsed (0.85)
    const afterCorr = reduceLearningEvents(SET_ID, [
      ev({
        eventId: 'ev_corr_ann',
        questionId: 'q_ann',
        contentVersion: 2,
        kind: 'correction',
        at: 2_000,
        payload: { answer: 'B', answerChanged: true },
      }),
    ], {
      baseline: {
        reviewStats: [],
        mistakes: [legacyMistake],
        knowledgeStats: [],
        legacyAttempts: [{ attemptId: 'att_hint', questionId: 'q_ann', at: 400, status: 'wrong', score: 0, userAnswer: 'B', hintsUsed: 1 }],
      },
      questions: [qAnn],
    })
    expect(afterCorr.reviewStats.find((s) => s.questionId === 'q_ann')?.lastScore).toBeCloseTo(0.85, 4)
    expect(afterCorr.mistakes.find((m) => m.questionId === 'q_ann')).toMatchObject({
      reason: 'concept',
      note: '保留这条错题笔记',
      wrongCount: 0,
      resolved: true,
    })

    // 2. Legacy variant pass contributes to touched parent mistake mastery even without new events on the variant
    const afterParentCorrect = reduceLearningEvents(SET_ID, [
      ev({
        eventId: 'ev_parent_ok',
        questionId: 'q_p',
        kind: 'attempt',
        at: 2_000,
        payload: { attemptId: 'att_p2', status: 'correct', score: 1, userAnswer: 'A' },
      }),
    ], {
      baseline: {
        reviewStats: [],
        mistakes: [],
        knowledgeStats: [],
        legacyAttempts: [
          { attemptId: 'att_p1', questionId: 'q_p', at: 500, status: 'wrong', score: 0, userAnswer: 'B' },
          { attemptId: 'att_v1', questionId: 'q_v', at: 900, status: 'correct', score: 1, userAnswer: 'A', derivedFrom: 'q_p', originKind: 'source_variant' },
        ],
      },
    })
    expect(afterParentCorrect.mistakes.find((m) => m.questionId === 'q_p')).toMatchObject({
      correctStreak: 2,
      resolved: true,
      variantAttempts: 1,
      variantPassed: 1,
    })
  })

  it('respects explicit annotation clears, pre-event removals, chained correction explanations, and test-backed code verdicts', () => {
    const legacyRemovedStat: QuestionReviewStat = {
      id: `${SET_ID}::q_pre_rm`,
      studySetId: SET_ID,
      questionId: 'q_pre_rm',
      attempts: 1,
      correctCount: 0,
      reviewCount: 0,
      wrongCount: 1,
      correctStreak: 0,
      lastStatus: 'wrong',
      lastScore: 0,
      lastAttemptAt: 300,
      updatedAt: 300,
    }
    const legacyAnnotated: MistakeEntry = {
      id: `${SET_ID}::q_clr`,
      studySetId: SET_ID,
      questionId: 'q_clr',
      wrongCount: 1,
      firstWrongAt: 300,
      lastWrongAt: 300,
      lastAnswer: 'X',
      lastStatus: 'wrong',
      lastScore: 0,
      reason: 'careless',
      note: '旧笔记',
      correctStreak: 0,
      resolved: false,
    }
    const codeQ: ParsedQuestion = {
      id: 'q_code',
      type: 'code',
      stem: '输出 a+b',
      options: [],
      answer: 'print(a+b)',
      programming: { language: 'python', tests: [{ input: '1 2', expected: '3', public: true }] },
      raw: '',
      confidence: 1,
      warnings: [],
      enabled: true,
    }

    const reduced = reduceLearningEvents(SET_ID, [
      // Pre-event removed mistake gets a later correct attempt -> stays absent from mistakes
      ev({
        eventId: 'ev_pre_rm_ok',
        questionId: 'q_pre_rm',
        kind: 'attempt',
        at: 1_000,
        payload: { attemptId: 'att_ok', status: 'correct', score: 1, userAnswer: 'A' },
      }),
      // Legacy annotated mistake explicitly clears reason and note
      ev({
        eventId: 'ev_clr_meta',
        questionId: 'q_clr',
        kind: 'mistake_meta',
        at: 1_100,
        payload: { reason: null, note: '' },
      }),
      // Chained corrections: v2 sets explanation, v3 changes answer only -> keeps v2 explanation
      ev({
        eventId: 'ev_chain_v2',
        questionId: 'q_chain',
        contentVersion: 2,
        kind: 'correction',
        at: 1_200,
        payload: { answer: 'B', explanation: '详细解析' },
      }),
      ev({
        eventId: 'ev_chain_v3',
        questionId: 'q_chain',
        contentVersion: 3,
        kind: 'correction',
        at: 1_300,
        payload: { answer: 'C' },
      }),
      // Test-backed programming wrong attempt stays wrong after reference-only correction
      ev({
        eventId: 'ev_code_w',
        questionId: 'q_code',
        contentVersion: 1,
        kind: 'attempt',
        at: 1_400,
        payload: { attemptId: 'att_code', status: 'wrong', score: 0, userAnswer: 'print(0)', codeTested: true },
      }),
      ev({
        eventId: 'ev_code_fix',
        questionId: 'q_code',
        contentVersion: 2,
        kind: 'correction',
        at: 1_500,
        payload: { answer: 'print(int(a)+int(b))', answerChanged: true },
      }),
    ], {
      baseline: {
        reviewStats: [legacyRemovedStat],
        mistakes: [legacyAnnotated],
        knowledgeStats: [],
        legacyAttempts: [
          { attemptId: 'att_pre_rm', questionId: 'q_pre_rm', at: 300, status: 'wrong', score: 0, userAnswer: 'B' },
          { attemptId: 'att_clr', questionId: 'q_clr', at: 300, status: 'wrong', score: 0, userAnswer: 'X' },
        ],
      },
      questions: [codeQ],
    })

    expect(reduced.mistakes.find((m) => m.questionId === 'q_pre_rm')).toBeUndefined()
    expect(reduced.mistakes.find((m) => m.questionId === 'q_clr')).toMatchObject({ reason: undefined, note: '' })
    expect(reduced.corrections.get('q_chain')).toEqual({
      answer: 'C',
      explanation: '详细解析',
      contentVersion: 3,
      at: 1_300,
    })
    expect(reduced.reviewStats.find((s) => s.questionId === 'q_code')).toMatchObject({
      wrongCount: 1,
      lastStatus: 'wrong',
    })
  })
})
