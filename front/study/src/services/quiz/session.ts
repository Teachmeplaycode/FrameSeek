import type { ParsedQuestion, QuestionReviewStat, QuizConfig, QuizQuestion, QuestionType } from '../../types'
import { isVisualOnlyQuestion, visualQuestionTypeLabel } from '../questions/visualQuestion'
import { isPracticeQuestion, repairQuestionStructure } from '../questions/questionTypes'
import { generateCloze } from './cloze'

export function buildQuizSession(
  questions: ParsedQuestion[],
  config: QuizConfig,
  reviewStats: QuestionReviewStat[] = [],
  marked: string[] = [],
): QuizQuestion[] {
  const pool = orderQuestionPool(filterQuestionPool(questions, config, reviewStats, marked), config, reviewStats)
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
  marked: string[] = [],
): ParsedQuestion[] {
  const allowedTypes = new Set<QuestionType>(config.types)
  const allowedSections = config.sourceSections && new Set(config.sourceSections)
  const pool = questions.filter((question) => (
    isPracticeQuestion(question)
    && (allowedSections
      ? allowedSections.has(practiceSectionLabel(question))
      : isVisualOnlyQuestion(question) || allowedTypes.has(question.type))
  ))

  if (config.reviewMode === 'marked') {
    const wanted = new Set(marked)
    return pool.filter(q => wanted.has(q.id))
  }
  if (config.reviewMode === 'unseen') {
    const seen = createStatsMap(reviewStats)
    return pool.filter(q => !seen.has(q.id))
  }
  if (config.reviewMode !== 'mistakes_only') return pool

  const statsByQuestion = createStatsMap(reviewStats)
  return pool.filter((question) => needsReview(statsByQuestion.get(question.id)))
}

export function countReviewQueue(questions: ParsedQuestion[], reviewStats: QuestionReviewStat[]): number {
  const statsByQuestion = createStatsMap(reviewStats)
  return questions.filter((question) => isPracticeQuestion(question) && needsReview(statsByQuestion.get(question.id))).length
}

function orderQuestionPool(
  questions: ParsedQuestion[],
  config: QuizConfig,
  reviewStats: QuestionReviewStat[],
): ParsedQuestion[] {
  const order = (rows: ParsedQuestion[]) => config.order === 'original' ? rows : shuffle(rows)
  if (config.reviewMode !== 'mistakes_first') return order(questions)

  const statsByQuestion = createStatsMap(reviewStats)
  const reviewPool = questions.filter((question) => needsReview(statsByQuestion.get(question.id)))
  const regularPool = questions.filter((question) => !needsReview(statsByQuestion.get(question.id)))
  return [...order(reviewPool), ...order(regularPool)]
}

function createStatsMap(reviewStats: QuestionReviewStat[]): Map<string, QuestionReviewStat> {
  return new Map(reviewStats.map((stat) => [stat.questionId, stat]))
}

function needsReview(stat: QuestionReviewStat | undefined): boolean {
  return stat?.lastStatus === 'wrong' || stat?.lastStatus === 'partial'
}

function shouldConvertToCloze(question: ParsedQuestion, config: QuizConfig, index: number): boolean {
  if (!config.enableCloze) return false
  if (isVisualOnlyQuestion(question)) return false
  if (question.type !== 'short') return false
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
