import { recallApiUrl } from './recallApi'
import { OFFLINE_MESSAGE } from './moduleLoadError'
import { publicStudyMode, publicStudySignedIn, studyRequestHeaders } from './studyIdentity'

const RETRYABLE_GRADING_PATHS = ['/language/review', '/judge/review']
let publicGradingQueue: Promise<unknown> = Promise.resolve()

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

function enqueuePublicGrading<T>(task: () => Promise<T>): Promise<T> {
  const next = publicGradingQueue.then(task, task)
  publicGradingQueue = next.then(() => undefined, () => undefined)
  return next
}

/** A broken line in words a reader understands: the browser itself says "Failed to fetch" or "Load failed". */
async function request(path: string, init?: RequestInit) {
  try {
    return await fetch(recallApiUrl(path), init)
  } catch (error) {
    throw error instanceof TypeError ? new Error(OFFLINE_MESSAGE, { cause: error }) : error
  }
}

/** Pin the request to the account that owns this page, including when another tab signs out. */
export async function studyFetch(path: string, init?: RequestInit): Promise<Response> {
  if (!publicStudyMode()) return request(path, init)
  if (init?.method === 'POST' && !publicStudySignedIn()) {
    return new Response(JSON.stringify({ detail: '请先登录帧寻，再使用 AI 服务。' }), { status: 401 })
  }
  const run = async () => {
    init?.signal?.throwIfAborted()
    const headers = new Headers(init?.headers)
    for (const [name, value] of Object.entries(studyRequestHeaders())) headers.set(name, value)
    const response = await request(path, { ...init, headers, credentials: 'same-origin', cache: 'no-store' })
    studyRequestHeaders() // An invalidated session must never apply a late result.
    return response
  }
  const isGrading = RETRYABLE_GRADING_PATHS.some((suffix) => path.endsWith(suffix))
  if (!isGrading) return run()
  return enqueuePublicGrading(async () => {
    let response = await run()
    for (const delay of [1200, 2400]) {
      if (response.status !== 429 || init?.signal?.aborted) break
      await sleep(delay, init?.signal)
      response = await run()
    }
    return response
  })
}
