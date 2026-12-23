import type { GradedQuestion, LanguageReview, QuestionVisual } from '../../types'
import { ruleBasedScore } from '../grading/grader'
import { inspectBlankAnswer } from '../questions/blankAnswers'
import { languageAnswerGroups } from '../grading/language'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../questions/visualQuestion'
import { isMathImage, isMathQuestionType, mathResponse } from '../questions/mathResponse'
import { exceedsReviewLimit, REVIEW_LIMIT } from '../quiz/answerLimits'
import { hasShortDrawing } from '../quiz/answerLayout'
import { judgeRequest } from './codeReview'
import {
  buildLanguageReviewCacheKey, getCachedLanguageReview, getInFlightLanguageReview,
  setCachedLanguageReview, trackInFlightLanguageReview,
} from './languageReviewCache'

async function questionImage(visual: QuestionVisual, assetUrl?: string): Promise<string> {
  if (!assetUrl) throw new Error('题面截图暂未加载，无法判题')
  const image = new Image()
  image.src = assetUrl
  await image.decode()
  const { x, y, width, height } = visual.box
  const left = Math.max(0, Math.floor(x * image.naturalWidth))
  const top = Math.max(0, Math.floor(y * image.naturalHeight))
  const cropWidth = Math.min(Math.ceil(width * image.naturalWidth), image.naturalWidth - left)
  const cropHeight = Math.min(Math.ceil(height * image.naturalHeight), image.naturalHeight - top)
  if (!Number.isFinite(cropWidth) || !Number.isFinite(cropHeight) || cropWidth <= 0 || cropHeight <= 0) {
    throw new Error('题面截图范围无效')
  }
  const scale = Math.min(1, 1600 / Math.max(cropWidth, cropHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(cropWidth * scale))
  canvas.height = Math.max(1, Math.round(cropHeight * scale))
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) throw new Error('当前浏览器无法准备题面截图')
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(image, left, top, cropWidth, cropHeight, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.9)
}

export async function requestLanguageReview(
  result: GradedQuestion,
  assetUrl?: string,
  savedScore?: number,
  options?: { force?: boolean },
): Promise<LanguageReview> {
  const { question, userAnswer } = result
  const visualOnly = isVisualOnlyQuestion(question)
  const type = visualOnly ? 'short' : question.type
  if ((type === 'short' || question.dynamicAdapted) && question.workbench) {
    const [{ reviewWorkbench }, { buildAdaptReference }] = await Promise.all([
      import('../workbench/api'),
      import('../workbench/dynamicMode'),
    ])
    if (exceedsReviewLimit(Array.isArray(userAnswer) ? userAnswer[1] ?? '' : userAnswer)) {
      throw new Error(`作答超过 ${REVIEW_LIMIT} 字符送评上限，未截断或发送答案`)
    }
    const sheet = question.dynamicAdapted ? question.workbench : { ...question.workbench, task: question.stem }
    const reference = question.dynamicAdapted ? buildAdaptReference(question) : question.answer.trim().slice(0, 8000)
    return reviewWorkbench(sheet, userAnswer, undefined, reference)
  }
  const isChoice = isChoiceQuestion(question) && !visualOnly
  const isGap = !isChoice && ['blank', 'cloze', 'passage_cloze', 'vocabulary'].includes(type)
  const submittedBlanks = isGap ? (Array.isArray(userAnswer) ? userAnswer : [userAnswer]) : undefined
  const expectedBlanks = isGap ? inspectBlankAnswer(question)?.groups ?? question.cloze?.blanks.map((blank) => [blank.answer])
    ?? question.blankAnswers ?? languageAnswerGroups(question) : undefined
  let answer = Array.isArray(userAnswer) ? userAnswer.join(isChoice ? ', ' : '\n') : userAnswer
  let image: string | undefined
  let problemImage: string | undefined
  if (isMathQuestionType(type) || visualOnly || hasShortDrawing(question, userAnswer)) {
    const [, working, attachment] = mathResponse(userAnswer, isMathQuestionType(type) ? type : 'proof')
    answer = working
    image = isMathImage(attachment) ? attachment : undefined
  }
  if (question.visual && !question.visual.hidePreview && question.visual.source !== 'synthetic_text') {
    problemImage = await questionImage(question.visual, assetUrl)
  }
  if (exceedsReviewLimit(answer)) {
    throw new Error(`作答超过 ${REVIEW_LIMIT} 字符送评上限，未截断或发送答案`)
  }
  const fixedScore = ruleBasedScore(result) ?? savedScore
  const codeEvidence = result.codeResult?.total
    ? `代码运行结果：${result.codeResult.verdict}，通过 ${result.codeResult.passed}/${result.codeResult.total} 个用例。` : ''
  const rubric = [question.explanation, codeEvidence].filter(Boolean).join('\n').slice(0, 8000)
  const stem = question.cloze ? `${question.stem}\n${question.cloze.text.replace(/\[\[blank:\d+\]\]/g, '____')}` : question.stem
  const payload = {
    type,
    answerLanguage: type === 'writing' ? question.answerLanguage : undefined,
    stem: stem.slice(0, 8000),
    passage: question.passage?.slice(0, 12000),
    answer,
    image,
    problemImage,
    rubric: rubric || undefined,
    options: isChoice ? question.options : undefined,
    submittedBlanks,
    expectedBlanks: expectedBlanks?.length ? expectedBlanks : undefined,
    authoritativeScore: fixedScore !== undefined ? Math.round(fixedScore * 100) : undefined,
    reference: question.answer.trim().slice(0, 8000),
  }
  const cacheKey = buildLanguageReviewCacheKey(payload)
  if (!options?.force) {
    const cached = getCachedLanguageReview(cacheKey)
    if (cached) return cached
    const pending = getInFlightLanguageReview(cacheKey)
    if (pending) return pending
  }
  const promise = judgeRequest<LanguageReview>('/api/language/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then((review) => {
    setCachedLanguageReview(cacheKey, review)
    return review
  })
  return trackInFlightLanguageReview(cacheKey, promise)
}
