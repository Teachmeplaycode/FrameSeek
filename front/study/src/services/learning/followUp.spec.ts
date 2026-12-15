import { expect, it } from 'vitest'
import type { QuestionReviewStat } from '../../types'
import { questionEvidence } from '../knowledge/mastery'
import { followUp } from './followUp'
import { makeLruVariant } from './variant'

const wrong: QuestionReviewStat = {
  id: 's::q', studySetId: 's', questionId: 'q', attempts: 1, correctCount: 0, reviewCount: 0,
  wrongCount: 1, correctStreak: 0, lastStatus: 'wrong', lastScore: 0, lastAttemptAt: 1, updatedAt: 1,
}

it('看视频和点“有帮助”不加分', () => {
  const at = 1_000
  const before = questionEvidence(wrong)
  const snap = structuredClone(wrong)
  const stat = followUp(
    followUp(wrong, { type: 'played', key: 'v' }, at),
    { type: 'feedback', key: 'v', feedback: 'helpful' }, at + 1,
  )
  expect(wrong).toEqual(snap)
  expect(questionEvidence(stat)).toEqual(before)
  expect(stat.followUp?.videos.some(v => v.key === 'v' && v.playedAt === at)).toBe(true)
  expect(stat.followUp?.videos.some(v => v.key === 'v' && v.feedback === 'helpful')).toBe(true)
})

it('credits actual answers once, without rewriting the original grade or resolving the mistake', () => {
  const event = { type: 'retry', seed: 0, choice: makeLruVariant(0).answer } as const
  const right = followUp(wrong, event, 4)
  expect(questionEvidence(right)).toBeGreaterThan(questionEvidence(wrong))
  expect(right).toMatchObject({ ...wrong, followUp: { retries: 1, passed: 1 } })
  expect(() => followUp(right, event, 5)).toThrow()
  expect(() => followUp(right, { ...event, seed: 1, choice: -1 }, 5)).toThrow()
  const missed = followUp(right, { ...event, seed: 1, choice: makeLruVariant(1).accesses[0] }, 6)
  expect(questionEvidence(missed)).toBeLessThan(questionEvidence(right))
  expect(missed.followUp?.passed).toBe(1)
})

it('allows withdrawing a vote without erasing the playback and bounds local history', () => {
  let stat = followUp(wrong, { type: 'feedback', key: 'v', feedback: 'irrelevant' }, 1)
  stat = followUp(stat, { type: 'played', key: 'v' }, 2)
  stat = followUp(stat, { type: 'feedback', key: 'v' }, 3)
  expect(stat.followUp?.videos).toEqual([{ key: 'v', playedAt: 2 }])
  for (let n = 0; n < 30; n++) stat = followUp(stat, { type: 'played', key: String(n) }, 4 + n)
  expect(stat.followUp?.videos).toHaveLength(24)
  expect(stat.followUp?.videos[0].key).toBe('29')
})
