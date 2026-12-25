import { archivedCommand } from './commands.js'
import { finalizeSwarmBoard } from './swarmCoverage.js'

let seq = 0
export const nextMessageId = () => `m${(seq += 1)}`

// An answer is a sequence of parts in the order they happened, like Claude or Codex:
//   { kind: 'steps', id, calls: [...], from, to }   consecutive tool calls (`from`/`to`: seconds into the run)
//   { kind: 'text', text }                           answer text
// Text arriving after tool calls opens a new text part; a tool call after text opens a new steps part.
const lastPart = (parts) => parts[parts.length - 1]
const findCall = (parts, id, fn) => parts.map((p) => (p.kind === 'steps' && p.calls.some((c) => c.id === id)
  ? { ...p, calls: p.calls.map((c) => (c.id === id ? fn(c) : c)) }
  : p))
const closeSteps = (parts, t) => parts.map((p) => (p.kind === 'steps' && p.to == null ? { ...p, to: t } : p))

const OBSERVATION_FRAME = /^\/api\/link-jobs\/[A-Za-z0-9_-]+\/(?:frames|extra|crops|replay)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.jpg$/

function observationFrames(frames) {
  if (!Array.isArray(frames)) return undefined
  const selected = []
  for (const entry of frames) {
    const { src, time } = entry || {}
    if (typeof src !== 'string' || !OBSERVATION_FRAME.test(src) || !Number.isFinite(time) || time < 0) continue
    if (selected.some((frame) => frame.src === src)) continue
    selected.push({ src, time })
    if (selected.length === 2) break
  }
  return selected.length ? selected : undefined
}

// Fold a §9.2 event into the assistant message it belongs to. `ev.t` is seconds since the question.
export function applyEvent(msg, ev) {
  if (msg.hasRun) return msg
  if (Number.isInteger(ev.seq)) {
    if (ev.seq <= (msg.lastSequence ?? -1)) return msg
    msg = { ...msg, lastSequence: ev.seq }
  }
  const parts = msg.parts
  if (msg.progress?.reconnect && !ev.reconnect) msg = { ...msg, progress: null }
  const t = ev.t ?? null
  const elapsed = msg.submittedAt != null ? Math.round(performance.now() - msg.submittedAt)
    : Number.isFinite(t) ? Math.round(t * 1000) : null
  const evidence = ev.type === 'study.quiz' || ev.type === 'investigation.result' && ev.timeline?.length
    || ev.type === 'assistant.observation.completed' && ev.frames?.length
    || ev.type === 'tool_call.output' && (ev.data?.matches?.length || ev.data?.frames?.length || ev.data?.papers?.length || ev.data?.results?.length)
    || ev.type === 'evidence.checked' && ev.items?.some(item => item.ok)
  if (elapsed != null && (ev.type === 'tool_call.started' || ev.type === 'progress.update' || evidence)) {
    const metrics = { ...msg.metrics }
    metrics.feedbackMs ??= elapsed
    if (evidence) metrics.evidenceMs ??= elapsed
    msg = { ...msg, metrics }
  }
  switch (ev.type) {
    case 'investigation.plan': {
      const reasons = { ...msg.plan?.reasons }
      if (ev.reason) reasons[ev.current] = ev.reason
      return { ...msg, plan: { ...ev, reasons } }
    }
    case 'investigation.result':
      return { ...msg, investigation: ev }
    case 'progress.update':
      return { ...msg, progress: { step: ev.step, reconnect: ev.reconnect === true } }
    case 'tool_call.started': {
      if (!ev.call_id || parts.some(p => p.calls?.some(c => c.id === ev.call_id))) return msg
      const call = { id: ev.call_id, tool: ev.tool_name, status: 'running', started: t }
      const last = lastPart(parts)
      if (last?.kind === 'steps' && last.to == null) {
        return { ...msg, parts: [...parts.slice(0, -1), { ...last, calls: [...last.calls, call] }] }
      }
      return { ...msg, parts: [...parts, { kind: 'steps', id: ev.call_id, calls: [call], from: t, to: null }] }
    }
    case 'tool_call.input':
      return { ...msg, parts: findCall(parts, ev.call_id, (c) => ({ ...c, input: ev.input })) }
    case 'tool_call.output':
      return {
        ...msg,
        parts: findCall(parts, ev.call_id, (c) => ({ ...c, stdout: ev.stdout, stderr: ev.stderr, exitCode: ev.exit_code, data: ev.data })),
      }
    case 'tool_call.completed':
      return {
        ...msg,
        parts: findCall(parts, ev.call_id, (c) => ({
          ...c, status: c.exitCode && c.exitCode !== 0 ? 'error' : 'done', resultCount: ev.result_count, ended: t,
        })),
        browser: msg.browser && msg.browser.callId === ev.call_id ? { ...msg.browser, status: 'done' } : msg.browser,
      }
    case 'file.edit.diff':
      return { ...msg, parts: findCall(parts, ev.call_id, (c) => ({ ...c, diff: { path: ev.path, diff: ev.diff } })) }
    case 'browser.open':
      return { ...msg, browser: { callId: ev.call_id, url: ev.url, status: 'running', actions: [], frame: null } }
    case 'browser.action':
      if (!msg.browser) return msg
      return { ...msg, browser: { ...msg.browser, url: ev.url || msg.browser.url, actions: [...msg.browser.actions, ev] } }
    case 'browser.frame':
      if (!msg.browser) return msg
      return { ...msg, browser: { ...msg.browser, frame: ev.src } }
    case 'assistant.message.delta': {
      const last = lastPart(parts)
      const next = last?.kind === 'text'
        ? [...parts.slice(0, -1), { ...last, text: last.text + ev.delta }]
        : [...closeSteps(parts, t), { kind: 'text', text: ev.delta }]
      return { ...msg, parts: next, text: msg.text + ev.delta }
    }
    case 'assistant.observation.delta': {
      const last = lastPart(parts)
      const next = last?.kind === 'observation' && last.id === ev.id
        ? [...parts.slice(0, -1), { ...last, text: last.text + ev.delta }]
        : [...closeSteps(parts, t), { kind: 'observation', id: ev.id, title: ev.title, text: ev.delta, status: 'running' }]
      return { ...msg, parts: next }
    }
    case 'assistant.observation.completed': {
      const frames = ev.status === 'done' ? observationFrames(ev.frames) : undefined
      return {
        ...msg, parts: parts.map((part) => part.kind === 'observation' && part.id === ev.id
          ? { ...part, status: ev.status, evidence: ev.evidence, frames } : part),
      }
    }
    case 'study.quiz':
      return { ...msg, quiz: { url: ev.url, persistId: ev.persistId, title: ev.title, count: ev.count, preview: ev.preview || [] } }
    case 'evidence.checked': // backend modules/agent/evidence.py: each citation, checked before the answer is final
      return { ...msg, evidence: { items: ev.items || [], summary: ev.summary || null } }
    case 'run.completed': {
      const finalParts = ev.swarm ? findCall(parts, 'swarm_board', c => finalizeSwarmBoard(c, ev.swarm)) : parts
      const fallback = ev.fallback && typeof ev.fallback === 'object' && ev.fallback.to
        ? { from: String(ev.fallback.from || ''), to: String(ev.fallback.to) }
        : null
      return {
        ...msg, status: 'done', hasRun: true, progress: null, parts: closeSteps(finalParts, t), stopPending: false, stopError: null,
        ...(ev.overview?.id && ev.overview.job_id ? { overview: ev.overview } : {}),
        completed: {
          steps: ev.steps,
          elapsedMs: ev.elapsed_ms,
          summary: ev.summary,
          model: ev.model || null,
          usage: ev.usage,
          modelFree: ev.model_free === true,
          fallback,
        },
      }
    }
    case 'run.error': {
      // A step still running when the run ends was cut off: by the user (stopped) or by the failure.
      const cut = ev.code === 'stopped' ? 'stopped' : 'error'
      const ended = parts.map((p) => {
        if (p.kind === 'steps') return { ...p, to: p.to ?? t, calls: p.calls.map((c) => c.status === 'running' ? { ...c, status: cut } : c) }
        if (p.kind === 'observation' && p.status === 'running') return { ...p, status: 'partial' }
        return p
      })
      return { ...msg, status: 'error', hasRun: true, stopped: cut === 'stopped', progress: null, error: ev.message,
        errorCode: ev.code, parts: ended, stopPending: false, stopError: null }
    }
    default:
      return msg
  }
}

export const emptyAnswer = () => ({ id: nextMessageId(), role: 'assistant', status: 'running', text: '', parts: [], progress: null, browser: null, completed: null })

// A response can race a pause, a newer version, a source switch or a conversation reopen.
export function replaceOverview(message, incoming) {
  const current = message.overview
  const next = incoming?.events?.at(-1)?.overview
  if (!current || !next || message.role !== 'assistant' || incoming.role !== 'assistant'
    || next.id !== current.id || next.job_id !== current.job_id || !(next.revision > current.revision)
    || (message.savedId && message.savedId !== incoming.id)
    || (incoming.source && incoming.source.id !== current.job_id)) return message
  const answer = incoming.events.reduce(applyEvent, emptyAnswer())
  if (answer.status !== 'done' || answer.text !== incoming.content) return message
  return { ...message, ...answer, id: message.id, savedId: incoming.id, evidence: answer.evidence,
    metrics: message.metrics || answer.metrics }
}

/** Saved messages from the backend → UI messages; answers replay their stored events in order.
 * `savedId` keeps the backend row id, so the note export can name the turns to include. */
export function restoreMessagesWithUrl(saved, frames, activeVideoId = null, resolveUrl = (url) => url, rootId = activeVideoId) {
  const out = []
  const turns = new Map()
  let latestUser
  for (const m of saved) {
    if (m.role === 'user') {
      const frameIndices = m.frames || []
      const attachmentSourceId = m.video_id || rootId
      const attachments = attachmentSourceId && activeVideoId && attachmentSourceId !== activeVideoId
        ? [] : frameIndices.map((i) => frames.find((f) => f.index === i)).filter(Boolean)
      const images = (m.images || []).map((image) => ({ ...image, url: resolveUrl(image.url) }))
      const command = m.command || null
      const options = { web: m.web ?? true, papers: m.papers ?? true,
        ...(m.investigation ? { investigation: m.investigation } : {}),
        ...(m.skip_match ? { skipMatch: true } : {}),
        ...(m.review && images.length === 1 ? { review: m.review } : {}),
        ...(m.inferred && command ? { inferred: true } : {}),
        ...(typeof m.swarm === 'boolean' ? { swarm: m.swarm } : {}),
        images, frameIndices, attachmentSourceId,
        ...(command ? { command } : {}), ...(m.question_count != null ? { questionCount: m.question_count } : {}) }
      const archivedTask = archivedCommand(m.content, command)
      latestUser = { id: nextMessageId(), role: 'user', text: m.content, command, attachments, images, options,
        ...(archivedTask ? { archivedTask } : {}), turnId: m.turn_id || null, savedId: m.id }
      out.push(latestUser)
      if (m.turn_id) turns.set(m.turn_id, latestUser)
      continue
    }
    if (m.manual === 'clip') { // a clip studio card: the request, then the card
      out.push({ id: nextMessageId(), role: 'user', text: m.request || '', command: m.command || null, attachments: [], images: [] })
      out.push({ ...emptyAnswer(), status: 'done', manual: 'clip', range: m.range, format: m.format, source: m.source || null, savedId: m.id })
      continue
    }
    const events = m.events || []
    let msg = events.reduce(applyEvent, emptyAnswer())
    if (msg.overview && msg.text !== m.content) {
      // A manual edit breaks the link to both the updater and the previous version's evidence.
      msg = { ...emptyAnswer(), parts: [{ kind: 'text', text: m.content }] }
    } else if (m.content && !events.some((e) => e.type === 'assistant.message.delta')) {
      // Saved before answers kept their text in order: the text goes after the steps.
      msg = { ...msg, parts: [...msg.parts, { kind: 'text', text: m.content }] }
    }
    // manual: a replay framed by hand on the timeline (no model, no question): shown as its own card.
    const previous = out.at(-1)
    const options = previous?.role === 'user' && previous.options
    if (options?.review && options.attachmentSourceId === (m.source?.id || rootId)) {
      msg.lookup = { image: options.images[0], review: options.review }
    }
    const user = !m.manual && (m.turn_id ? turns.get(m.turn_id) : latestUser)
    const archivedTask = user?.archivedTask || archivedCommand('', m.command)
      || (events.some(e => e.tool_name === 'skill.antifraud') ? '反诈识别'
        : events.some(e => e.tool_name === 'skill.recipe') ? '抄作业' : null)
    if (user && archivedTask) user.archivedTask = archivedTask
    out.push({ ...msg, ...(archivedTask ? { archivedTask } : {}), text: m.content, progress: null, status: m.status === 'done' ? 'done' : 'error',
      manual: m.manual || null, source: m.source || null, turnId: m.turn_id || null, sourceOrder: m.source_order, savedId: m.id })
  }
  return out
}
