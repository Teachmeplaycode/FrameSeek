import { submittedAnswer } from '../editor/answerBlocks'
import { publicStudyMode } from '../studyIdentity'
import type { CodeReview, CodeSubmission, GradedQuestion, GradeStatus, LanguageReview, QuizQuestion, UserAnswer } from '../../types'
import { hasShortDrawing } from '../quiz/answerLayout'
import { isCodeReferenceOnly } from '../questions/codeStatement'
import { isReadingWritingQuestionType } from '../questions/questionTypes'
import { hasMathAnswer, isMathQuestionType } from '../questions/mathResponse'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../questions/visualQuestion'
import { inspectBlankAnswer } from '../questions/blankAnswers'
import { orderedAnswerText, orderedChoice, orderedChoiceWarning } from '../questions/orderedChoice'
import { CODE_VERDICT_LABELS } from '../judge/codeJudge'
import { hasAnyQuestionAnswer } from '../../stores/reviewHelpers'
import { isAnswerUnverified } from '../questions/verificationState'
import { jaccardSimilarity, keywordCoverage, normalizeAnswer, splitExpectedAnswer } from './normalize'
import { gradeLanguageQuestion, isLanguageObjective } from './language'

export function gradeQuiz(questions: QuizQuestion[], answers: UserAnswer[], codeSubmissions: Record<string, CodeSubmission> = {}, codeReviews: Record<string, CodeReview> = {}): GradedQuestion[] {
  const answerMap = new Map(answers.map((answer) => [answer.questionId, answer.value]))

  return questions.map((question) => {
    const userAnswer = answerMap.get(question.id) ?? emptyAnswerFor(question)
    return gradeQuestion(question, userAnswer, codeSubmissions[question.id], codeReviews[question.id])
  })
}

const REVIEW_STATUS: Record<CodeReview['verdict'], GradeStatus> = { correct: 'correct', partial: 'partial', wrong: 'wrong' }

export function gradeQuestion(question: QuizQuestion, userAnswer: string | string[], submission?: CodeSubmission, review?: CodeReview): GradedQuestion {
  if (!question.workbench) userAnswer = submittedAnswer(question.type, userAnswer)
  if (isCodeReferenceOnly(question)) {
    return { question, userAnswer, expectedAnswer: '', score: 0, status: 'review', detail: '编程题面未补齐，暂不判分' }
  }
  if ((question.type === 'short' || question.dynamicAdapted) && question.workbench) {
    return { question, userAnswer, expectedAnswer: question.answer, score: 0, status: 'review',
      detail: hasAnyQuestionAnswer(question, userAnswer) ? (Array.isArray(userAnswer) ? '等待 AI 视觉评阅' : '等待 AI 静态评阅') : '未提交作答' }
  }
  if (isMathQuestionType(question.type)) {
    return { question, userAnswer, expectedAnswer: question.answer, score: 0, status: 'review',
      detail: hasMathAnswer(question.type, userAnswer) ? '等待 AI 判题' : '未提交作答' }
  }

  if (hasShortDrawing(question, userAnswer)) {
    return { ...gradeVisual(question, userAnswer), expectedAnswer: question.answer }
  }

  if (isVisualOnlyQuestion(question)) {
    return gradeVisual(question, userAnswer)
  }

  if (isReadingWritingQuestionType(question.type)) {
    if (!isChoiceQuestion(question)) return gradeLanguageQuestion(question, userAnswer)
    if (hasChoiceKey(question)) return gradeExact(question, userAnswer)
    return { question, userAnswer, expectedAnswer: '', score: 0, status: 'review', detail: '缺少有效选项答案，等待 AI 判题' }
  }

  if (question.type === 'code') {
    const judged = question.programming?.tests.length && submission?.source === userAnswer && submission.result.total ? submission : undefined
    if (judged) {
      const { result, language } = judged
      return { question, userAnswer, expectedAnswer: question.answer, codeResult: result, codeLanguage: language,
        status: result.verdict === 'accepted' ? 'correct' : result.passed ? 'partial' : 'wrong', score: result.passed / result.total,
        detail: `${CODE_VERDICT_LABELS[result.verdict]} · ${result.passed}/${result.total} 个用例` }
    }
    if ((publicStudyMode() || !question.programming?.tests.length) && review && review.source === userAnswer) {
      return { question, userAnswer, expectedAnswer: question.answer, codeReview: review, status: REVIEW_STATUS[review.verdict],
        score: review.score / 100, detail: `AI 评判 ${review.score} 分 · ${review.summary}` }
    }
    return { question, userAnswer, expectedAnswer: question.answer, score: 0, status: 'review', detail: '对照参考代码和运行结果自评' }
  }

  if (question.type === 'choice' || question.type === 'true_false') {
    const ordered = orderedChoice(question)
    if (ordered && !ordered.labels) {
      return { question, userAnswer, expectedAnswer: '', score: 0, status: 'review', detail: orderedChoiceWarning }
    }
    if (hasExactKey(question)) return gradeExact(question, userAnswer)
    return { question, userAnswer, expectedAnswer: '', score: 0, status: 'review', detail: '缺少有效标准答案，等待 AI 判题' }
  }

  const blank = inspectBlankAnswer(question)
  if (blank?.warning) {
    return { question, userAnswer, expectedAnswer: '', score: 0, status: 'review', detail: blank.warning }
  }
  if (blank?.gradable) return gradeBlank(question, userAnswer, blank.groups)
  if (question.type === 'cloze' && hasBlankKey(question)) return gradeCloze(question, userAnswer)

  if (!question.answer.trim()) {
    return { question, userAnswer, expectedAnswer: question.answer, score: 0, status: 'review',
      detail: '缺少标准答案，等待 AI 判题' }
  }

  return gradeShort(question, userAnswer)
}

export function summarizeScore(results: GradedQuestion[]): number {
  const scorable = results.filter(isScoreIncluded)
  if (scorable.length === 0) return 0
  const score = scorable.reduce((sum, result) => sum + result.score, 0) / scorable.length
  return Math.round(score * 100)
}

export function applyLanguageReview(result: GradedQuestion, review: LanguageReview, keepScore = usesRuleBasedScore(result)) {
  result.languageReview = review
  result.expectedAnswer = result.expectedAnswer.trim() || review.referenceAnswer
  if (keepScore) {
    result.aiFeedbackOnly = true
    return
  }
  result.score = review.score / 100
  result.status = review.score >= 85 ? 'correct' : review.score >= 45 ? 'partial' : 'wrong'
  result.detail = `${result.question.workbench ? (Array.isArray(result.userAnswer) ? 'AI 视觉评阅' : 'AI 静态评阅') : 'AI 判题'} · ${review.summary}`
}

export function isScoreIncluded(result: GradedQuestion): boolean {
  const { question, codeResult } = result
  if (result.languageReview || result.correction?.scoreProtected || (result.correction && result.score > 0)) return true
  if ((question.type === 'short' || question.dynamicAdapted) && question.workbench) return false
  if (isVisualOnlyQuestion(question)) return false
  if (isMathQuestionType(question.type)) return false
  if (question.type === 'code') return Boolean(codeResult?.total || result.codeReview)
  if (isChoiceQuestion(question) || question.type === 'true_false') return hasExactKey(question)
  if (question.type === 'blank' || question.type === 'cloze') return hasBlankKey(question)
  if (isReadingWritingQuestionType(question.type)) return isLanguageObjective(question)
  return Boolean(question.answer.trim())
}

export function ruleBasedScore(result: GradedQuestion): number | undefined {
  const { question, userAnswer, codeResult } = result
  if (isVisualOnlyQuestion(question)) return
  if (codeResult?.total) return codeResult.passed / codeResult.total
  if (hasExactKey(question)) return gradeExact(question, userAnswer).score
  if ((question.type === 'blank' || question.type === 'cloze') && gradeQuestion(question, userAnswer).score === 1) return 1
  if (!isChoiceQuestion(question) && isLanguageObjective(question) && gradeLanguageQuestion(question, userAnswer).score === 1) return 1
}

export function usesRuleBasedScore(result: GradedQuestion): boolean {
  return result.aiFeedbackOnly === true || ruleBasedScore(result) !== undefined
}

const MANUAL_ASSESSMENTS = new Set(['已标记为掌握', '已标记为未掌握', '已自评为掌握', '已自评为未掌握', '保留为待复习'])

export function isManualAssessment(result: GradedQuestion): boolean {
  return MANUAL_ASSESSMENTS.has(result.detail)
}

export function isUnansweredResult(result: GradedQuestion): boolean {
  return !isManualAssessment(result) && !hasAnyQuestionAnswer(result.question, result.userAnswer)
}

export function isRoundMistake(result: GradedQuestion): boolean {
  return (result.status === 'wrong' || result.status === 'partial')
    && !isUnansweredResult(result)
    && !isAnswerUnverified(result.question)
}

export function canSelfAssessResult(result: GradedQuestion): boolean {
  if (isCodeReferenceOnly(result.question)) return false
  const { question, codeResult } = result
  if (result.languageReview) return false
  if (isMathQuestionType(question.type)) return hasMathAnswer(question.type, result.userAnswer)
  if (question.type === 'blank') return !isScoreIncluded(result)
  if (isReadingWritingQuestionType(question.type)) return !isScoreIncluded(result)
  return !codeResult && (isVisualOnlyQuestion(question) || question.type === 'code' || question.type === 'short' || !question.answer.trim())
}

function hasChoiceKey(question: QuizQuestion): boolean {
  const ordered = orderedChoice(question)
  if (ordered) return Boolean(ordered.labels)
  const labels = new Set(question.options.map((option) => option.label.trim().toUpperCase()))
  const answer = normalizeAnswer(question.answer)
  return /^[A-H]+$/i.test(answer) && [...answer].every((label) => labels.has(label.toUpperCase()))
}

function normalizeJudgment(answer: string): string {
  return normalizeAnswer(answer).replace(/^(true|正确|对|t)$/, '√').replace(/^(false|错误|错|f|x)$/, '×')
}

/** What a choice or a judgement is marked against: every right label, or one per slot of an ordered choice. */
export function exactKey(question: QuizQuestion): string[] | undefined {
  if (question.type === 'true_false') {
    const answer = normalizeJudgment(question.answer)
    return ['√', '×'].includes(answer) ? [answer] : undefined
  }
  if (!isChoiceQuestion(question) || !hasChoiceKey(question)) return
  return orderedChoice(question)?.labels ?? [...normalizeAnswer(question.answer).toUpperCase()]
}

function hasExactKey(question: QuizQuestion): boolean {
  return Boolean(exactKey(question))
}

function hasBlankKey(question: QuizQuestion): boolean {
  if (question.type === 'blank') return Boolean(inspectBlankAnswer(question)?.gradable)
  if (question.type === 'cloze' && question.cloze) return question.cloze.blanks.length > 0
  return Boolean(question.blankAnswers?.some((group) => group.some((answer) => answer.trim())) || question.answer.trim())
}

function gradeVisual(question: QuizQuestion, userAnswer: string | string[]): GradedQuestion {
  return {
    question,
    userAnswer,
    expectedAnswer: '',
    score: 0,
    status: 'review',
    detail: '等待视觉模型判题',
  }
}

function gradeExact(question: QuizQuestion, userAnswer: string | string[]): GradedQuestion {
  const ordered = orderedChoice(question)
  if (ordered?.labels) {
    const result = gradeBlank(question, userAnswer, ordered.labels.map(label => [label]))
    return { ...result, expectedAnswer: orderedAnswerText(ordered.markers, ordered.labels) }
  }
  const normalize = (value: string) => isChoiceQuestion(question)
    ? Array.from(new Set(normalizeAnswer(value))).sort().join('')
    : normalizeJudgment(value)
  const actual = normalize(answerToText(userAnswer))
  const expected = normalize(question.answer)
  const score = actual && actual === expected ? 1 : 0

  return {
    question,
    userAnswer,
    expectedAnswer: question.answer,
    score,
    status: score === 1 ? 'correct' : 'wrong',
    detail: score === 1 ? '答案完全匹配' : '选项与标准答案不一致',
  }
}

function gradeBlank(question: QuizQuestion, userAnswer: string | string[], groups: string[][]): GradedQuestion {
  const actual = Array.isArray(userAnswer) ? userAnswer : [userAnswer]
  const matches = groups.filter((aliases, index) => aliases.some((alias) =>
    Boolean(actual[index]?.trim()) && normalizeAnswer(alias) === normalizeAnswer(actual[index]))).length
  const score = matches / groups.length
  return { question, userAnswer, expectedAnswer: groups.map((aliases) => aliases.join(' / ')).join('；'),
    score, status: statusFromScore(score), detail: `命中 ${matches}/${groups.length} 个空` }
}

function gradeCloze(question: QuizQuestion, userAnswer: string | string[]): GradedQuestion {
  const expectedItems = question.type === 'cloze' && question.cloze
    ? question.cloze.blanks.map((blank) => blank.answer)
    : splitExpectedAnswer(question.answer)

  const actualItems = Array.isArray(userAnswer) ? userAnswer : splitExpectedAnswer(userAnswer)
  const matches = expectedItems.filter((expected, index) => {
    const actual = actualItems[index] ?? ''
    return normalizeAnswer(actual) === normalizeAnswer(expected)
  }).length
  const score = expectedItems.length === 0 ? 0 : matches / expectedItems.length

  return {
    question,
    userAnswer,
    expectedAnswer: expectedItems.join(' / ') || question.answer,
    score,
    status: statusFromScore(score),
    detail: `命中 ${matches}/${expectedItems.length} 个空`,
  }
}

function gradeShort(question: QuizQuestion, userAnswer: string | string[]): GradedQuestion {
  const actual = answerToText(userAnswer)
  const similarity = jaccardSimilarity(question.answer, actual)
  const coverage = keywordCoverage(question.answer, actual)
  const coverageBonus = coverage >= 0.5 ? 0.04 : 0
  const balancedBonus = similarity >= 0.25 && coverage >= 0.25 ? 0.08 : 0
  const score = Math.min(1, similarity * 0.25 + coverage * 0.75 + coverageBonus + balancedBonus)

  return {
    question,
    userAnswer,
    expectedAnswer: question.answer,
    score,
    status: statusFromScore(score),
    detail: `文本相似度 ${Math.round(similarity * 100)}%，关键词覆盖 ${Math.round(coverage * 100)}%`,
  }
}

function emptyAnswerFor(question: QuizQuestion): string | string[] {
  if (question.type === 'cloze') return question.cloze?.blanks.map(() => '') ?? []
  return ''
}

function answerToText(answer: string | string[]): string {
  return Array.isArray(answer) ? answer.join(' ') : answer
}

function statusFromScore(score: number): GradeStatus {
  if (score >= 0.85) return 'correct'
  if (score >= 0.45) return 'partial'
  if (score > 0) return 'review'
  return 'wrong'
}
