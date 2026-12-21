import { recallApiUrl } from './recallApi'
import { publicStudyMode, publicStudySignedIn, studyRequestHeaders } from './studyIdentity'

const RETRYABLE_GRADING_PATHS = ['/language/review']

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Pin the request to the account that owns this page, including when another tab signs out. */
export async function studyFetch(path: string, init?: RequestInit): Promise<Response> {
  if (!publicStudyMode()) return fetch(recallApiUrl(path), init)
  if (init?.method === 'POST' && !publicStudySignedIn()) {
    return Response.json({ detail: '请先登录帧寻，再使用 AI 服务。' }, { status: 401 })
  }
  const run = async () => {
    const headers = new Headers(init?.headers)
    for (const [name, value] of Object.entries(studyRequestHeaders())) headers.set(name, value)
    const response = await fetch(recallApiUrl(path), { ...init, headers, credentials: 'same-origin', cache: 'no-store' })
    studyRequestHeaders() // An invalidated session must never apply a late result.
    return response
  }
  const response = await run()
  if (response.status === 429 && RETRYABLE_GRADING_PATHS.some((suffix) => path.endsWith(suffix)) && !init?.signal?.aborted) {
    await sleep(1200, init?.signal)
    return run()
  }
  return response
}
