import type {
  Attempt, GradedQuestion, MistakeEntry, PracticeGroup, PracticeRound,
  QuestionReviewStat, QuizQuestion, RoundProgress, StudySet,
} from '../../types'
import { isManualAssessment, isScoreIncluded, summarizeScore } from '../grading/grader'
import { isPracticeQuestion } from '../questions/questionTypes'
import { normalizeAnswer } from '../grading/normalize'
import { resolveBlankAnswers } from '../questions/blankAnswers'

export function hasInput(value: string | string[] | undefined): boolean {
  return Array.isArray(value) ? value.some(part => Boolean(part?.trim())) : Boolean(value?.trim())
}

export function outcome(result: GradedQuestion) {
  return hasInput(result.userAnswer) || isManualAssessment(result) ? result.status : 'unanswered'
}

export function countsForScore(result: GradedQuestion, round?: PracticeRound) {
  if (!isScoreIncluded(result)) return false
  const state = outcome(result)
  if (state === 'unanswered') return round?.stage === 'initial' && round.grading === 'submit'
  return state !== 'review'
}

export function practiceScore(results: GradedQuestion[], round?: PracticeRound) {
  return summarizeScore(results.filter(r => countsForScore(r, round)))
}

export function freshRound(): PracticeRound {
  return { stage: 'initial', pass: 0, marked: [] }
}

export const stageNames = {
  initial: '整套自测', wrong: '订正', partial: '修改', unanswered: '补做',
  unsure: '没把握', consolidate: '巩固',
} as const

export function roundTitle(round: PracticeRound, instant: boolean) {
  if (round.stage === 'initial') return instant ? '逐题练习' : '整套自测'
  return round.stage === 'wrong' ? '第 ' + round.pass + ' 轮订正' : stageNames[round.stage]
}

// Only replace the IDs that were actually in this pass. Unfinished sibling tasks
// (e.g. an unanswered question while working on corrections) must survive.
export function progressFor(results: GradedQuestion[], round: PracticeRound): RoundProgress {
  const previous = round.previous
  const touched = new Set(results.map(r => r.question.id))
  const pending: RoundProgress['pending'] = { wrong: [], partial: [], unanswered: [], review: [], unsure: [] }
  if (previous) {
    for (const group of Object.keys(pending) as PracticeGroup[]) {
      pending[group] = previous.pending[group].filter(id => !touched.has(id))
    }
  }
  const marked = new Set(round.marked)
  for (const result of results) {
    const id = result.question.id
    const group = outcome(result)
    // Skipping a known miss cannot turn it into a new blank or clear it.
    if (group === 'unanswered' && previous && (round.stage === 'wrong' || round.stage === 'partial' || round.stage === 'unsure')
      && previous.pending[round.stage].includes(id)) pending[round.stage].push(id)
    else if (group !== 'correct') pending[group].push(id)
    else if (marked.has(id)) pending.unsure.push(id)
  }
  return {
    total: previous?.total ?? results.length,
    initialScore: previous?.initialScore ?? practiceScore(results, round),
    initialWrong: previous?.initialWrong ?? pending.wrong.length,
    pending,
  }
}

// Historical attempts have no parent link. Only show a chain if two adjacent
// sets of IDs match exactly; never alter saved grades or guess from counts.
export function savedRound(attempts: Attempt[]): PracticeRound {
  if (attempts[0]?.round) return attempts[0].round
  let depth = 0
  while (depth + 1 < attempts.length) {
    const current = attempts[depth]
    const prior = attempts[depth + 1]
    if (prior.round || prior.studySetId !== current.studySetId || !current.results.length ||
        prior.results.some(r => outcome(r) !== 'correct' && outcome(r) !== 'wrong')) break
    const ids = new Set(prior.results.filter(r => outcome(r) === 'wrong').map(r => r.question.id))
    if (ids.size !== current.results.length || !current.results.every(r => ids.delete(r.question.id))) break
    depth++
  }
  let round = freshRound()
  for (let i = depth; i > 0; i--) {
    const previous = progressFor(attempts[i].results, round)
    if (!round.previous) previous.initialScore = attempts[i].score
    round = { stage: 'wrong', pass: round.pass + 1, marked: [], previous }
  }
  return round
}

export function retryQuestions(set: StudySet | null, ids: string[], results: GradedQuestion[]): QuizQuestion[] {
  const byId = new Map(set?.questions.map(q => [q.id, q]))
  const original = new Map(results.map(r => [r.question.id, r.question]))
  return ids.flatMap(id => {
    const q = byId.get(id)
    if (!q || !isPracticeQuestion(q, set?.origin)) return []
    const prior = original.get(id)
    if (prior?.cloze && q.type === 'short' && prior.answer === q.answer && prior.stem === q.stem) return [prior]
    return [{ ...q, sourceType: q.type }]
  })
}

export function correctionInputs(pool: QuizQuestion[], answers: Map<string, GradedQuestion>, group: PracticeGroup) {
  const initial: Record<string, string | string[]> = {}
  for (const q of pool) {
    const prev = answers.get(q.id)
    if (!prev || q.stem !== prev.question.stem || q.type !== prev.question.type) continue
    const value = prev.userAnswer
    if (q.type === 'blank' && Array.isArray(value)) {
      const retained = resolveBlankAnswers(q).map((keys, i) =>
        keys.some(k => value[i]?.trim() && normalizeAnswer(k) === normalizeAnswer(value[i])) ? value[i] : '')
      if (retained.some(Boolean) && !retained.every(Boolean)) initial[q.id] = retained
    } else if (group === 'partial' && ['writing', 'translation', 'short'].includes(q.type) && typeof value === 'string') {
      initial[q.id] = value
    }
  }
  return initial
}

// Project older data at read time. In older versions a skipped question could
// add a mistake and even reset a streak. Keep manual annotations and raw records.
export function studyHistory(attempts: Attempt[], stats: QuestionReviewStat[], mistakes: MistakeEntry[]) {
  const empty = new Set<string>()
  const filled = new Map<string, Pick<QuestionReviewStat, 'lastStatus' | 'lastScore' | 'lastAttemptAt' |
    'attempts' | 'correctCount' | 'reviewCount' | 'wrongCount' | 'correctStreak'>>()
  const misses = new Map<string, { row: GradedQuestion; at: number; firstAt: number; count: number }>()
  const marked = new Set<string>()
  const seen = new Set<string>()
  for (const a of attempts) {
    const flags = new Set(a.round?.marked)
    for (const row of a.results) {
      const id = row.question.id
      const state = outcome(row)
      if (!seen.has(id) && flags.has(id)) marked.add(id)
      if (state !== 'unanswered' || flags.has(id)) seen.add(id)
      if (state === 'unanswered') {
        // New attempts never increment stats for a skip.
        if (!a.round) empty.add(id)
        continue
      }
      const tally = filled.get(id) ?? {
        lastStatus: state, lastScore: row.score, lastAttemptAt: a.createdAt,
        attempts: 0, correctCount: 0, reviewCount: 0, wrongCount: 0, correctStreak: 0,
      }
      // Attempts are newest first. Stop extending a streak at the first non-correct response.
      if (state === 'correct' && tally.correctStreak === tally.attempts) tally.correctStreak++
      tally.attempts++
      if (state === 'correct') tally.correctCount++
      else if (state === 'wrong') tally.wrongCount++
      else tally.reviewCount++
      filled.set(id, tally)
      if (state === 'wrong' || state === 'partial') {
        const prior = misses.get(id)
        if (prior) {
          prior.count++
          prior.firstAt = a.createdAt
        } else misses.set(id, { row, at: a.createdAt, firstAt: a.createdAt, count: 1 })
      }
    }
  }
  const reviewStats = stats.flatMap(stat => {
    if (!empty.has(stat.questionId)) return [stat]
    const tally = filled.get(stat.questionId)
    return tally ? [{ ...stat, ...tally }] : []
  })
  const entries = mistakes.flatMap(entry => {
    const id = entry.questionId
    if (!empty.has(id) || entry.resolved) return [entry]
    const miss = misses.get(id)
    if (!miss) return entry.reason || entry.note ? [entry] : []
    const tally = filled.get(id)!
    return [{ ...entry, firstWrongAt: miss.firstAt, lastWrongAt: miss.at, lastAnswer: miss.row.userAnswer,
      lastStatus: tally.lastStatus, lastScore: tally.lastScore, wrongCount: miss.count, correctStreak: tally.correctStreak }]
  })
  return { reviewStats, mistakes: entries, marked: [...marked] }
}
