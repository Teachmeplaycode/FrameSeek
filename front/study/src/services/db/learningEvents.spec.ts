import { describe, expect, it } from 'vitest'
import type { KnowledgeStat, LearningEvent, MistakeEntry, QuestionReviewStat } from '../../types'
import { reduceLearningEvents } from './learningEvents'

const SET_ID = 'set_sync_test'

function ev(overrides: Partial<LearningEvent> & Pick<LearningEvent, 'eventId' | 'questionId' | 'kind' | 'at' | 'payload'>): LearningEvent {
  return {
    studySetId: SET_ID,
    contentVersion: 1,
    ...overrides,
  }
}

describe('reduceLearningEvents (S2-1 cross-device incremental sync)', () => {
  it('converges identically across two offline devices regardless of delivery order or duplicates', () => {
    const deviceA: LearningEvent[] = [
      ev({
        eventId: 'ev_a_wrong_1',
        questionId: 'q1',
        kind: 'attempt',
        at: 1_000,
        payload: { status: 'wrong', score: 0 },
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
        payload: { status: 'correct', score: 1 },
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
        payload: { status: 'correct', score: 1, derivedFrom: 'q1', originKind: 'source_variant' },
      }),
      ev({
        eventId: 'ev_b_recall_2',
        questionId: 'k1',
        kind: 'recall_rating',
        at: 3_000,
        payload: { knowledgeId: 'k1', rating: 'easy' },
      }),
    ]

    // Order 1: A then B, with duplicated events from retry
    const mergedA = reduceLearningEvents(SET_ID, [...deviceA, ...deviceB, deviceA[0], deviceB[1]])
    // Order 2: B reversed then A reversed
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

    // Parent mistake q1 keeps BOTH reason (from A) and note (from B), and resolves via original + variant!
    const q1Mistake = mergedA.mistakes.find((m) => m.questionId === 'q1')
    expect(q1Mistake).toMatchObject({
      wrongCount: 1,
      reason: 'concept',
      note: '边界条件要特判 0',
      variantAttempts: 1,
      variantPassed: 1,
      correctStreak: 2,
      resolved: true,
      resolvedAt: 2_500,
    })

    // Knowledge recall curve deterministically replayed both ratings in chronological order.
    const k1 = mergedA.knowledgeStats.find((k) => k.knowledgeId === 'k1')
    expect(k1).toMatchObject({
      reviews: 2,
      lapses: 0,
      lastRating: 'easy',
      lastReviewedAt: 3_000,
    })
    expect(k1!.stability).toBeGreaterThan(3)
  })

  it('replaces preceding attempt outcome on self_assess without double-counting attempts', () => {
    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_attempt_review',
        questionId: 'q_subj',
        kind: 'attempt',
        at: 1_000,
        payload: { status: 'review', score: 0 },
      }),
      ev({
        eventId: 'ev_self_correct',
        questionId: 'q_subj',
        kind: 'self_assess',
        at: 1_100,
        payload: { status: 'correct', score: 1 },
      }),
      ev({
        eventId: 'ev_self_unattempted',
        questionId: 'q_skip',
        kind: 'self_assess',
        at: 1_200,
        payload: { status: 'wrong', score: 0 },
      }),
    ]

    const reduced = reduceLearningEvents(SET_ID, events)
    expect(reduced.reviewStats.find((s) => s.questionId === 'q_subj')).toMatchObject({
      attempts: 1,
      correctCount: 1,
      reviewCount: 0,
      wrongCount: 0,
      lastStatus: 'correct',
      lastScore: 1,
    })
    expect(reduced.reviewStats.find((s) => s.questionId === 'q_skip')).toMatchObject({
      attempts: 1,
      wrongCount: 1,
      lastStatus: 'wrong',
    })
    expect(reduced.mistakes.find((m) => m.questionId === 'q_skip')?.wrongCount).toBe(1)
  })

  it('keeps highest contentVersion correction and preserves legacy pre-event baselines', () => {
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

    const events: LearningEvent[] = [
      ev({
        eventId: 'ev_meta_legacy',
        questionId: 'q_legacy',
        kind: 'mistake_meta',
        at: 1_000,
        payload: { reason: 'reading', note: '新笔记' },
      }),
      ev({
        eventId: 'ev_attempt_legacy',
        questionId: 'q_legacy',
        kind: 'attempt',
        at: 1_100,
        payload: { status: 'correct', score: 1 },
      }),
      ev({
        eventId: 'ev_recall_legacy',
        questionId: 'k_legacy',
        kind: 'recall_rating',
        at: 1_200,
        payload: { knowledgeId: 'k_legacy', rating: 'hard' },
      }),
      ev({
        eventId: 'ev_corr_v2',
        questionId: 'q_corr',
        contentVersion: 2,
        kind: 'correction',
        at: 2_000,
        payload: { answer: 'B', explanation: '更正为 B' },
      }),
      ev({
        eventId: 'ev_corr_v3',
        questionId: 'q_corr',
        contentVersion: 3,
        kind: 'correction',
        at: 1_900,
        payload: { answer: 'C', explanation: '最终确认 C' },
      }),
    ]

    const reduced = reduceLearningEvents(SET_ID, events, {
      reviewStats: [legacyStat],
      mistakes: [legacyMistake],
      knowledgeStats: [legacyKnowledge],
    })

    // Legacy counts & followUp preserved and incremented by new event.
    expect(reduced.reviewStats.find((s) => s.questionId === 'q_legacy')).toMatchObject({
      attempts: 4,
      correctCount: 3,
      wrongCount: 1,
      followUp: legacyStat.followUp,
    })
    expect(reduced.mistakes.find((m) => m.questionId === 'q_legacy')).toMatchObject({
      wrongCount: 2,
      lastAnswer: '旧作答',
      reason: 'reading',
      note: '新笔记',
      correctStreak: 1,
    })
    expect(reduced.knowledgeStats.find((k) => k.knowledgeId === 'k_legacy')?.reviews).toBe(3)

    // Higher contentVersion wins even if its client clock was slightly earlier.
    expect(reduced.corrections.get('q_corr')).toEqual({
      answer: 'C',
      explanation: '最终确认 C',
      contentVersion: 3,
      at: 1_900,
    })
  })
})
