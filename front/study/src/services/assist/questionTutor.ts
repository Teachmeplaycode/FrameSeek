import { recallApiUrl } from '../recallApi'
import { isMathQuestionType, isMathImage, mathResponse } from '../questions/mathResponse'
import { isChoiceQuestion } from '../questions/visualQuestion'
import type { GradeStatus, ParsedQuestion, QuizQuestion } from '../../types'

export type TutorMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  model?: string
  provider?: string
}

export type TutorAskRequest = {
  question: QuizQuestion | ParsedQuestion
  userAnswer?: string | string[]
  expectedAnswer?: string
  explanation?: string
  status?: GradeStatus
  revealAnswer: boolean
  context?: string
  prompt: string
  history: Pick<TutorMessage, 'role' | 'content'>[]
  model?: string
  signal?: AbortSignal
}

export type TutorAskResult = {
  answer: string
  provider?: string
  model?: string
}

export function formatUserAnswerForTutor(question: QuizQuestion | ParsedQuestion, value: string | string[] | undefined): string {
  if (value === undefined) return ''
  if (isMathQuestionType(question.type)) {
    const [, working, image] = mathResponse(value, question.type)
    const parts = [working.trim()]
    if (isMathImage(image)) parts.push('（含作答手写图）')
    return parts.filter(Boolean).join(' ')
  }
  const text = Array.isArray(value) ? value.map((item, idx) => `第${idx + 1}空：${item || '（空）'}`).join('；') : value
  if (!text.trim()) return ''
  if (question.type === 'true_false') {
    if (text === '√') return '正确'
    if (text === '×') return '错误'
  }
  if (isChoiceQuestion(question) && question.options.length) {
    const labels = /^[A-H]+$/i.test(text.trim()) ? [...text.trim().toUpperCase()] : [text.trim()]
    return labels
      .map((label) => {
        const option = question.options.find((item) => item.label.toUpperCase() === label.toUpperCase())
        return option ? `${option.label}. ${option.text}` : label
      })
      .join('；')
  }
  return text
}

export async function askQuestionTutor(request: TutorAskRequest): Promise<TutorAskResult> {
  const { question } = request
  const cloze = 'cloze' in question ? question.cloze : undefined
  const fallbackReference = cloze ? cloze.blanks.map((blank) => blank.answer).join('；') : question.answer
  const reference = request.expectedAnswer?.trim() || fallbackReference || ''
  const explanation = request.explanation?.trim() || question.explanation || ''
  const isCorrect = request.status === 'correct' ? true : request.status === 'wrong' || request.status === 'partial' ? false : null

  let response: Response
  try {
    response = await fetch(recallApiUrl('/api/assist/ask'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: request.signal,
      body: JSON.stringify({
        type: question.type,
        stem: question.stem.slice(0, 4000),
        options: question.options.slice(0, 12).map((opt) => `${opt.label}. ${opt.text}`.slice(0, 500)),
        passage: question.passage?.slice(0, 6000) ?? '',
        reference: reference.slice(0, 4000),
        explanation: explanation.slice(0, 4000),
        userAnswer: formatUserAnswerForTutor(question, request.userAnswer).slice(0, 4000),
        isCorrect,
        revealAnswer: request.revealAnswer,
        context: (request.context ?? '').slice(0, 2000),
        question: request.prompt.trim().slice(0, 1000),
        history: request.history.slice(-10).map((turn) => ({ role: turn.role, content: turn.content.slice(0, 4000) })),
        model: request.model ?? '',
      }),
    })
  } catch (cause) {
    if (request.signal?.aborted) throw cause
    throw new Error('连接不到本地后端，请确认服务已启动')
  }

  if (response.status === 404) {
    throw new Error('后端还是旧版本，请重启服务后重试')
  }
  const payload = await response.json().catch(() => null)
  if (!response.ok || typeof payload?.answer !== 'string') {
    throw new Error(typeof payload?.detail === 'string' ? payload.detail : 'AI 答疑暂时不可用')
  }
  return {
    answer: payload.answer,
    provider: typeof payload.provider === 'string' ? payload.provider : undefined,
    model: typeof payload.model === 'string' ? payload.model : undefined,
  }
}
