import type { GradedQuestion, KnowledgeMastery, KnowledgePoint, ParsedQuestion } from '../types'
import { computeMastery, graphMetrics as computeGraphMetrics, recitationQueue as computeRecitationQueue, type GraphMetrics } from '../services/knowledge/mastery'
import { isUnansweredResult, summarizeScore } from '../services/grading/grader'
import { isPracticeQuestion } from '../services/questions/questionTypes'
import { countReviewQueue, filterQuestionPool } from '../services/quiz/session'
import { hasQuestionAnswer } from './reviewHelpers'
import type { ReviewState } from './reviewState'

export function enabledQuestions(state: ReviewState): ParsedQuestion[] {
  const set = state.currentSet
  return set?.questions.filter((question) => isPracticeQuestion(question, set.origin)) ?? []
}

export function totalAvailable(state: ReviewState): number {
  return enabledQuestions(state).length
}

export function openMistakeIds(state: ReviewState): Set<string> {
  return new Set(state.mistakes.filter((entry) => !entry.resolved).map((entry) => entry.questionId))
}

export function reviewQueueCount(state: ReviewState): number {
  return countReviewQueue(enabledQuestions(state), state.reviewStats, openMistakeIds(state))
}

export function availableQuizQuestions(state: ReviewState): ParsedQuestion[] {
  return filterQuestionPool(enabledQuestions(state), state.quizConfig, state.reviewStats, openMistakeIds(state))
}

export function answeredCount(state: ReviewState): number {
  return state.quizQuestions.filter((question) => hasQuestionAnswer(question, state.answers[question.id])).length
}

export function score(state: ReviewState): number {
  return summarizeScore(state.results)
}

export function filteredResults(state: ReviewState): GradedQuestion[] {
  if (state.resultFilter === 'all') return state.results
  if (state.resultFilter === 'unanswered') {
    return state.results.filter((result) => isUnansweredResult(result))
  }
  if (state.resultFilter === 'wrong') {
    return state.results.filter((result) => (result.status === 'wrong' || result.status === 'partial') && !isUnansweredResult(result))
  }
  if (state.resultFilter === 'review') {
    return state.results.filter((result) => result.status === 'review' && !isUnansweredResult(result))
  }
  return state.results.filter((result) => result.status === state.resultFilter)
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
