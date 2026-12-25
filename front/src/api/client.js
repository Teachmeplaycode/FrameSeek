import { PARTS_FROM, persist, sendParts } from './uploadParts'

// When VITE_API_BASE is set the UI talks to the real backend; otherwise it runs on mocks.
const API_BASE = import.meta.env.VITE_API_BASE

// FastAPI errors carry `detail` as text, or as { code, message } (e.g. login_required, quota_exceeded).
const errorText = (body) => body?.message || (typeof body?.detail === 'object' ? body.detail?.message : body?.detail)
const errorCode = (body) => body?.code || (typeof body?.detail === 'object' ? body.detail?.code : undefined)

// A request that did not get through: on the site that is the line, on one's own machine a server that isn't running.
const ownMachine = () => /^(localhost|127\.|\[::1\])/.test(globalThis.location?.hostname || 'localhost')
const unreachable = (service) => Object.assign(
  new Error(ownMachine() ? `无法连接${service}，请确认后端已启动` : '网络连接中断，请检查网络后重试'), { offline: true },
)
const unavailable = (service) => (ownMachine() ? `${service}未启动或暂时不可用` : '服务器暂时没有响应，请稍后再试')
// The gateway's own answers while the server restarts, and a body that was cut off: worth trying again.
const passing = (status) => [400, 408, 425, 502, 503, 504].includes(status)

/** One request with a body, by XHR for its progress. `patience`: ms without any progress that count as a lost line. */
function sendBody(method, path, body, { onProgress, signal, patience = 0 } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const xhr = new XMLHttpRequest()
    let timer = 0
    const lost = () => reject(unreachable('分析服务'))
    const watch = () => {
      if (!patience) return
      clearTimeout(timer)
      timer = setTimeout(() => { lost(); xhr.abort() }, patience)
    }
    const abort = () => xhr.abort()
    xhr.open(method, `${API_BASE || ''}${path}`)
    xhr.upload.onprogress = (event) => { watch(); if (event.lengthComputable) onProgress?.(event.loaded, event.total) }
    xhr.onload = () => {
      let answer = null
      try {
        answer = JSON.parse(xhr.responseText)
      } catch {
        answer = null
      }
      if (xhr.status < 300 && answer) return resolve(answer)
      const message = errorText(answer) || (xhr.status >= 500 ? unavailable('分析服务') : `上传失败（HTTP ${xhr.status}）`)
      return reject(Object.assign(new Error(message), { code: errorCode(answer), status: xhr.status, final: !passing(xhr.status) }))
    }
    xhr.onerror = lost
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'))
    xhr.onloadend = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    signal?.addEventListener('abort', abort, { once: true })
    watch()
    xhr.send(body)
  })
}

/** Wait some seconds, or until the browser is online again or its page is looked at again. */
const pauseUntilOnline = (signal) => (seconds) => new Promise((resolve, reject) => {
  const settle = (done) => () => {
    clearTimeout(timer)
    window.removeEventListener('online', back)
    document.removeEventListener('visibilitychange', seen)
    signal?.removeEventListener('abort', stop)
    done()
  }
  const back = settle(resolve)
  const stop = settle(() => reject(signal.reason))
  const seen = () => { if (document.visibilityState === 'visible') back() }
  const timer = setTimeout(back, (navigator.onLine === false ? 600 : seconds) * 1000)
  window.addEventListener('online', back)
  document.addEventListener('visibilitychange', seen)
  signal?.addEventListener('abort', stop, { once: true })
})

// `ticket.id` is the upload on the server; the caller keeps the ticket, and with it what has arrived already.
async function openUpload(file, ticket, signal) {
  if (ticket.id) {
    try {
      return await linkRequest(`/api/uploads/${ticket.id}`, { signal })
    } catch (err) {
      if (err.code !== 'upload_gone') throw err
    }
  }
  const upload = await linkRequest('/api/uploads', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: file.name, size: file.size }), signal,
  })
  ticket.id = upload.id
  return upload
}

/**
 * Upload a local video to the backend, which then samples frames and transcribes it like a link.
 * Resolves to the same job snapshot as createLinkJob. With a `ticket` (an empty object, kept by the caller) a
 * large file goes in parts, and calling again with the same ticket goes on where the line broke.
 */
export async function uploadVideo(file, { task = '', sampling = null, sessionId = null, sourceOrder = null, ticket = null, onProgress, onWait, signal } = {}) {
  const form = new FormData()
  form.append('task', task)
  if (sampling) form.append('sampling', JSON.stringify(sampling))
  if (sessionId) form.append('session_id', sessionId)
  if (Number.isInteger(sourceOrder) && sourceOrder >= 0) form.append('source_order', String(sourceOrder))
  try {
    if (!ticket || file.size <= PARTS_FROM) {
      form.append('file', file)
      return await sendBody('POST', '/api/videos', form, { signal, onProgress: (sent, all) => onProgress?.(sent / all) })
    }
    const again = { pause: pauseUntilOnline(signal), onWait, signal }
    const upload = await persist(() => openUpload(file, ticket, signal), again)
    await sendParts(upload, file.size, {
      ...again,
      onProgress,
      send: (index, from, to, part) => sendBody('PUT', `/api/uploads/${upload.id}/${index}`, file.slice(from, to), { ...part, patience: 45_000 }),
    })
    form.append('upload_id', upload.id)
    return await persist(() => sendBody('POST', '/api/videos', form, { signal }), again)
  } catch (err) {
    // A file picked from a cloud drive, or changed since: the browser reports that as a lost line, too.
    if (err.offline && !await file.slice(0, 1).arrayBuffer().then(() => true, () => false)) {
      throw new Error('读不到这个文件了，它可能被移动、改过，或还在云盘里。请先存到本机，再重新选择')
    }
    throw err
  }
}

const AGENT_DELAYS = [250, 750]
const IMPORT_DELAYS = [150, 450, 1200]
const TEMPORARY_STREAM_STATUS = new Set([408, 502, 503, 504])
const disconnected = (message) => Object.assign(new Error(message), { code: 'stream_disconnected' })

function reconnectAfter(delay, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, delay)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function fetchEventStream(url, options, onEvent, interrupted, httpError) {
  const ctl = new AbortController()
  const stop = () => ctl.abort()
  const { signal } = options
  signal?.throwIfAborted()
  signal?.addEventListener('abort', stop, { once: true })
  let timer
  const renew = () => {
    clearTimeout(timer)
    timer = setTimeout(stop, 45000)
  }
  renew()
  try {
    await receiveStream(url, { ...options, signal: ctl.signal }, onEvent, interrupted, httpError, renew)
  } catch (err) {
    signal?.throwIfAborted()
    if (ctl.signal.aborted) throw Object.assign(interrupted(), { timedOut: true })
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

async function receiveStream(url, options, onEvent, interrupted, httpError, renew) {
  let response
  try {
    response = await fetch(url, options)
  } catch (err) {
    if (err.name === 'AbortError') throw err
    options.signal?.throwIfAborted()
    throw interrupted()
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const code = errorCode(body)
    if (renew && response.status === 429 && (!code || code === 'rate_limited')) {
      const retryIn = Number(response.headers.get('retry-after')) * 1000
      if (Number.isFinite(retryIn) && retryIn <= 5000) throw Object.assign(interrupted(), { limited: true, retryIn })
    }
    if (!code && TEMPORARY_STREAM_STATUS.has(response.status)) throw interrupted()
    throw Object.assign(new Error(errorText(body) || httpError(response.status)), { code, status: response.status })
  }
  if (!response.body) throw interrupted()
  await readEventStream(response, onEvent, interrupted, renew)
}

async function followEventStream(connect, since, onEvent, signal, { interrupted, terminal, incomplete }) {
  const delays = terminal ? AGENT_DELAYS : IMPORT_DELAYS
  let cursor = since
  let numbered = false
  let finished = false
  const apply = (event) => {
    const sequenced = Number.isInteger(event.seq) && event.seq >= 0
    if (sequenced && event.seq < cursor) return
    onEvent(event)
    if (sequenced) {
      numbered = true
      cursor = event.seq + 1
    }
    if (terminal?.(event)) finished = true
  }
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted()
    try {
      await connect(cursor, apply)
      if (numbered && !finished && (terminal || incomplete?.())) throw interrupted()
      return
    } catch (err) {
      signal?.throwIfAborted()
      if (err.code !== 'stream_disconnected') throw err
      if (finished) return
      if (attempt === delays.length) throw err
      const delay = Math.max(delays[attempt], err.retryIn || 0)
      if (terminal) {
        const reason = err.limited ? '请求限流' : err.timedOut ? '等待超时' : '连接中断'
        onEvent({ type: 'progress.update', reconnect: true, step: reason + '，' + delay / 1000 + ' 秒后续接（' + (attempt + 1) + '/2）' })
      }
      await reconnectAfter(delay, signal)
    }
  }
}

/**
 * Start an agent run and stream its events. A request ID lets an interrupted stream reattach
 * to its original run without beginning a second answer.
 */
export async function streamAgentRun(request, onEvent, signal, { since = 0, resume = false } = {}) {
  if (!API_BASE && !request.link) {
    const { mockAgentRun } = await import('./mock')
    signal?.throwIfAborted()
    return mockAgentRun(request, onEvent, signal)
  }
  const endpoint = `${API_BASE || ''}/api/agent/runs`
  const interrupted = () => disconnected('与分析服务的连接中断')
  const connect = (cursor, receive) => {
    const query = resume || cursor > 0 ? `?since=${cursor}&resume=true` : ''
    return fetchEventStream(endpoint + query, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(request),
      signal,
    }, receive, interrupted, (status) => `分析服务请求失败（HTTP ${status}）`)
  }
  if (!request.request_id) return connect(0, onEvent)
  const terminal = (event) => event.type === 'run.completed' || event.type === 'run.error'
  await followEventStream(connect, since, onEvent, signal, { interrupted, terminal })
}

export async function replayAgentRun(requestId, onEvent, signal, { since = 0 } = {}) {
  const endpoint = `${API_BASE || ''}/api/agent/runs/${encodeURIComponent(requestId)}/events`
  const interrupted = () => disconnected('与分析服务的连接中断')
  const connect = (cursor, receive) => fetchEventStream(`${endpoint}?since=${cursor}`, {
    headers: { Accept: 'text/event-stream' },
    signal,
  }, receive, interrupted, (status) => `分析服务请求失败（HTTP ${status}）`)
  const terminal = (event) => event.type === 'run.completed' || event.type === 'run.error'
  await followEventStream(connect, since, onEvent, signal, { interrupted, terminal })
}

export const stopAgentRun = (requestId, { signal } = {}) => (
  linkRequest(`/api/agent/runs/${encodeURIComponent(requestId)}/stop?pending=true`, { method: 'POST', signal })
)

export async function readEventStream(response, onEvent, interrupted, onChunk) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read().catch((err) => {
        if (interrupted && err.name !== 'AbortError') throw interrupted()
        throw err
      })
      if (done) break
      onChunk?.()
      buffer += value
      let separator
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const lines = buffer.slice(0, separator.index).split(/\r?\n/)
        buffer = buffer.slice(separator.index + separator[0].length)
        const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')
        const name = lines.find((line) => line.startsWith('event:'))?.slice(6).trim()
        if (data) onEvent(JSON.parse(data), name)
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => {})
    throw err
  } finally {
    reader.releaseLock()
  }
}

// ---- Video links ------------------------------------------------------------------------
// Links always need the backend (it resolves the platform and samples frames remotely).
// In development Vite proxies /api to it, so an empty base works.
const LINK_BASE = API_BASE || ''
/** A backend path (e.g. a replay frame) as a URL the page can load. */
export const apiUrl = (path) => `${LINK_BASE}${path}`
const LINK_RE = /https?:\/\/\S+|\bBV[0-9A-Za-z]{10}\b|(?<![0-9A-Za-z])av\d+\b/i

/** True when the pasted text contains something the backend can resolve. */
export const looksLikeLink = (text) => LINK_RE.test(text || '')

async function linkRequest(path, init = {}) {
  let response
  try {
    response = await fetch(`${LINK_BASE}${path}`, init)
  } catch (err) {
    if (err.name === 'AbortError') throw err
    throw unreachable('解析服务')
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    const err = new Error(errorText(body) || (response.status >= 500 ? unavailable('解析服务') : `请求失败（HTTP ${response.status}）`))
    err.code = errorCode(body)
    err.status = response.status
    err.final = !passing(response.status)
    err.retryable = body?.retryable ?? body?.detail?.retryable
    throw err
  }
  return body
}

/**
 * Upload pictures (screenshots, a saved image post): the backend makes them an image job — no
 * sampling or speech, the text on each picture read once. Same snapshot as createLinkJob.
 */
export function uploadImages(files, { task = '', onProgress, signal } = {}) {
  const form = new FormData()
  for (const f of files) form.append('files', f)
  form.append('task', task)
  return sendBody('POST', '/api/images', form, { signal, onProgress: (sent, all) => onProgress?.(sent / all) })
}

/** Resolve a link's metadata (title, duration, parts) without starting frame sampling. */
export function resolveLink(url, { part = null, signal } = {}) {
  return linkRequest('/api/links/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, ...(part != null ? { part } : {}) }),
    signal,
  })
}

/** Resolve a link and start remote frame sampling. Returns { job_id, session_id, video, slots, coverage }. */
export function createLinkJob(url, { task = '', sampling = null, sessionId, sourceOrder, signal } = {}) {
  return linkRequest('/api/link-jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, task, ...(sampling ? { sampling } : {}),
      ...(sessionId ? { session_id: sessionId, source_order: sourceOrder } : {}) }),
    signal,
  })
}

/** A link job's snapshot: { job_id, video, running, slots, coverage, transcript, screentext }. */
export const getLinkJob = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}`, { signal })
export const findObject = (jobId, query, scope, signal) => linkRequest(`/api/link-jobs/${jobId}/object-search`, {
  method: 'POST', signal, cache: 'no-store',
  headers: { 'Content-Type': 'application/json', ...(scope && { 'X-Study-Scope': scope }) },
  body: JSON.stringify(query),
})
export const getLinkTranscript = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/transcript`, { signal })
export const editTranscriptEntities = (jobId, decision, signal) =>
  linkRequest(`/api/link-jobs/${encodeURIComponent(jobId)}/transcript/entities`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(decision), signal,
  })
export function overviewRequest({ job_id, id }, { since = 0, version, action, signal } = {}) {
  const path = `/api/link-jobs/${encodeURIComponent(job_id)}/overviews/${encodeURIComponent(id)}`
  if (action) return linkRequest(path, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }) })
  return linkRequest(`${path}?${version ? 'version=' + version : 'since=' + since}`, { signal, cache: 'no-store' })
}

/** Ask the backend to sample the missing frames again. Returns { retrying, since }. */
export function retryLinkJob(jobId, { signal, transcriptOnly = false } = {}) {
  return linkRequest(`/api/link-jobs/${jobId}/retry${transcriptOnly ? '?transcript_only=true' : ''}`, { method: 'POST', signal })
}

/** The video's shot changes for the timeline: { status: running | done | failed | unavailable, cuts: [seconds] }. */
export const fetchCuts = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/cuts`, { signal })

/** The tutorial's step cards: { status: none | running | done | empty, steps: [{ n, time, action, detail, frame }], message }. */
export const getSteps = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/steps`, { signal })
/** Build them (one model call, counted as a question); resolves to the same shape. */
export const buildSteps = (jobId) => linkRequest(`/api/link-jobs/${jobId}/steps`, { method: 'POST' })
/** Comments and danmaku matched to the steps: { status: none | running | done | empty | unavailable, groups: [{ step, stuck, fixes, items }], read, message }. */
/** Before comparing tutorials (backend modules/tutorials/compare_check.py): { items: [{ url, ok, title, about, error }], same: true | false | null, topic, message }. Imports nothing. */
export const checkCompare = (urls, { signal } = {}) => linkRequest('/api/compare/check', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls }), signal,
})
export const getStepComments = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/step-comments`, { signal })
/** Read the comment section against the steps (one model call, counted as a question). */
export const buildStepComments = (jobId) => linkRequest(`/api/link-jobs/${jobId}/step-comments`, { method: 'POST' })
/** The step cards' self-check (backend modules/tutorials/steps_review.py): { status: none | running | done | empty | stale, issues: [{ kind: missing | order | param, time, step, note }], message }. */
export const getStepsReview = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/steps/review`, { signal })
/** Check the cards (one model call, counted as a question); resolves to the same shape. */
export const buildStepsReview = (jobId) => linkRequest(`/api/link-jobs/${jobId}/steps/review`, { method: 'POST' })
/** The automatic step cards (backend modules/tutorials/steps_pipeline.py): { run: { stage: idle | queued | steps | review | done | failed, label, waiting, rebuilt, message }, steps, review }. */
export const getStepsAuto = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/steps/auto`, { signal })
/** Start it (nothing new while it runs; counts as a question only when cards have to be made); same shape. */
export const startStepsAuto = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/steps/auto`, { method: 'POST', signal })
/** Videos the platform recommends beside this one (Bilibili): { status, items: [{ url, title, author, duration, views, cover, imported }] }. */
export const getRelated = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/related`, { signal })
/** The 抄作业 node graph (backend modules/blender/recipe.py): { status, trees, version_notes, unsure, tips, layout, editable }. */
export const getRecipe = (jobId) => linkRequest(`/api/link-jobs/${jobId}/recipe`)
/** The 抄作业 graph as a Blender Python script that builds it (backend modules/blender/recipe_script.py). */
export const recipeScriptUrl = (jobId) => `${LINK_BASE}/api/link-jobs/${jobId}/recipe/script`
export async function fetchRecipeScript(jobId) {
  const response = await fetch(recipeScriptUrl(jobId))
  if (!response.ok) throw new Error('脚本生成失败')
  return response.text()
}
/** The person's own Blender through the 帧寻 Bridge add-on (local app only): { available, connected, blender, message }. */
export const blenderStatus = () => linkRequest('/api/blender/status')
export const blenderAddonUrl = () => `${LINK_BASE}/api/blender/addon`
/** Build the graph (one tree, or all) in the open Blender. */
export const applyRecipe = (jobId, tree = null) => linkRequest(`/api/link-jobs/${jobId}/recipe/apply`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tree }),
})
/** 对答案: the person's tree in Blender against the graph → { done, summary, findings: [{ kind, text, node?, from?, to? }] }. */
export const checkRecipe = (jobId, tree) => linkRequest(`/api/link-jobs/${jobId}/recipe/check`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tree }),
})
/** AI 修改: the model edits one tree (and builds each try in the connected Blender) → { summary, changes, problems, checks, preview, recipe }. */
export const reviseRecipe = (jobId, tree, instruction) => linkRequest(`/api/link-jobs/${jobId}/recipe/revise`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tree, instruction }),
})
/** Back to the graph before the last AI 修改. */
export const undoRecipe = (jobId) => linkRequest(`/api/link-jobs/${jobId}/recipe/undo`, { method: 'POST' })
/** Where the nodes were dragged to on the canvas: { tree index: { node id: [x, y] } }. */
export const saveRecipeLayout = (jobId, positions) => linkRequest(`/api/link-jobs/${jobId}/recipe/layout`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ positions }),
})
/** A comparison of 2–5 tutorials built before: { status: none | done | empty, videos, rows: [{ op, cells, note }], summary, message }. */
export const getCompare = (ids, { signal } = {}) => linkRequest(`/api/compare?ids=${ids.join(',')}`, { signal })
/** Align their step cards (steps built first where missing); counted as one question. */
export const buildCompare = (ids) => linkRequest('/api/compare', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
})
/** The video's chapter list: { status, chapters: [{ start, end, title, summary }], message }. */
export const fetchChapters = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/chapters`, { signal })

/** Global full-text search across the current owner's chat messages and saved notes. */
export const searchGlobal = (q, { limit = 8, signal } = {}) => {
  const params = new URLSearchParams({ q: String(q || ''), limit: String(limit) })
  return linkRequest(`/api/search?${params.toString()}`, { signal })
}

/** Replay a stretch framed on the timeline, without the model. Returns { manual: 'replay', events } (saved in the session). */
export const manualReplay = (jobId, start, end, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/replay`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ start, end }),
  signal,
})

/** How a cited moment can be looked at again: { state: original | cache | none, label, message } */
export const fetchSource = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/source`, { signal })
/** Delete a kept upload (frames, text and answers stay); resolves to the new source state. */
export const deleteSource = (jobId) => linkRequest(`/api/link-jobs/${jobId}/source`, { method: 'DELETE' })
/** The original video for <video src>: a kept upload, or the platform's MP4 relayed by the backend. */
export const mediaUrl = (jobId) => `${LINK_BASE}/api/link-jobs/${jobId}/media`

/** A stretch of the original cut out as a GIF (≤30 s) or an MP4 (≤60 s): { blob, name, fps, width, note }.
 *  look: { fps, width, speed, dither: 'bayer' | 'sierra' | 'none', maxMb, crop: 'x,y,w,h' (fractions) } (an MP4 uses speed and crop). */
export async function fetchClip(jobId, start, end, format, look = {}, { signal } = {}) {
  const q = new URLSearchParams({ start: start.toFixed(2), end: end.toFixed(2), format })
  for (const [k, v] of Object.entries({ fps: look.fps, width: look.width, speed: look.speed, dither: look.dither, max_mb: look.maxMb, crop: look.crop })) {
    if (v !== undefined && v !== null) q.set(k, String(v))
  }
  const res = await fetch(`${LINK_BASE}/api/link-jobs/${jobId}/clip?${q}`, { signal })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.detail || '截取失败，请稍后再试')
  }
  const blob = await res.blob()
  const disposition = res.headers.get('content-disposition') || ''
  const name = decodeURIComponent((disposition.match(/filename\*=utf-8''([^;]+)/i) || [])[1] || '') || `帧寻片段.${format}`
  return { blob, name, fps: Number(res.headers.get('x-clip-fps')) || null, width: Number(res.headers.get('x-clip-width')) || null,
    note: decodeURIComponent(res.headers.get('x-clip-note') || '') }
}

/** Save a blob as a file under `name`. */
export function saveBlob(blob, name) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}

/** Keep a clip studio card with its session (backend /studio). */
export async function saveStudio(jobId, text, [start, end], format, command = null) {
  const res = await fetch(`${LINK_BASE}/api/link-jobs/${jobId}/studio`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, start, end, format, ...(command ? { command } : {}) }) })
  if (!res.ok) throw new Error('保存截取卡片失败')
}

/** Cut and save in one go (the timeline's range menu). */
export async function downloadClip(jobId, start, end, format) {
  const { blob, name } = await fetchClip(jobId, start, end, format)
  saveBlob(blob, name)
  return name
}
/** Questions worth asking about this video: { status: waiting | running | done | failed, questions: [{ question, kind, label, hint }] } */
export const fetchSuggestions = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/suggestions`, { signal })

/** A picture added to the next question (a screenshot of where one is stuck): { id, url, width, height }. */
export async function uploadAttachment(jobId, file, { signal } = {}) {
  const form = new FormData()
  form.append('file', file)
  const image = await linkRequest(`/api/link-jobs/${jobId}/attachments`, { method: 'POST', body: form, signal })
  // Sent messages load the stored image, so use the same API base as restored messages.
  return { ...image, url: apiUrl(image.url) }
}

/** The rest of the question being typed, for the composer's grey Tab completion ('' when unsure). */
export const completeQuestion = (jobId, text, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/complete`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal,
}).then((body) => body?.completion || '')
export const linkFrameUrl = (jobId, index) => `${LINK_BASE}/api/link-jobs/${jobId}/frames/${index}.jpg`
/** A step card's picture: its own sharper one when the cards were made with it, else the nearest keyframe. */
export const stepShotUrl = (jobId, step) => (step.shot ? `${LINK_BASE}/api/link-jobs/${jobId}/steps/${step.n}.jpg` : linkFrameUrl(jobId, step.frame))

/** Follow the same media job from its next unread event after a temporary disconnect. */
export async function streamLinkJob(jobId, since, onEvent, signal, { incomplete } = {}) {
  const interrupted = () => disconnected('与解析服务的连接中断，请恢复解析')
  const connect = (cursor, receive) => receiveStream(`${LINK_BASE}/api/link-jobs/${jobId}/events?since=${cursor}`,
    { headers: { Accept: 'text/event-stream' }, signal }, receive, interrupted, (status) => `HTTP ${status}`)
  await followEventStream(connect, since, onEvent, signal, { interrupted, incomplete })
}

// ---- Saved conversations (with one or more video jobs; kept in SQLite) -------------------

/** Most recently used first: [{ id, title, author, video_id, duration, frames_ok, frames_total, cover_index, questions, last_question, updated }] */
export const listSessions = ({ signal } = {}) => linkRequest('/api/sessions', { signal }).then((body) => body.sessions)

export const listSessionsWithFolders = ({ signal } = {}) => linkRequest('/api/sessions', { signal }).then((body) => ({
  sessions: body.sessions || [],
  folders: body.folders || [],
}))

export const createSessionFolder = (name) => postJson('/api/session-folders', { name }).then((body) => body.folder)

export const renameSessionFolder = (id, name) => linkRequest(`/api/session-folders/${id}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name }),
}).then((body) => body.folder)

export const deleteSessionFolder = (id) => linkRequest(`/api/session-folders/${id}`, { method: 'DELETE' })

export const moveSessionToFolder = (sessionId, folderId) => linkRequest(`/api/sessions/${sessionId}/folder`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ folder_id: folderId ?? null }),
})

/** Finished tutorials anyone may open on the public site (backend SAMPLE_SESSIONS). */
export const listSamples = () => linkRequest('/api/samples').then((body) => body.samples || []).catch(() => [])

/** Job snapshot (video, slots, coverage, running, seq) plus { task, messages }. */
export const getSession = (id, { signal } = {}) => linkRequest(`/api/sessions/${id}`, { signal })

export const deleteSession = (id) => linkRequest(`/api/sessions/${id}`, { method: 'DELETE' })

/** The session-note export as a URL: format=md downloads a zip (笔记.md + images/),
 * format=pdf opens a print-styled page (the browser's Print → PDF). `ids` limits the export
 * to those saved message ids; null means the whole conversation, empty is rejected. */
export function exportSessionUrl(id, { format = 'md', ids = null } = {}) {
  const params = new URLSearchParams()
  if (format !== 'md') params.set('format', format)
  if (ids !== null) params.set('ids', ids.join(','))
  const query = params.toString()
  return `${LINK_BASE}/api/sessions/${id}/export${query ? `?${query}` : ''}`
}

/** { ok, platforms, model, public }: `public` is the web demo, where each browser sees only its own
 * sessions and platform logins are closed. */
export const getHealth = () => linkRequest('/api/health', { cache: 'no-store' })

// ---- Web demo: accounts and daily allowances (backend modules/accounts/members.py) ---------------
const postJson = (path, body) => linkRequest(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
export const signUp = (name, password) => postJson('/api/auth/register', { name, password })
export const signIn = (name, password) => postJson('/api/auth/login', { name, password })
export const signOut = () => postJson('/api/auth/logout', {})
/** A one-click guest account (a small daily allowance, kept by this browser only). */
export const startGuest = () => postJson('/api/auth/guest', {})
/** Full-page link to sign in with GitHub or Google (the backend redirects back to the app). */
export const oauthUrl = (provider) => `${LINK_BASE}/api/auth/${provider}/start`

// ---- Platform logins (cookies stay in the backend; only status comes back) -------------

/** [{ id, label, purpose, app, configured, source, user, expires, valid }] */
export const listAccounts = () => linkRequest('/api/accounts').then((body) => body.accounts)

/** Start a QR login: { id, qr (data URL), state, message, expires_in }. */
export const startLogin = (platform) => linkRequest(`/api/accounts/${platform}/login`, { method: 'POST' })

/** { state: waiting | scanned | done | expired | error, message, user, account? } */
export const pollLogin = (id) => linkRequest(`/api/accounts/login/${id}`)

export const cancelLogin = (id) => linkRequest(`/api/accounts/login/${id}`, { method: 'DELETE' }).catch(() => null)

export const pasteCookie = (platform, cookie) => linkRequest(`/api/accounts/${platform}`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ cookie }),
})

export const logoutAccount = (platform) => linkRequest(`/api/accounts/${platform}`, { method: 'DELETE' })

// ---- Settings (model/API/runtime; written to gitignored backend/.env.local) -------------

/** { groups, values, public, readonly }: values are desensitised (secrets report `configured` only). */
export const getSettings = (signal) => linkRequest('/api/settings', { signal })

/** Save settings: `values` to set, `clear` to remove. Secrets keep their old value when sent empty. */
export const saveSettings = (values, clear = []) => linkRequest('/api/settings', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ values, clear }),
})

export const probeModel = (action, role, body, signal) => linkRequest(
  `/api/settings/llm/${action}?role=${role}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  },
)

// ---- Anti-fraud analysis ----------------------------------------------------------------

/**
 * Anti-fraud report for a link job: rule matching, drainage extraction, QR decoding.
 * Returns a report aligned with the #2 fact-check schema (version=1, module=antifraud,
 * claims[].verdict in {safe|suspicious|fraud}, claims[].risk in {high|medium|low}).
 */
export const fetchAntifraudReport = (jobId, { signal } = {}) =>
  linkRequest(`/api/link-jobs/${jobId}/antifraud`, { signal })

// ---- notes and reviewable revisions (backend modules/notes) --------------------------------------
/** Current note/board, generation status, a pending draft, and recoverable revision metadata. */
export const getNotes = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/notes`, { signal })
export const generateNotes = (jobId, options = {}) => linkRequest(`/api/link-jobs/${jobId}/notes`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options),
})
export const applyNoteRevision = (jobId, revisionId, baseRevision) => linkRequest(`/api/link-jobs/${jobId}/notes/revisions/${encodeURIComponent(revisionId)}/apply`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base_revision: baseRevision }),
})
export const discardNoteDraft = (jobId) => linkRequest(`/api/link-jobs/${jobId}/notes/draft`, { method: 'DELETE' })
export const restoreNoteRevision = (jobId, revisionId, baseRevision) => linkRequest(`/api/link-jobs/${jobId}/notes/revisions/${encodeURIComponent(revisionId)}/restore`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base_revision: baseRevision }),
})
/** Save the editor's board (blocks and their places); returns { saved: seconds }. */
export const saveNoteBoard = (jobId, board, baseRevision) => linkRequest(`/api/link-jobs/${jobId}/notes/board`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...board, ...(baseRevision ? { base_revision: baseRevision } : {}) }),
})
export const notesExportUrl = (jobId) => `${LINK_BASE}/api/link-jobs/${jobId}/notes/export`
/** The note as one long PNG (a phone keeps it in its photos). */
export const notesImageUrl = (jobId) => `${notesExportUrl(jobId)}?image=1&t=${Date.now()}`

/** A picture set's text, picture by picture: { status, items: [{ index, lines }] }. */
export const fetchPictureTexts = (jobId, { signal } = {}) => linkRequest(`/api/link-jobs/${jobId}/texts`, { signal })

// ---- Study authoritative question sources & Anki deck import -----------------------------

export const listStudySources = ({ signal } = {}) => linkRequest('/api/study/sources', { signal })

export const saveStudySourcePack = (pack) => linkRequest('/api/study/sources/packs', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(pack),
})

export const importStudyAnki = (file, { name = '', license = 'User Imported Anki Deck' } = {}) => {
  const form = new FormData()
  form.append('file', file)
  if (name) form.append('name', name)
  if (license) form.append('license', license)
  return linkRequest('/api/study/sources/import-anki', { method: 'POST', body: form })
}

export const deleteStudySourcePack = (packId) => linkRequest(`/api/study/sources/packs/${encodeURIComponent(packId)}`, {
  method: 'DELETE',
})

export const searchStudySources = (payload, { signal } = {}) => linkRequest('/api/study/sources/search', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
  signal,
})
