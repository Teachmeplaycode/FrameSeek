import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { archivedCommand, EXPRESSION_COMMAND, QUIZ_COMMAND, quizQuestionCount } from '../lib/commands'
import { requestScope } from '../lib/requestScope'
import { applyEvent, emptyAnswer, nextMessageId as nextId, restoreMessagesWithUrl, replaceOverview } from '../lib/agentEvents'
import { apiUrl, manualReplay, replayAgentRun, saveStudio, stopAgentRun, streamAgentRun } from './client'

export { applyEvent }

const requestId = () => globalThis.crypto.randomUUID?.()
  ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Saved messages from the backend → UI messages; answers replay their stored events in order.
 * `savedId` keeps the backend row id, so the note export can name the turns to include. */
export function restoreMessages(saved, frames, activeVideoId = null, rootId = activeVideoId) {
  return restoreMessagesWithUrl(saved, frames, activeVideoId, apiUrl, rootId)
}

const EMPTY_MESSAGES = []
const EMPTY_SOURCES = []

function createAgentSessions() {
  const sessions = new Map()
  const subscriptions = new Map()
  const notify = (key) => subscriptions.get(key)?.forEach((listener) => listener())

  const open = (key, initialMessages) => {
    if (!sessions.has(key)) sessions.set(key, { messages: initialMessages, answer: null, replay: null })
    return sessions.get(key)
  }
  const subscribe = (key, listener) => {
    const listeners = subscriptions.get(key) || new Set()
    subscriptions.set(key, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) subscriptions.delete(key)
    }
  }
  const update = (key, session, fn) => {
    if (sessions.get(key) !== session) return
    session.messages = fn(session.messages)
    notify(key)
  }
  // A link may finish resolving while the same chat is answering an earlier question.
  // Keep its original session identity, so removing the chat also discards queued work.
  const whenIdle = (key, session, send) => {
    if (sessions.get(key) !== session) return
    if (!session.answer) return send()
    const unsubscribe = subscribe(key, () => {
      if (sessions.get(key) === session && session.answer) return
      unsubscribe()
      if (sessions.get(key) === session) send()
    })
  }
  const stop = async (key) => {
    const session = sessions.get(key)
    session?.replay?.abort()
    const active = session?.answer
    if (!active || active.stopping) return
    const requests = [...active.requests]
    if (!requests.length) {
      active.controller.abort()
      return
    }
    const markStop = (stopPending, stopError) => update(key, session, (list) => list.map((message) => (
      message.role === 'assistant' && !message.manual && message.status === 'running'
        ? { ...message, stopPending, stopError } : message
    )))
    active.stopping = true
    markStop(true, null)
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    const results = await Promise.allSettled(requests.map((id) => stopAgentRun(id, { signal: controller.signal })))
    clearTimeout(timeout)
    if (session.answer !== active) return
    let failed = false
    results.forEach((result, index) => {
      if (result.status === 'fulfilled' && result.value?.ok === true) {
        const id = requests[index]
        active.stopAcknowledged.set(id, result.value.status)
        if (['pending', 'stopped'].includes(result.value.status)) active.streams.get(id)?.stop()
      } else failed = true
    })
    // An acknowledged stop can race a natural completion. Let the stream's terminal
    // event settle the answer so we keep the actual result and final text.
    if (failed) {
      active.stopping = false
      markStop(false, '未确认停止，请重试。')
    }
  }
  const remove = (key) => {
    void stop(key)
    if (sessions.delete(key)) notify(key)
  }
  const dispose = () => {
    for (const [key, session] of sessions) {
      session.answer?.controller.abort()
      session.replay?.abort()
      sessions.delete(key)
      notify(key)
    }
  }
  return { open, subscribe, update, whenIdle, stop, remove, dispose,
    snapshot: (key, fallback) => sessions.get(key)?.messages ?? fallback,
    cancelReplay: (key) => sessions.get(key)?.replay?.abort() }
}

// The app owns each conversation's requests. Mounting a different chat only changes the subscriber.
export function useAgentChatSessions() {
  const [sessions] = useState(createAgentSessions)
  useEffect(() => sessions.dispose, [sessions])
  return sessions
}

function beginAnswer(session) {
  const active = { controller: new AbortController(), requests: new Set(), stopAcknowledged: new Map(), streams: new Map() }
  session.answer = active
  return active
}

// Reattach to the existing assistant message instead of creating another turn.
async function receiveAnswer(active, request, update, { since = 0, resume = false, replay = false } = {}) {
  const { requests } = active
  const controller = new AbortController()
  const abort = () => controller.abort()
  const parent = active.controller.signal
  if (parent.aborted) abort()
  else parent.addEventListener('abort', abort, { once: true })
  let grace, backingOff = false
  active.streams.set(request.request_id, { stop() {
    // Preserve the final in-flight SSE packet. A waiting retry has nothing to drain.
    if (backingOff) abort()
    else grace = setTimeout(abort, 650)
  } })
  if (request.request_id) requests.add(request.request_id)
  let terminal = null
  let cursor = since
  try {
    const receive = (event) => {
      // A late chunk in the same SSE batch must not replace a stop or change the answer.
      if (terminal) return
      backingOff = event.reconnect === true
      if (backingOff && ['pending', 'stopped'].includes(active.stopAcknowledged.get(request.request_id))) {
        abort()
        return
      }
      if (event.type === 'run.completed' || event.type === 'run.error') terminal = event
      else update((message) => applyEvent(message, event))
      if (Number.isInteger(event.seq)) cursor = event.seq + 1
    }
    if (replay) await replayAgentRun(request.request_id, receive, controller.signal, { since })
    else await streamAgentRun(request, receive, controller.signal, { since, resume })
    if (!terminal) {
      controller.signal.throwIfAborted()
      throw new Error('与分析服务的连接中断')
    }
  } catch (err) {
    const acknowledged = active.stopAcknowledged.get(request.request_id)
    const stopped = controller.signal.aborted || err.name === 'AbortError' || acknowledged === 'stopped' || acknowledged === 'pending'
    if (!terminal && !stopped && request.request_id && err.code === 'stream_disconnected') {
      return (message) => ({
        ...message, status: 'error', progress: null, error: '连接中断，已保留当前进度',
        resume: { request, since: cursor, replay }, stopPending: false, stopError: null,
      })
    }
    terminal ??= { type: 'run.error', code: stopped ? 'stopped' : 'client', message: stopped ? '已停止' : err.message }
  } finally {
    clearTimeout(grace)
    parent.removeEventListener('abort', abort)
    active.streams.delete(request.request_id)
    requests.delete(request.request_id)
  }
  return (message) => applyEvent(message, terminal)
}

// Match the active answer to the saved question. A grouped turn may already have
// answers from other sources, so keep the same order as the persisted conversation.
export function restoreActiveAnswers(agentSessions, conversationKey, initialMessages, runs = []) {
  if (!runs.length) return
  const session = agentSessions.open(conversationKey, initialMessages)
  if (session.answer) return
  const pending = []
  const containsQuestion = (messages, run) => messages.some((message) => message.role === 'user' && message.savedId === run.user_message_id)
  const messages = (runs.every((run) => containsQuestion(session.messages, run)) ? session.messages : initialMessages).slice()
  for (const run of runs) {
    const user = messages.findIndex((message) => message.role === 'user' && message.savedId === run.user_message_id)
    if (user < 0 || messages[user].archivedTask || archivedCommand(messages[user].text, messages[user].command)) continue
    const placeholder = (run.events || []).reduce(applyEvent, {
      ...emptyAnswer(), turnId: run.turn_id || null, sourceOrder: run.source_order,
      source: run.turn_id ? run.source : null,
      lookup: messages[user].options?.review ? { image: messages[user].images[0], review: messages[user].options.review } : null,
    })
    const first = user + 1
    let index = first
    if (run.turn_id) {
      while (index < messages.length && messages[index].role === 'assistant' && messages[index].turnId === run.turn_id
        && (messages[index].sourceOrder ?? 0) <= run.source_order) index += 1
    }
    const interrupted = messages.findIndex((message) => message.resume?.request.request_id === run.request_id)
    if (interrupted >= 0) messages[interrupted] = placeholder
    else messages.splice(index, 0, placeholder)
    if (placeholder.status === 'running') pending.push({ run, id: placeholder.id })
  }
  const active = pending.length ? beginAnswer(session) : null
  for (const { run } of pending) active.requests.add(run.request_id)
  agentSessions.update(conversationKey, session, () => messages)
  let remaining = pending.length
  for (const { run, id } of pending) {
    const apply = (fn) => agentSessions.update(conversationKey, session, (list) => list.map((message) => message.id === id ? fn(message) : message))
    receiveAnswer(active, { request_id: run.request_id }, apply, { since: run.since, replay: true }).then((finish) => {
      remaining -= 1
      if (!remaining) session.answer = null
      apply(finish)
    })
  }
}

// Imports can start an answer even while their conversation is out of view.
export function submitAgentQuestion({
  agentSessions, conversationKey, videoId, frames = EMPTY_MESSAGES, coverage = null, video = null,
  initialMessages = EMPTY_MESSAGES, sources = EMPTY_SOURCES, question, selected = EMPTY_MESSAGES,
  options = {}, onlySource = null,
}) {
  if (!videoId || archivedCommand(question, options.command) || options.command === EXPRESSION_COMMAND || options.command === 'GIF') return null
  const { web, papers, deviceOnly } = requestScope(question, options)
  if (deviceOnly) return null
  const frameIndices = selected.length ? selected.map((f) => f.index) : options.frameIndices || []
  const attachmentSourceId = options.attachmentSourceId || videoId
  const hasFrameAttachments = frameIndices.length > 0 || Boolean(options.review)
  const scope = frameIndices.length ? { type: 'frames', frames: frameIndices } : { type: 'all' }
  const candidates = new Map(sources.filter((source) => source.id).map(({ id, title, duration, kind }) => [id, { id, title, duration, kind }]))
  const activeSource = candidates.get(videoId)
  candidates.set(videoId, { ...activeSource, id: videoId, title: video?.title || activeSource?.title, description: video?.description })
  const requestedIds = options.sourceIds?.length ? options.sourceIds : [videoId]
  const ids = onlySource ? [onlySource] : hasFrameAttachments ? [attachmentSourceId] : requestedIds
  const targets = [...new Set(ids)].map((id) => candidates.get(id)).filter(Boolean)
  if (!targets.length) return null
  const session = agentSessions.open(conversationKey, initialMessages)
  if (session.answer) return null
  const update = (fn) => agentSessions.update(conversationKey, session, fn)
  const grouped = video?.jobId && (candidates.size > 1 || conversationKey !== video.jobId)
  const turnId = grouped ? requestId() : null
  const userMsg = { id: nextId(), role: 'user', text: question, command: options.command || null, turnId,
    attachments: selected, images: options.images || [], options: { ...options, web, papers, frameIndices, attachmentSourceId } }
  const answers = targets.map((source) => ({ ...emptyAnswer(), source: grouped ? source : null, turnId, submittedAt: performance.now(),
    task: options.command || (options.investigation ? '自主规划' : options.review ? '截图定位' : '视频问答'),
    lookup: options.review && source.id === attachmentSourceId ? { image: options.images[0], review: options.review } : null }))
  const active = beginAnswer(session)
  update((list) => [...list, userMsg, ...answers])
  let remaining = targets.length
  return Promise.all(targets.map(async (target, i) => {
    const apply = (fn) => update((list) => list.map((message) => message.id === answers[i].id ? fn(message) : message))
    const isPrimary = target.id === videoId
    const link = !isPrimary || Boolean(video?.jobId)
    const getsFrameAttachments = target.id === attachmentSourceId
    const available = getsFrameAttachments && frameIndices.length ? selected
      : isPrimary ? frames.filter((f) => f.src && (!f.status || f.status === 'ok')) : []
    const request = {
      video_id: target.id,
      ...(options.autoOverview ? { auto_overview: true } : {}),
      ...(link ? { request_id: requestId() } : {}),
      ...(turnId ? { session_id: conversationKey, turn_id: turnId, source_order: i } : {}),
      link,
      question,
      ...(options.command ? { command: options.command } : {}),
      ...(options.command && options.inferred ? { inferred: true } : {}),
      ...(options.command === QUIZ_COMMAND ? { question_count: options.questionCount ?? quizQuestionCount(question) } : {}),
      scope: getsFrameAttachments ? scope : { type: 'all' },
      web, papers,
      ...(options.skipMatch ? { skip_match: true } : {}),
      ...(typeof options.swarm === 'boolean' ? { swarm: options.swarm } : {}),
      images: (options.images || []).map((image) => image.id),
      ...(getsFrameAttachments && options.review ? { review: options.review } : {}),
      ...(options.investigation ? { investigation: options.investigation } : {}),
      frames: available.map(({ index, time }) => ({ index, time })),
      coverage: isPrimary && coverage ? { ok: coverage.ok, total: coverage.total, missing_ranges: coverage.missing_ranges } : undefined,
      video: target.title ? { title: target.title, description: target.description || '' } : undefined,
    }
    const finish = await receiveAnswer(active, request, apply)
    remaining -= 1
    if (!remaining) session.answer = null
    apply(finish)
  }))
}

export function useAgentChat({ agentSessions, conversationKey, videoId, frames, coverage = null, video = null, initialMessages = EMPTY_MESSAGES, sources = EMPTY_SOURCES }) {
  const subscribe = useCallback((listener) => agentSessions.subscribe(conversationKey, listener), [agentSessions, conversationKey])
  const snapshot = useCallback(() => agentSessions.snapshot(conversationKey, initialMessages), [agentSessions, conversationKey, initialMessages])
  const messages = useSyncExternalStore(subscribe, snapshot)
  const open = useCallback(() => agentSessions.open(conversationKey, initialMessages), [agentSessions, conversationKey, initialMessages])
  const update = useCallback((session, fn) => agentSessions.update(conversationKey, session, fn), [agentSessions, conversationKey])
  const running = messages.some((m) => m.role === 'assistant' && m.status === 'running')
  const stopping = messages.some((m) => m.role === 'assistant' && m.status === 'running' && m.stopPending)
  useLayoutEffect(() => {
    const pending = messages.filter(m => m.submittedAt != null && m.metrics?.feedbackMs == null)
    if (!pending.length) return
    const now = performance.now()
    update(open(), list => list.map(m => pending.includes(m)
      ? { ...m, metrics: { ...m.metrics, feedbackMs: Math.round(now - m.submittedAt) } } : m))
  }, [messages, open, update])

  // The selected task stays separate from the question typed by the user.
  const send = useCallback((question, selected, options = {}, onlySource = null) => submitAgentQuestion({
    agentSessions, conversationKey, videoId, frames, coverage, video, initialMessages, sources, question, selected, options, onlySource,
  }), [agentSessions, conversationKey, videoId, frames, coverage, video, initialMessages, sources])

  const resumeAnswer = useCallback((answerId) => {
    const i = messages.findIndex((m) => m.id === answerId)
    if (i < 0) return
    const answer = messages[i]
    if (answer.archivedTask || archivedCommand(answer.resume?.request?.question, answer.resume?.request?.command)) return
    if (answer.resume) {
      const session = open()
      if (session.answer) return
      const active = beginAnswer(session)
      const apply = (fn) => update(session, (list) => list.map((m) => m.id === answerId ? fn(m) : m))
      apply((message) => ({ ...message, status: 'running', error: null, resume: null }))
      return receiveAnswer(active, answer.resume.request, apply, { since: answer.resume.since, resume: true, replay: answer.resume.replay }).then((finish) => {
        session.answer = null
        apply(finish)
      })
    }
  }, [messages, open, update])

  const stop = useCallback(() => agentSessions.stop(conversationKey), [agentSessions, conversationKey])
  const cancelReplay = useCallback(() => agentSessions.cancelReplay(conversationKey), [agentSessions, conversationKey])

  // A stretch framed on the timeline, replayed without the model; the card shows while it loads.
  const replay = useCallback(async (start, end, text = '') => {
    if (!video?.jobId) return
    const id = nextId()
    const source = video.jobId !== conversationKey ? sources.find((item) => item.id === video.jobId) : null
    const base = { ...emptyAnswer(), id, source, manual: 'replay', range: [start, end] }
    const session = open()
    const user = text ? [{ id: nextId(), role: 'user', text, command: '慢放', inferred: true }] : []
    update(session, (list) => [...list, ...user, base])
    session.replay?.abort()
    const ctl = new AbortController()
    session.replay = ctl
    try {
      const body = await manualReplay(video.jobId, start, end, { signal: ctl.signal })
      const msg = body.events.reduce(applyEvent, base)
      update(session, (list) => list.map((m) => (m.id === id ? { ...msg, status: 'done' } : m)))
    } catch (err) {
      const stopped = err.name === 'AbortError' || ctl.signal.aborted
      update(session, (list) => list.map((m) => (m.id === id
        ? { ...m, status: stopped ? 'stopped' : 'error', error: stopped ? '已取消慢放' : err.message } : m)))
    } finally {
      if (session.replay === ctl) session.replay = null
    }
  }, [video, conversationKey, sources, open, update])

  // In-memory actions belong to the original conversation. They never serialize
  // face observations, screenshots or local execution details to the server.
  const updateLocal = useCallback((id, fields) => {
    const session = open()
    if (!session.messages.some(m => m.id === id && (m.manual || m.investigation) && !m.cancelled)) return
    update(session, list => list.map(m => {
      if (m.id !== id) return m
      if (m.submittedAt != null && m.metrics?.evidenceMs == null && (fields.preview || fields.cues?.length)) {
        return { ...m, ...fields, metrics: { ...m.metrics, evidenceMs: Math.round(performance.now() - m.submittedAt) } }
      }
      return { ...m, ...fields }
    }))
  }, [open, update])

  const localReply = useCallback((text, fields) => {
    const source = { id: video.jobId, title: video.title, kind: 'video' }
    const user = { id: nextId(), role: 'user', text }
    const card = { ...emptyAnswer(), source, status: 'done', manual: 'reference', ...fields }
    update(open(), list => [...list, user, card])
    return card.id
  }, [open, update, video])

  // "我要这段的 GIF": the clip studio card, no model; the person's words stay above it.
  const studio = useCallback((text, plan, format, options = {}) => {
    const user = { id: nextId(), role: 'user', text, command: options.command || null, inferred: options.inferred, attachments: [], images: [] }
    const source = video?.jobId !== conversationKey ? sources.find((item) => item.id === video?.jobId) : null
    const { range } = plan
    const command = options.inferred ? null : options.command
    const card = { ...emptyAnswer(), source, status: 'done', manual: 'clip', submittedAt: performance.now(), range, format,
      references: options.references, bounds: options.bounds,
      prompt: range ? null : plan, blank: plan.blank, confirmed: Boolean(range && !plan.blank), request: text, command, jobId: video.jobId }
    update(open(), (list) => [...list, user, card])
    // Only an explicit /GIF was selected by the user. Preserve the existing natural clip history format.
    if (video?.jobId && range) saveStudio(video.jobId, text, range, format, command).catch(() => {})
    return card.id
  }, [video, conversationKey, sources, open, update])

  const chooseClip = useCallback((card, range) => {
    if (!video?.jobId || (card.jobId && video.jobId !== card.jobId)) return
    const session = open()
    const current = session.messages.find(m => m.id === card.id)
    if (!current || current.cancelled || (range && !current.prompt)) return
    update(session, list => list.map(m => m.id === card.id
      ? { ...m, prompt: null, range, cancelled: !range, confirmed: Boolean(range) } : m))
    if (range) saveStudio(video.jobId, card.request, range, card.format, card.command).catch(() => {})
  }, [video, open, update])

  // This command owns a local player, never a server-side answer or persisted face data.
  const expressions = useCallback((text, { time = 0, inferred, goal = 'watch', forClip, scanRange, eventLabel }) => {
    const user = { id: nextId(), role: 'user', text, command: EXPRESSION_COMMAND, inferred }
    // Share a stable source object only inside this in-memory conversation.
    // The scanner uses it as a weak key, keeping checkpoints out of messages.
    const session = open()
    session.expressionSources ??= new Map()
    if (!session.expressionSources.has(video.jobId)) {
      session.expressionSources.set(video.jobId, { id: video.jobId, title: video.title, kind: 'video' })
    }
    const source = session.expressionSources.get(video.jobId)
    const card = { ...emptyAnswer(), source, status: 'done', manual: 'expression', submittedAt: performance.now(), time, goal, forClip,
      request: text, inferred, scanRange, eventLabel }
    update(session, list => forClip ? [...list, card] : [...list, user, card])
    return card.id
  }, [video, open, update])

  const updateOverview = useCallback((id, incoming) => {
    update(open(), list => list.map(m => m.id === id ? replaceOverview(m, incoming) : m))
  }, [open, update])

  return { messages, send, resumeAnswer, stop, running, stopping, replay, cancelReplay, studio, chooseClip, expressions, localReply, updateLocal, updateOverview }
}
