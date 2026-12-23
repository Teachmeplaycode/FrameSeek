import type { ParsedQuestion, QuestionReviewStat, QuizConfig, QuizQuestion, QuestionType } from '../../types'
import { isVisualOnlyQuestion, visualQuestionTypeLabel } from '../questions/visualQuestion'
import { isPracticeQuestion, repairQuestionStructure } from '../questions/questionTypes'
import { generateCloze } from './cloze'

export function buildQuizSession(
  questions: ParsedQuestion[],
  config: QuizConfig,
  reviewStats: QuestionReviewStat[] = [],
  openMistakeIds?: ReadonlySet<string>,
): QuizQuestion[] {
  const pool = orderQuestionPool(filterQuestionPool(questions, config, reviewStats, openMistakeIds), config, reviewStats, openMistakeIds)
  const picked = pool.slice(0, Math.max(1, Math.min(config.count, pool.length)))

  return picked.map((rawQuestion, index) => {
    const question = repairQuestionStructure(rawQuestion)
    if (shouldConvertToCloze(question, config, index)) {
      return {
        ...question,
        type: 'cloze',
        sourceType: question.type,
        cloze: generateCloze(question.answer, config.clozeRatio),
      }
    }

    return {
      ...question,
      sourceType: question.type,
    }
  })
}

export function practiceSectionLabel(question: ParsedQuestion): string {
  return question.sourceSection?.trim() || visualQuestionTypeLabel(question)
}

export function filterQuestionPool(
  questions: ParsedQuestion[],
  config: QuizConfig,
  reviewStats: QuestionReviewStat[] = [],
  openMistakeIds?: ReadonlySet<string>,
): ParsedQuestion[] {
  const allowedTypes = new Set<QuestionType>(config.types)
  const allowedSections = config.sourceSections && new Set(config.sourceSections)
  const pool = questions.filter((question) => (
    isPracticeQuestion(question)
    && (allowedSections
      ? allowedSections.has(practiceSectionLabel(question))
      : isVisualOnlyQuestion(question) || allowedTypes.has(question.type))
  ))

  if ((config.reviewMode ?? 'random') !== 'mistakes_only') return pool

  const statsByQuestion = createStatsMap(reviewStats)
  return pool.filter((question) => needsReview(statsByQuestion.get(question.id), question.id, openMistakeIds))
}

export function countReviewQueue(
  questions: ParsedQuestion[],
  reviewStats: QuestionReviewStat[],
  openMistakeIds?: ReadonlySet<string>,
): number {
  const statsByQuestion = createStatsMap(reviewStats)
  return questions.filter((question) => isPracticeQuestion(question) && needsReview(statsByQuestion.get(question.id), question.id, openMistakeIds)).length
}

function orderQuestionPool(
  questions: ParsedQuestion[],
  config: QuizConfig,
  reviewStats: QuestionReviewStat[],
  openMistakeIds?: ReadonlySet<string>,
): ParsedQuestion[] {
  if ((config.reviewMode ?? 'random') !== 'mistakes_first') return shuffle(questions)

  const statsByQuestion = createStatsMap(reviewStats)
  const reviewPool = questions.filter((question) => needsReview(statsByQuestion.get(question.id), question.id, openMistakeIds))
  const regularPool = questions.filter((question) => !needsReview(statsByQuestion.get(question.id), question.id, openMistakeIds))
  return [...shuffle(reviewPool), ...shuffle(regularPool)]
}

function createStatsMap(reviewStats: QuestionReviewStat[]): Map<string, QuestionReviewStat> {
  return new Map(reviewStats.map((stat) => [stat.questionId, stat]))
}

function needsReview(stat: QuestionReviewStat | undefined, questionId?: string, openMistakeIds?: ReadonlySet<string>): boolean {
  if (openMistakeIds !== undefined) {
    if (questionId && openMistakeIds.has(questionId)) return true
    return Boolean(stat && (stat.deferred || stat.lastStatus === 'wrong' || stat.lastStatus === 'partial'))
  }
  return Boolean(stat && stat.lastStatus !== 'correct')
}

function shouldConvertToCloze(question: ParsedQuestion, config: QuizConfig, index: number): boolean {
  if (!config.enableCloze || config.enableDynamicUi) return false
  if (isVisualOnlyQuestion(question)) return false
  if (question.type !== 'short' || question.workbench) return false
  if (question.answer.replace(/\s+/g, '').length < 18) return false
  return index % 2 === 0
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items]

  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1))
    const current = copy[index]
    copy[index] = copy[swapIndex]
    copy[swapIndex] = current
  }

  return copy
}
