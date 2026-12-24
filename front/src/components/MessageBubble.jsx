import React, { useRef, useState } from 'react'
import BrowserViewport from './BrowserViewport'
import StreamingText from './StreamingText'
import StepGroup, { SkillBlock } from './StepGroup'
import { Replay, ViewFrames } from './StepDetail'
import MathText from './MathText'
import SnakeMark from './SnakeMark'
import { CommandIcon, IconArrowRight, IconBook, IconCheck, IconCopy, IconRefresh } from './Icons'
import { fmtElapsed, fmtTime, frameNo } from '../lib/format'
import { host, isVisibleStep, stepKind } from '../lib/steps'
import EvidenceSummary, { useCiteChips } from './EvidenceSummary'
import SkillReports, { skillReports } from './SkillReports'
import { commandFor } from '../lib/commands'
import '../styles/timeline-dock.css'

const MAX_THUMBS = 5
const URL_RE = /https?:\/\/[^\s<>()（）[\]，。；、"'“”]+/g

function Attachments({ frames }) {
  if (!frames?.length) return null
  if (frames.length > MAX_THUMBS) {
    return <div className="attach-summary">已选 {frames.length} 帧 · {fmtTime(frames[0].time)} – {fmtTime(frames[frames.length - 1].time)}</div>
  }
  return (
    <div className="attach-row">
      {frames.map((f) => (
        <figure key={f.index} className="attach-thumb">
          <img src={f.src} alt={frameNo(f.index)} />
          <figcaption>{fmtTime(f.time)}</figcaption>
        </figure>
      ))}
    </div>
  )
}

// Sources the answer cites: links in its text, titled from what the steps searched, read or found.
function collectSources(message) {
  const known = new Map()
  for (const part of message.parts) {
    if (part.kind !== 'steps') continue
    for (const c of part.calls) {
      const d = c.data || {}
      for (const r of d.results || []) if (r.verdict !== 'irrelevant') known.set(r.url, { title: r.title, url: r.url, kind: '网页' })
      if (c.tool === 'web.fetch' && d.url && !d.blocked) known.set(d.url, { title: d.title, url: d.url, kind: '网页' })
      for (const p of d.papers || []) known.set(p.url, { title: p.title, url: p.url, kind: '论文', meta: [p.year, p.venue].filter(Boolean).join(' · ') })
    }
  }
  // A link the citation check found the run never opened (backend modules/agent/evidence.py) is not a source.
  const refused = new Set((message.evidence?.items || []).filter((i) => i.kind === 'source' && !i.ok && i.url).map((i) => i.url))
  const cited = []
  const seen = new Set()
  for (const raw of message.text.match(URL_RE) || []) {
    const url = raw.replace(/[.,;:）)\]]+$/, '')
    if (seen.has(url) || refused.has(url)) continue
    seen.add(url)
    const match = known.get(url) || [...known.values()].find((k) => url.startsWith(k.url) || k.url.startsWith(url))
    cited.push(match ? { ...match, url } : { title: host(url), url, kind: '链接' })
  }
  return cited
}

function Sources({ sources, compact }) {
  if (!sources.length) return null
  const list = (
    <div className="sources__list">
      {sources.map((s, i) => (
        <a key={s.url} className="source-card" href={s.url} target="_blank" rel="noreferrer" title={s.url} style={{ '--i': i }}>
          <span className="source-card__index mono-sm">{i + 1}</span>
          <span className="source-card__body">
            <span className="source-card__title">{s.title || host(s.url)}</span>
            <span className="source-card__host mono-sm">{s.kind} · {host(s.url)}{s.meta ? ` · ${s.meta}` : ''}</span>
          </span>
        </a>
      ))}
    </div>
  )
  const label = `来源 · ${sources.length}`
  return compact ? (
    <details className="sources sources--compact">
      <summary className="sources__label mono-sm">{label}</summary>
      {list}
    </details>
  ) : (
    <div className="sources">
      <span className="sources__label mono-sm">{label}</span>
      {list}
    </div>
  )
}

function VideoQuiz({ quiz, onOpen }) {
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const open = async () => {
    if (opening) return
    setOpening(true)
    setError('')
    try {
      await onOpen(quiz)
    } catch (cause) {
      setError(cause.message || '打开题库失败，请再试一次。')
    } finally {
      setOpening(false)
    }
  }
  return (
    <section className="video-quiz" aria-label="视频练习题">
      <header className="video-quiz__head"><IconBook size={18} /><strong><MathText text={quiz.title} /></strong><span>{quiz.count} 道题</span></header>
      {quiz.preview.length ? (
        <ol className="video-quiz__preview" aria-label="题目预览">
          {quiz.preview.map((stem, i) => <li key={i}><MathText text={stem} /></li>)}
        </ol>
      ) : null}
      {onOpen ? <button className="btn btn--dark" type="button" disabled={opening} onClick={open}>
        {opening ? '正在打开…' : '打开题库'}<IconArrowRight size={15} />
      </button> : null}
      {error ? <p className="bubble__error" role="alert">{error}</p> : null}
    </section>
  )
}

function Footer({ message, onRegenerate }) {
  const [copied, setCopied] = useState(false)
  const done = message.completed
  const retryLabel = message.resume ? '续接回答' : '重新回答'
  // The same count the step groups show (model rounds aren't listed as steps).
  const steps = message.parts.reduce((n, p) => n + (p.kind === 'steps' ? p.calls.filter(isVisibleStep).length : 0), 0)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  const fallback = done?.fallback?.to ? done.fallback : null
  const summaryTail = done?.summary ? done.summary.split(' · ').slice(-2).join(' · ') : ''
  const isTokenSummary = /token|输入|输出/i.test(summaryTail)
  return (
    <div className="msg-footer">
      {done ? (
        <span className="msg-footer__meta mono-sm">
          {steps ? `${steps} 步 · ` : ''}{fmtElapsed(done.elapsedMs)}
          {summaryTail ? <span className={isTokenSummary ? 'msg-footer__tokens' : undefined}>{` · ${summaryTail}`}</span> : null}
        </span>
      ) : null}
      {fallback ? (
        <span
          className="msg-footer__fallback mono-sm"
          role="status"
          title={fallback.from
            ? `本地模型 ${fallback.from} 不可用，已自动回退至云端 ${fallback.to}`
            : `本地模型不可用，已自动回退至云端 ${fallback.to}`}
        >
          本地不可用 · 已回退云端 {fallback.to}
        </span>
      ) : null}
      <span className="msg-footer__actions">
        {message.text ? (
          <button type="button" className="icon-btn" onClick={copy} title="复制回答" aria-label="复制回答">
            {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
          </button>
        ) : null}
        {onRegenerate ? (
          <button type="button" className={message.resume ? 'link-btn' : 'icon-btn'}
            onClick={onRegenerate} title={retryLabel} aria-label={retryLabel}>
            <IconRefresh size={14} />{message.resume ? retryLabel : null}
          </button>
        ) : null}
      </span>
    </div>
  )
}

const fine = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`

// A replay framed by hand on the timeline: the player straight away, no model and no steps list.
// It plays by itself only when it was just asked for (seen while still running), not when an old
// session is opened again with its replays in the chat.
function ManualReplay({ message, onTime, onStop }) {
  const fresh = useRef(message.status === 'running').current
  const call = message.parts.find((p) => p.kind === 'steps')?.calls[0]
  const d = call?.data || {}
  const [start, end] = message.range || [d.start, d.end]
  return (
    <div className="msg msg--assistant msg--manual">
      <div className="bubble bubble--assistant manual-replay">
        <div className="manual-replay__head">
          <span className="manual-replay__tag">手动慢放</span>
          {start != null ? <span className="mono-sm">{fine(start)} – {fine(end)}</span> : null}
          {d.frames ? <span className="mono-sm muted">{d.frames.length} 帧 · 每秒 {d.fps} 帧 · 未经模型</span> : null}
        </div>
        {message.status === 'running' ? (
          <div className="manual-replay__wait mono-sm muted">
            正在读取这一段…
            {onStop ? <button type="button" className="link-btn manual-replay__cancel" onClick={onStop}>取消</button> : null}
          </div>
        ) : null}
        {message.error ? <div className="bubble__error">{message.error}</div> : null}
        {d.frames ? <Replay d={d} onSeek={onTime} autoPlay={fresh} /> : null}
      </div>
    </div>
  )
}

// onTime(seconds): a time in the answer was clicked; duration bounds which times count.
// onRegenerate: reconnect an interrupted answer or ask again.
// A question is set as a heading; one longer than this reads better as text.
const LONG_QUESTION = 80

export default function MessageBubble({ message, onStop, onTime = null, duration = null, onRegenerate = null, onOpenStudyQuiz = null, pictures = false, renderStudio = null, compactSources = false }) {
  if (message.role === 'user') {
    const command = commandFor(message.command || message.options?.command)
    return (
      <div className="msg msg--user">
        <div className="bubble bubble--user">
          {command ? <div className="message-command" data-command={command.key}>
            <CommandIcon name={command.icon} size={14} />
            <span>{command.kind === 'skill' ? '技能' : '任务'}</span><strong>/{command.key}</strong>
          </div> : null}
          <Attachments frames={message.attachments} />
          {message.images?.length ? (
            <div className="attach-row">
              {message.images.map((image, i) => (
                <figure key={image.id} className="attach-thumb attach-thumb--mine">
                  <img src={image.url} alt={`你的截图 ${i + 1}`} />
                  <figcaption>你的截图</figcaption>
                </figure>
              ))}
            </div>
          ) : null}
          {message.text ? <div className={command ? 'message-command__input' : undefined}>
            {command ? <span className="message-command__input-label">补充问题</span> : null}
            <div className="bubble__text" data-long={message.text.length > LONG_QUESTION || undefined}><MathText text={message.text} /></div>
          </div> : null}
          {message.options && (message.options.web === false || message.options.papers === false) ? (
            <div className="bubble__options mono-sm">
              {[message.options.web === false && '不联网', message.options.papers === false && '不查论文'].filter(Boolean).join(' · ')}
            </div>
          ) : null}
        </div>
      </div>
    )
  }
  if (message.manual === 'replay') return <ManualReplay message={message} onTime={onTime} onStop={onStop} />
  if (message.manual === 'clip') {
    return (
      <div className="msg msg--assistant msg--studio">
        <div className="bubble bubble--assistant">{renderStudio?.(message)}</div>
      </div>
    )
  }
  const streaming = message.status === 'running'
  const parts = message.parts
  const latest = parts.at(-1)
  const showPending = !latest || (latest.kind === 'observation' && latest.status !== 'running') ||
    (latest.kind === 'steps' && latest.calls.length > 0 && latest.calls.every((call) => !isVisibleStep(call)))
  const callsBefore = (index) => parts.slice(0, index).flatMap((part) => part.calls || [])
  const length = pictures ? null : duration // of the video the steps look at
  const lastText = parts.map((p) => p.kind).lastIndexOf('text')
  const settled = message.status !== 'running'
  const [cites, setCites] = useCiteChips()
  return (
    <div className="msg msg--assistant" data-streaming={streaming || undefined}>
      <div className={`bubble bubble--assistant${cites ? '' : ' bubble--cites-off'}`}>
        {parts.map((part, i) => (part.kind === 'observation' ? (
          <section key={part.id} className="answer-observation" aria-label={part.title}>
            <p className="answer-observation__title">{part.title}{part.status === 'partial' ? ' · 部分发现' : ''}</p>
            <StreamingText text={part.text} streaming={streaming && part.status === 'running'}
              onTime={part.evidence ? onTime : null} duration={duration} pictures={pictures} evidence={part.evidence} />
            {part.frames?.length ? (
              <ViewFrames d={{ frames: part.frames.map(({ src }) => src), secs: part.frames.map(({ time }) => time) }}
                onSeek={onTime} tag="顺序观看" layout="article" />
            ) : null}
          </section>
        ) : part.kind === 'steps' ? (
          <React.Fragment key={part.id}>
            {part.calls.some((c) => isVisibleStep(c) && stepKind(c) !== 'skill') || !part.calls.length ? (
              <StepGroup part={part} working={streaming && i === parts.length - 1} progress={message.progress?.step} onSeek={onTime}
                duration={length} before={callsBefore(i)} />
            ) : null}
            {part.calls.filter((c) => stepKind(c) === 'skill').map((c) => <SkillBlock key={c.id} call={c} progress={message.progress?.step} />)}
          </React.Fragment>
        ) : (
          <StreamingText key={`t${i}`} text={part.text} streaming={streaming && i === lastText && i === parts.length - 1}
            onTime={onTime} duration={duration} pictures={pictures} evidence={message.evidence} />
        )))}
        {streaming && showPending ? (
          <StepGroup part={{ id: 'pending', calls: [], from: null, to: null }} working progress={message.progress?.step}
            duration={length} before={callsBefore(parts.length)} />
        ) : null}
        {message.browser ? <BrowserViewport session={message.browser} onStop={onStop} /> : null}
        {message.stopError ? <div className="bubble__error" role="alert">{message.stopError}</div> : null}
        {message.error ? <div className="bubble__error">{message.error}</div> : null}
        {message.quiz ? <VideoQuiz quiz={message.quiz} onOpen={onOpenStudyQuiz} /> : null}
        {settled ? <SkillReports reports={skillReports(message)} onSeek={onTime} /> : null}
        {settled && message.evidence ? <EvidenceSummary evidence={message.evidence} cites={cites} onCites={setCites} /> : null}
        {settled ? <Sources sources={collectSources(message)} compact={compactSources} /> : null}
        {settled ? <Footer message={message} onRegenerate={onRegenerate} /> : null}
      </div>
    </div>
  )
}
