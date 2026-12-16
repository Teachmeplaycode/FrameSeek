import { publicStudyMode } from '../studyIdentity'
import { studyFetch } from '../studyFetch'
import type { AssistMode, ParsedQuestion, QuizQuestion } from '../../types'
import { readLocal, writeLocal } from '../db/browserStorage'

const SETTINGS_KEY = 'review.answer-assist'

export type AssistSettings = {
  enabled: boolean
  /** Offer a continuation after a pause while writing short answers or essays. */
  autoComplete: boolean
}

export type AssistReason = 'unavailable' | 'ok' | 'api-key-missing' | 'model-missing' | 'ollama-down' | 'backend-outdated' | 'backend-down'

export type AssistStatus = {
  available: boolean
  reason: AssistReason
  models: string[]
  defaultModel: string
  url: string
  provider?: 'api' | 'ollama'
  apiProvider?: 'deepseek' | 'openai'
  fallback?: boolean
  version?: string
  error?: string
}

export function readAssistSettings(): AssistSettings {
  try {
    const saved = JSON.parse(readLocal(SETTINGS_KEY) ?? 'null') as Partial<AssistSettings> | null
    return { enabled: Boolean(saved?.enabled), autoComplete: !publicStudyMode() && (saved?.autoComplete ?? true) }
  } catch {
    return { enabled: false, autoComplete: !publicStudyMode() }
  }
}

export function writeAssistSettings(settings: AssistSettings) {
  writeLocal(SETTINGS_KEY, JSON.stringify(settings))
}

export async function fetchAssistStatus(): Promise<AssistStatus> {
  const empty = { available: false, models: [], defaultModel: '', url: '' }
  let response: Response
  try {
    response = await studyFetch('/api/assist/status')
  } catch {
    return { ...empty, reason: 'backend-down' }
  }
  // A 404 means the page is newer than the running backend (it predates the assist API).
  if (response.status === 404) return { ...empty, reason: 'backend-outdated' }
  if (!response.ok) return { ...empty, reason: 'backend-down' }
  const data = await response.json() as Partial<AssistStatus> & { modelInstalled?: boolean }
  const reason: AssistReason = data.reason ?? (!data.available ? 'ollama-down' : data.modelInstalled === false ? 'model-missing' : 'ok')
  return { ...empty, ...data, reason }
}

export function assistStatusText(status: AssistStatus | null): string {
  if (!status) return '正在检查辅助模型…'
  if (publicStudyMode()) return status.available ? '帧寻 AI · 每次请求消耗 1 次提问额度' : status.error || 'AI 服务暂不可用'
  const cloud = status.apiProvider === 'deepseek' ? 'DeepSeek' : '云端 API'
  switch (status.reason) {
    case 'unavailable': return status.error || 'AI 服务暂不可用'
    case 'ok': return status.provider === 'api'
      ? `${status.fallback ? '本地未就绪，当前使用 ' : ''}${cloud} · ${status.defaultModel}`
      : `已连接 Ollama · ${status.defaultModel}`
    case 'api-key-missing': return '请在「云端 API」填入 API Key，或在「用途分配」选择本地模型'
    case 'model-missing': return `Ollama 已连接，但还没有安装 ${status.defaultModel}，运行 ollama pull ${status.defaultModel}`
    case 'ollama-down': return status.error || `连接不到 Ollama（${status.url}）`
    case 'backend-outdated': return '后端还是旧版本，请重启 npm run dev:all 后刷新页面'
    case 'backend-down': return '连接不到本地后端，请先运行 npm run dev:all'
  }
}

export type AssistRequest = {
  mode: AssistMode
  question?: QuizQuestion | ParsedQuestion
  stem?: string
  reference?: string
  userAnswer: string
  level?: number
  context?: string
  model?: string
  signal?: AbortSignal
}

export async function requestAssist(request: AssistRequest): Promise<string> {
  const { question } = request
  const type = question ? (question.type === 'cloze' ? 'cloze' : question.type) : 'knowledge'
  const cloze = question && 'cloze' in question ? question.cloze : undefined
  const reference = request.reference ?? (cloze ? cloze.blanks.map((blank) => blank.answer).join('；') : question?.answer) ?? ''
  const response = await studyFetch('/api/assist/hint', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: request.signal,
    body: JSON.stringify({
      mode: request.mode,
      type,
      stem: (request.stem ?? question?.stem ?? '').slice(0, 4000),
      passage: type === 'reading' ? question?.passage?.slice(0, 6000) : undefined,
      reference: reference.slice(0, 4000),
      accepted: question?.blankAnswers ?? [],
      userAnswer: request.userAnswer.slice(0, 4000),
      level: request.level ?? 1,
      context: (request.context ?? '').slice(0, 2000),
      model: request.model ?? '',
    }),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || typeof payload?.text !== 'string') {
    throw new Error(typeof payload?.detail === 'string' ? payload.detail : 'AI 辅助暂时不可用')
  }
  return payload.text
}

/** Hints make a correct answer count for less toward mastery. */
export function hintPenalty(hints: number): number {
  return Math.max(0.4, 1 - 0.15 * hints)
}
