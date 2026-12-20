import type { GradedQuestion, KnowledgeMastery, KnowledgePoint, ParsedQuestion } from '../types'
import { computeMastery, graphMetrics as computeGraphMetrics, recitationQueue as computeRecitationQueue, type GraphMetrics } from '../services/knowledge/mastery'
import { summarizeScore } from '../services/grading/grader'
import { isPracticeQuestion } from '../services/questions/questionTypes'
import { countReviewQueue, filterQuestionPool } from '../services/quiz/session'
import { outcome, practiceScore } from '../services/quiz/rounds'
import { hasQuestionAnswer } from './reviewHelpers'
import type { ReviewState } from './reviewState'

export function enabledQuestions(state: ReviewState): ParsedQuestion[] {
  const set = state.currentSet
  return set?.questions.filter((question) => isPracticeQuestion(question, set.origin)) ?? []
}

export function totalAvailable(state: ReviewState): number {
  return enabledQuestions(state).length
}

export function reviewQueueCount(state: ReviewState): number {
  return countReviewQueue(enabledQuestions(state), state.reviewStats)
}

export function availableQuizQuestions(state: ReviewState): ParsedQuestion[] {
  return filterQuestionPool(enabledQuestions(state), state.quizConfig, state.reviewStats, state.markedIds)
}

export function answeredCount(state: ReviewState): number {
  return state.quizQuestions.filter((question) => hasQuestionAnswer(question, state.answers[question.id])).length
}

export function score(state: ReviewState): number {
  return state.latestAttempt?.round ? practiceScore(state.results, state.round) : summarizeScore(state.results)
}

export function filteredResults(state: ReviewState): GradedQuestion[] {
  if (state.resultFilter === 'all') return state.results
  return state.results.filter(result => outcome(result) === state.resultFilter)
}

export function knowledgePoints(state: ReviewState): KnowledgePoint[] {
  return state.currentSet?.knowledge ?? []
}

export function knowledgeMastery(state: ReviewState): Map<string, KnowledgeMastery> {
  return computeMastery(knowledgePoints(state), state.currentSet?.questions ?? [], state.reviewStats, state.knowledgeStats)
}

export function graphMetrics(state: ReviewState, mastery: Map<string, KnowledgeMastery>): GraphMetrics {
  return computeGraphMetrics(knowledgePoints(state), mastery, state.knowledgeStats)
}

export function recitationQueue(state: ReviewState, mastery: Map<string, KnowledgeMastery>): KnowledgePoint[] {
  return computeRecitationQueue(knowledgePoints(state), mastery, state.knowledgeStats)
}
