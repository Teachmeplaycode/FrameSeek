import type { GradedQuestion, KnowledgePoint, RecallRating } from '../../types'
import { isUnansweredResult } from '../grading/grader'
import { isAnswerUnverified } from '../questions/verificationState'

/**
 * Answering questions is retrieval practice too. Turn one round's results into a recall rating per
 * knowledge point: all correct without hints is "good", mostly right is "hard", otherwise "again".
 * Points whose questions all remain unanswered, awaiting grading, or unverified get no rating.
 */
export function ratingsFromRound(results: GradedQuestion[], points: KnowledgePoint[]): Record<string, RecallRating> {
  const known = new Set(points.map((point) => point.id))
  const grouped = new Map<string, GradedQuestion[]>()
  for (const result of results) {
    if (result.status === 'review' || isUnansweredResult(result) || isAnswerUnverified(result.question)) continue
    for (const id of result.question.knowledgeIds ?? []) {
      if (!known.has(id)) continue
      grouped.set(id, [...(grouped.get(id) ?? []), result])
    }
  }
  const ratings: Record<string, RecallRating> = {}
  for (const [id, linked] of grouped) {
    const average = linked.reduce((sum, result) => sum + result.score, 0) / linked.length
    const clean = linked.every((result) => result.status === 'correct' && !result.hintsUsed)
    ratings[id] = clean ? 'good' : average >= 0.6 ? 'hard' : 'again'
  }
  return ratings
}
