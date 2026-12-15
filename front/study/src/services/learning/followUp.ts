import type { QuestionReviewStat } from '../../types'
import { makeLruVariant } from './variant'

export type Feedback = 'helpful' | 'irrelevant'
export type ReviewEvent =
  | { type: 'played'; key: string }
  | { type: 'feedback'; key: string; feedback?: Feedback }
  | { type: 'retry'; seed: number; choice: number }

/** No page text, video transcripts or student workings go into this history. */
export function followUp(stat: QuestionReviewStat, event: ReviewEvent, at: number): QuestionReviewStat {
  const next = { videos: [], retries: 0, passed: 0, ...stat.followUp }
  if (event.type === 'retry') {
    const { seed, choice } = event
    if (seed !== next.retries) throw new Error('这道变式已经提交，请重新打开复盘。')
    const variant = makeLruVariant(seed)
    if (!variant.options.includes(choice)) throw new Error('请选择一个页号。')
    next.lastRetry = { seed, choice, at }
    next.retries++
    next.passed += Number(choice === variant.answer)
  } else {
    const key = event.key
    const video = { ...next.videos.find(item => item.key === key), key }
    if (event.type === 'played') video.playedAt = at
    else video.feedback = event.feedback
    next.videos = [video, ...next.videos.filter(item => item.key !== key)].slice(0, 24)
  }
  return { ...stat, followUp: next }
}
