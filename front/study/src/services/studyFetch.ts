import { recallApiUrl } from './recallApi'
import { publicStudyMode, publicStudySignedIn, studyRequestHeaders } from './studyIdentity'

/** Pin the request to the account that owns this page, including when another tab signs out. */
export async function studyFetch(path: string, init?: RequestInit): Promise<Response> {
  if (!publicStudyMode()) return fetch(recallApiUrl(path), init)
  if (init?.method === 'POST' && !publicStudySignedIn()) {
    return Response.json({ detail: '请先登录帧寻，再使用 AI 服务。' }, { status: 401 })
  }
  const headers = new Headers(init?.headers)
  for (const [name, value] of Object.entries(studyRequestHeaders())) headers.set(name, value)
  const response = await fetch(recallApiUrl(path), { ...init, headers, credentials: 'same-origin', cache: 'no-store' })
  studyRequestHeaders() // An invalidated session must never apply a late result.
  return response
}
