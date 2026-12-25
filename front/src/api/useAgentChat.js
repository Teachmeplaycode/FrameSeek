import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react'
import { archivedCommand, EXPRESSION_COMMAND } from '../lib/commands'
import { applyEvent, emptyAnswer, nextMessageId as nextId, replaceOverview } from '../lib/agentEvents'
import { manualReplay, saveStudio } from './client'
import { beginAnswer, receiveAnswer, submitAgentQuestion, EMPTY_MESSAGES, EMPTY_SOURCES } from './agentSessions'

export { applyEvent }

// The importer can start an answer in the background. Only the chat view needs
// the subscription and its replay, clip and local analysis controls.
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
