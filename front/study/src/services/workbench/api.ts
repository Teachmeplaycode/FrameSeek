import { frameSeekBase } from '../recallApi'
import { publicStudyMode } from '../studyIdentity'
import { studyFetch } from '../studyFetch'
import type { LanguageReview } from '../../types'
import { practiceParts, validFeedback, validWorkbench, type Workbench } from './spec'

async function request(body: object, signal?: AbortSignal) {
  const init = {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal,
  }
  const base = frameSeekBase()
  const response = base !== undefined && !publicStudyMode()
    ? await fetch(`${base}/api/study/workbench`, init)
    : await studyFetch('/api/workbench', init)
  const data: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const detail = data && typeof data === 'object' && 'detail' in data ? data.detail : ''
    throw new Error(typeof detail === 'string' && detail ? detail : '请求失败，请检查出题模型或稍后重试。')
  }
  return data
}

export async function composeWorkbench(prompt: string, keepTask: boolean, signal: AbortSignal) {
  const data = await request({ prompt: prompt.trim(), keepTask }, signal)
  if (!validWorkbench(data)) throw new Error('生成的内容无法安全展示，原来的作答已保留。请重新生成。')
  if (keepTask) data.task = prompt.trim()
  return data
}

export async function reviewWorkbench(sheet: Workbench, answer: string | string[], signal?: AbortSignal, reference?: string): Promise<LanguageReview> {
  if (!validWorkbench(sheet)) throw new Error('题目材料格式无效，无法发送。')
  const { text, images } = practiceParts(sheet, answer)
  if (Array.isArray(answer) && answer.slice(2).filter(Boolean).length !== images.length) {
    throw new Error('作答图片与题目不匹配，请检查后再评阅。')
  }
  const result = await request({ sheet, answer: text, ...(reference && { reference }), ...(images.length ? { images } : {}) }, signal)
  if (!validFeedback(result)) {
    throw new Error('评阅结果不完整，已保留你的作答。')
  }
  return result
}
