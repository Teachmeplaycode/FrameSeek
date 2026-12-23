import { frameSeekBase } from '../recallApi'
import { publicStudyMode } from '../studyIdentity'
import { studyFetch } from '../studyFetch'
import type { LanguageReview } from '../../types'
import { practiceParts, validBlock, validFeedback, validWorkbench, type Block, type Workbench } from './spec'

// An exercise while it is being written. A block is in here only once it is complete.
export type Draft = { title?: string; task?: string; blocks: Block[]; again?: boolean; done?: boolean }

async function* readEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      text += decoder.decode(value, { stream: true })
      for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
        const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(text.slice(0, end))?.[1]
        const event = field('event'), data = field('data')
        if (event && data) yield { event, data: JSON.parse(data) as Record<string, unknown> }
        text = text.slice(end + 2)
      }
    }
  } finally { void reader.cancel().catch(() => {}) }
}

function failure(data: unknown) {
  const detail = data && typeof data === 'object' && 'detail' in data ? data.detail : ''
  return new Error(typeof detail === 'string' && detail ? detail : '请求失败，请检查出题模型或稍后重试。')
}

async function follow(body: ReadableStream<Uint8Array>, onDraft: (draft: Draft) => void) {
  let draft: Draft = { blocks: [] }
  for await (const { event, data } of readEvents(body)) {
    if (event === 'result') return data
    if (event === 'error') throw failure(data)
    if (event === 'again') draft = { blocks: [], again: true }
    else if (event === 'piece') {
      if (validBlock(data.block)) draft = { ...draft, blocks: [...draft.blocks, data.block] }
      for (const key of ['title', 'task'] as const) if (typeof data[key] === 'string') draft = { ...draft, [key]: data[key] }
    }
    onDraft(draft)
  }
  throw new Error('连接中断，题目没有写完，请重试。')
}

/** A server that can stream answers `onDraft` with events, any other one with the finished JSON. */
async function request(body: object, signal?: AbortSignal, onDraft?: (draft: Draft) => void) {
  const init = {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(onDraft && { Accept: 'text/event-stream, application/json' }) },
    body: JSON.stringify(body), signal,
  }
  const base = frameSeekBase()
  const response = base !== undefined && !publicStudyMode()
    ? await fetch(`${base}/api/study/workbench`, init)
    : await studyFetch('/api/workbench', init)
  if (onDraft && response.ok && response.body && response.headers.get('content-type')?.includes('event-stream')) {
    return follow(response.body, onDraft)
  }
  const data: unknown = await response.json().catch(() => null)
  if (!response.ok) throw failure(data)
  return data
}

export async function composeWorkbench(prompt: string, keepTask: boolean, signal: AbortSignal, onDraft?: (draft: Draft) => void) {
  const data = await request({ prompt: prompt.trim(), keepTask }, signal,
    onDraft && (draft => onDraft(keepTask ? { ...draft, task: prompt.trim() } : draft)))
  if (!validWorkbench(data)) throw new Error('生成的内容无法安全展示，原来的作答已保留。请重新生成。')
  if (keepTask) data.task = prompt.trim()
  return data
}

export async function adaptQuestionWorkbench(
  question: { stem: string; type: string; options?: { label: string; text: string }[]; answer?: string; explanation?: string },
  avoidKinds: string[],
  signal: AbortSignal,
  onDraft?: (draft: Draft) => void,
) {
  const payload: Record<string, unknown> = {
    adapt: true,
    stem: question.stem.trim().slice(0, 4000),
    type: question.type,
  }
  if (question.options?.length) {
    payload.options = question.options.slice(0, 8).map(o => ({ label: o.label.slice(0, 8), text: o.text.slice(0, 900) }))
  }
  if (question.answer?.trim()) payload.answer = question.answer.trim().slice(0, 4000)
  if (question.explanation?.trim()) payload.explanation = question.explanation.trim().slice(0, 2000)
  if (avoidKinds.length) payload.avoidKinds = [...new Set(avoidKinds)].slice(0, 8)
  const data = await request(payload, signal, onDraft)
  if (!validWorkbench(data)) throw new Error('动态界面内容无法安全展示，已保留原题形式。')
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
