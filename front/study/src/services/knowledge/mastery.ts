import type { KnowledgeMastery, KnowledgePoint, KnowledgeStat, MasteryLevel, ParsedQuestion, QuestionReviewStat } from '../../types'
import { retrievability } from './recall'

const DAY = 86_400_000

export function questionEvidence(stat: QuestionReviewStat): number {
  // Repeating a short drill contributes at most one extra sample. Keep the
  // original question's score, attempts and mistake resolution untouched.
  const drill = stat.followUp
  const extra = drill?.retries ? drill.passed / drill.retries : null
  const accuracy = (stat.correctCount + 0.5 * stat.reviewCount + (extra ?? 0))
    / Math.max(1, stat.attempts + Number(extra !== null))
  return 0.6 * stat.lastScore + 0.4 * accuracy
}

export function masteryLevel(value: number | null): MasteryLevel {
  if (value === null) return 'unseen'
  if (value < 0.4) return 'weak'
  if (value < 0.65) return 'learning'
  if (value < 0.85) return 'solid'
  return 'mastered'
}

export const MASTERY_LABELS: Record<MasteryLevel, string> = {
  unseen: '未探索',
  weak: '薄弱',
  learning: '学习中',
  solid: '较牢',
  mastered: '已掌握',
}

export function computeMastery(
  points: KnowledgePoint[],
  questions: ParsedQuestion[],
  reviewStats: QuestionReviewStat[],
  knowledgeStats: KnowledgeStat[],
  now = Date.now(),
): Map<string, KnowledgeMastery> {
  const statByQuestion = new Map(reviewStats.map((stat) => [stat.questionId, stat]))
  const recallByPoint = new Map(knowledgeStats.map((stat) => [stat.knowledgeId, stat]))
  const questionsByPoint = new Map<string, ParsedQuestion[]>()
  for (const question of questions) {
    if (!question.enabled || question.ignored) continue
    for (const id of question.knowledgeIds ?? []) {
      const list = questionsByPoint.get(id) ?? []
      list.push(question)
      questionsByPoint.set(id, list)
    }
  }

  const result = new Map<string, KnowledgeMastery>()
  for (const point of points) {
    const linked = questionsByPoint.get(point.id) ?? []
    const evidence = linked.flatMap((question) => {
      const stat = statByQuestion.get(question.id)
      return stat ? [questionEvidence(stat)] : []
    })
    let quiz: number | null = null
    if (evidence.length) {
      // One lucky answer is weak evidence: shrink toward 0.5 until more questions are attempted.
      const confidence = evidence.length / (evidence.length + 1)
      const mean = evidence.reduce((sum, value) => sum + value, 0) / evidence.length
      quiz = 0.5 * (1 - confidence) + mean * confidence
    }
    const recallStat = recallByPoint.get(point.id)
    // Current recall chance, weighted by how durable the memory is: one fresh "good" is not mastery yet.
    const recall = recallStat ? retrievability(recallStat, now) * (recallStat.stability / (recallStat.stability + 2)) : null
    const mastery = quiz !== null && recall !== null ? 0.55 * quiz + 0.45 * recall : quiz ?? recall
    const level = masteryLevel(mastery)
    result.set(point.id, {
      knowledgeId: point.id,
      mastery,
      quiz,
      recall,
      level,
      questionCount: linked.length,
      attempted: evidence.length,
      due: Boolean(recallStat ? recallStat.dueAt <= now : quiz !== null && quiz < 0.65),
    })
  }
  return result
}

export type GraphMetrics = {
  total: number
  explored: number
  mastered: number
  due: number
  /** Importance-weighted mastery with unexplored points counted as zero. */
  sync: number
  /** Mean memory stability in days, over recited points. */
  stability: number
  /** Predicted average recall one week from now, over recited points. */
  retention7d: number | null
  prerequisiteGaps: number
  weakest: { id: string; title: string; mastery: number }[]
  levels: Record<MasteryLevel, number>
}

export function graphMetrics(
  points: KnowledgePoint[],
  mastery: Map<string, KnowledgeMastery>,
  knowledgeStats: KnowledgeStat[],
  now = Date.now(),
): GraphMetrics {
  const levels: Record<MasteryLevel, number> = { unseen: 0, weak: 0, learning: 0, solid: 0, mastered: 0 }
  let weighted = 0
  let weights = 0
  let prerequisiteGaps = 0
  for (const point of points) {
    const entry = mastery.get(point.id)
    const value = entry?.mastery ?? null
    levels[masteryLevel(value)] += 1
    weighted += (value ?? 0) * point.importance
    weights += point.importance
    if (value !== null && point.prerequisites.some((id) => (mastery.get(id)?.mastery ?? 0) < 0.4)) prerequisiteGaps += 1
  }
  const recited = knowledgeStats.filter((stat) => points.some((point) => point.id === stat.knowledgeId))
  const weakest = points
    .flatMap((point) => {
      const value = mastery.get(point.id)?.mastery
      return value === null || value === undefined ? [] : [{ id: point.id, title: point.title, mastery: value }]
    })
    .sort((a, b) => a.mastery - b.mastery)
    .slice(0, 3)

  return {
    total: points.length,
    explored: points.length - levels.unseen,
    mastered: levels.mastered,
    due: points.filter((point) => mastery.get(point.id)?.due).length,
    sync: weights ? weighted / weights : 0,
    stability: recited.length ? recited.reduce((sum, stat) => sum + stat.stability, 0) / recited.length : 0,
    retention7d: recited.length ? recited.reduce((sum, stat) => sum + retrievability(stat, now + 7 * DAY), 0) / recited.length : null,
    prerequisiteGaps,
    weakest,
    levels,
  }
}

/** Recitation queue: due first, then unexplored core points, then the weakest. */
export function recitationQueue(points: KnowledgePoint[], mastery: Map<string, KnowledgeMastery>, knowledgeStats: KnowledgeStat[], now = Date.now()): KnowledgePoint[] {
  const stats = new Map(knowledgeStats.map((stat) => [stat.knowledgeId, stat]))
  const rank = (point: KnowledgePoint) => {
    const stat = stats.get(point.id)
    const value = mastery.get(point.id)?.mastery ?? null
    if (stat && stat.dueAt <= now) return 0 + (stat.dueAt - now) / (365 * DAY)
    if (!stat) return 1 + (3 - point.importance) * 0.1 + (value ?? 0) * 0.05
    return 2 + (value ?? 0) + (stat.dueAt - now) / (365 * DAY)
  }
  return [...points].sort((a, b) => rank(a) - rank(b))
}
