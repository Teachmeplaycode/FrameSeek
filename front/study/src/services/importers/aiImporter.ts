import { studyFetch } from '../studyFetch'
import type { AiImportJob, AiSettings, ImportedText, ImportMode, ParsedQuestion, QuestionType } from '../../types'
import { readLocal, removeLocal, writeLocal } from '../db/browserStorage'

export const PENDING_IMPORT_KEY = 'review.pending-ai-import'

export function isRetryableOrganizationTransport(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true
  if ('terminal' in error && error.terminal === true) return false
  if (!('status' in error) || typeof error.status !== 'number') return true
  return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600)
}

export async function aiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await studyFetch(`/api/ai${path}`, init)
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw Object.assign(new Error(typeof payload?.detail === 'string' ? payload.detail : 'AI 服务暂时不可用，请确认后端已启动'), { status: response.status })
  }
  return payload as T
}

export function getAiSettings(): Promise<AiSettings> {
  return aiRequest('/settings')
}

export type MaterialOptions = { perPoint: number; types: QuestionType[]; search: boolean }

/** Use identical extracted bytes for an initial job and any subsequent resume. Keep the original in IndexedDB. */
export async function aiImportFile(file: File, signal?: AbortSignal) {
  if (!/\.doc$/i.test(file.name)) return file
  const { readLegacyDoc } = await import('./legacyDoc')
  const { text } = await readLegacyDoc(file, signal)
  const upload = new File([text], file.name.replace(/\.doc$/i, '.txt'), { type: 'text/plain' })
  if (upload.size > 25 * 1024 * 1024) throw new Error('DOC 提取文字超过 25MB，请拆分文件。')
  return upload
}

export async function startAiImport(
  file: File,
  mode: ImportMode = 'questions',
  options?: MaterialOptions,
  background?: { requestId: string; signal: AbortSignal; inspectWordLayout?: boolean },
): Promise<AiImportJob> {
  if (file.size > 25 * 1024 * 1024) throw new Error('文件不能超过 25MB')
  const body = new FormData()
  body.append('file', await aiImportFile(file, background?.signal))
  body.append('mode', mode)
  if (options) {
    body.append('perPoint', String(options.perPoint))
    body.append('types', options.types.join(','))
  }
  if (mode === 'material') body.append('search', String(options?.search ?? false))
  if (background) {
    body.append('request_id', background.requestId)
    body.append('background_explanations', 'true')
  }
  if (background?.inspectWordLayout) body.append('source_layout', 'annotated-docx')
  const job = await aiRequest<AiImportJob>('/imports', { method: 'POST', body, signal: background?.signal })
  if (!background) writeLocal(PENDING_IMPORT_KEY, job.id)
  return job
}

export async function waitForAiImport(id: string, onProgress: (job: AiImportJob) => void | Promise<void>, signal?: AbortSignal): Promise<ImportedText> {
  while (true) {
    let job: AiImportJob
    try {
      job = await aiRequest<AiImportJob>(`/imports/${encodeURIComponent(id)}`, { signal })
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 404 && readLocal(PENDING_IMPORT_KEY) === id) removeLocal(PENDING_IMPORT_KEY)
      throw error
    }
    await onProgress(job)
    if (job.status === 'complete') {
      if (job.result) return job.result
      throw Object.assign(new Error('整理任务已结束，但未返回可核对的结果'), { terminal: true })
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      if (readLocal(PENDING_IMPORT_KEY) === id) removeLocal(PENDING_IMPORT_KEY)
      throw Object.assign(new Error(job.error || '已取消导入'), {
        terminal: true, canResume: Boolean(job.canResume), jobStatus: job.status, errorKind: job.errorKind,
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 1400))
  }
}

export async function startKnowledgeImport(sourceFile: string, questions: ParsedQuestion[]): Promise<AiImportJob> {
  const job = await aiRequest<AiImportJob>('/imports/knowledge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceFile,
      questions: questions.slice(0, 1500).map((question) => ({ id: question.id, stem: question.stem.slice(0, 4000), answer: question.answer.slice(0, 4000) })),
    }),
  })
  writeLocal(PENDING_IMPORT_KEY, job.id)
  return job
}
