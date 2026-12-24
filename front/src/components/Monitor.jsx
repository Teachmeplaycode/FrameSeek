import React, { useEffect, useMemo, useRef, useState } from 'react'
import { apiUrl, getLinkTranscript } from '../api/client'
import { fmtClock, fmtTime } from '../lib/format'
import { chapterAt, frameAt, lineAt, watchedFrames } from '../lib/monitor'
import { prefersReducedMotion } from '../lib/motion'
import { captureWindowOrigin } from '../lib/window-motion'
import FrameLightbox from './FrameLightbox'
import { IconFilm, IconPlay, IconPlus } from './Icons'
import { PEEK_EVENT, peekTimeline } from './TimelineTray'
import '../styles/monitor.css'

const FLIP = 180 // ms a frame the agent fetched stays before the next one
const NOTHING = []

// What was said, read once per video while the monitor stands beside it.
function useSegments(jobId, status, hasPartial) {
  const [segments, setSegments] = useState(NOTHING)
  useEffect(() => {
    setSegments(NOTHING)
    if (!jobId || (status !== 'done' && !hasPartial)) return undefined
    const controller = new AbortController()
    getLinkTranscript(jobId, { signal: controller.signal })
      .then((loaded) => { if (!controller.signal.aborted) setSegments(loaded.segments || NOTHING) })
      .catch(() => {}) // the 转写 tab says so; here the line stays away
    return () => controller.abort()
  }, [jobId, status, hasPartial])
  return segments
}

// The frames a running answer fetches, flipped through one by one up to the newest.
function useAgentEye(message) {
  const watched = watchedFrames(message)
  const total = watched.length
  const [at, setAt] = useState(0)
  useEffect(() => { setAt(0) }, [message?.id])
  useEffect(() => {
    if (at >= total - 1) return undefined
    if (prefersReducedMotion()) { setAt(total - 1); return undefined }
    const timer = setTimeout(() => setAt((i) => Math.max(i + 1, total - 12)), FLIP)
    return () => clearTimeout(timer)
  }, [at, total])
  const seen = watched[Math.min(at, total - 1)]
  return seen ? { src: apiUrl(seen[0]), time: seen[1] } : null
}

/**
 * The screen beside a conversation: the film at one moment. It shows the moment of the timeline, or the
 * one pointed at (a time in an answer, the timeline, the picture itself, a chapter), or what the agent is
 * looking at while it answers. Under it the chapters, on paper.
 * onSeek(time) moves the timeline; onPlay(time) opens the moment in the original or in the timeline.
 */
export default function Monitor({ jobId, frames, duration, time, cited = NOTHING, chapters = NOTHING, transcript, message,
  selected, playable = false, embedded = false, onSeek, onPlay, onToggle, onChapterSelect }) {
  const [pointed, setPointed] = useState(null)
  const [scrubbing, setScrubbing] = useState(false) // the pointer is on the picture: its place there is the time
  const [zoom, setZoom] = useState(null)
  const [ratio, setRatio] = useState(16 / 9)
  const listRef = useRef(null)
  const segments = useSegments(jobId, transcript?.status, transcript?.status === 'failed' && transcript.count > 0 && !transcript.diagnostics?.retained)
  const eye = useAgentEye(message)
  useEffect(() => {
    const onPeek = (event) => setPointed(event.detail)
    window.addEventListener(PEEK_EVENT, onPeek)
    return () => window.removeEventListener(PEEK_EVENT, onPeek)
  }, [])

  const shown = useMemo(() => frames.filter((frame) => frame.src), [frames])
  const span = duration || shown.at(-1)?.time || 0
  const moment = Math.min(span, pointed ?? eye?.time ?? time)
  const frame = pointed == null && eye ? eye : frameAt(shown, moment)
  const chapter = chapterAt(chapters, moment)
  const line = lineAt(segments, moment)
  const number = frame ? shown.indexOf(frame) + 1 : 0
  const isCited = cited.some((c) => Math.abs(c.time - moment) < 0.5)
  const attached = selected.some((f) => f.index === frame?.index)
  const state = pointed != null ? '预览' : eye ? 'Agent 正在看' : isCited ? '回答引用' : '当前画面'

  useEffect(() => {
    listRef.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' })
  }, [chapter])
  if (!frame) {
    return embedded ? <p className="bench__note muted">视频画面就绪后会显示当前帧监看器与章节导航。</p> : null
  }

  const scrub = (event) => {
    if (event.pointerType !== 'mouse' || !span) return
    const box = event.currentTarget.getBoundingClientRect()
    setScrubbing(true)
    peekTimeline(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * span)
  }
  const enlarge = (event) => setZoom({ at: Math.max(0, shown.indexOf(frameAt(shown, moment))), entranceOrigin: captureWindowOrigin(event.currentTarget) })

  return (
    <aside className={embedded ? 'monitor monitor--embedded' : 'monitor'} aria-label="监看器">
      <section className="monitor__screen term ink" data-live={eye ? '' : undefined} data-cited={isCited || undefined}>
        <header className="term__head">
          <span className="term__name">监看器</span>
          <span className="monitor__state" aria-live="off">{state}</span>
        </header>
        <button type="button" className="monitor__picture" style={{ '--ratio': ratio }} aria-label={`放大 ${fmtClock(frame.time)} 的画面`}
          onPointerMove={scrub} onPointerLeave={() => { setScrubbing(false); peekTimeline(null) }} onClick={enlarge}>
          <img src={frame.src} alt="" draggable="false" key={eye && pointed == null ? frame.src : 'film'}
            onLoad={({ currentTarget: image }) => { if (image.naturalHeight) setRatio(image.naturalWidth / image.naturalHeight) }} />
          <i /><i /><i /><i />
          {scrubbing && pointed != null ? <span className="monitor__needle" style={{ left: `${(moment / span) * 100}%` }} /> : null}
        </button>
        <div className="monitor__reading">
          <strong className="monitor__time">{fmtClock(moment)}</strong>
          <span className="monitor__facts">
            <span>{number ? `帧 ${String(number).padStart(2, '0')}/${String(shown.length).padStart(2, '0')}` : '细看的帧'}</span>
            <span>{Math.abs(frame.time - moment) >= 1 ? `取自 ${fmtTime(frame.time)}` : `全长 ${fmtClock(span)}`}</span>
          </span>
        </div>
        {segments.length ? <p className="monitor__line">{line ? line.text : <span aria-hidden="true">— —</span>}</p> : null}
        <footer className="term__foot">
          {onToggle && number ? (
            <button type="button" className="monitor__action" aria-pressed={attached} onClick={() => onToggle(frame)}>
              <IconPlus size={14} />{attached ? '已加入提问' : '问这一帧'}
            </button>
          ) : null}
          {onPlay ? <button type="button" className="monitor__action" onClick={() => onPlay(moment)}>{playable ? <IconPlay size={14} /> : <IconFilm size={14} />}{playable ? '播放原片' : '前后几帧'}</button> : null}
        </footer>
      </section>
      {chapters.length ? (
        <nav className="monitor__chapters" aria-label="章节">
          <h2><span>章节</span><span>{chapters.length}</span></h2>
          <ol ref={listRef}>
            {chapters.map((item, i) => (
              <li key={`${item.start}-${i}`} data-active={i === chapter || undefined}>
                <button type="button" title={item.summary || undefined} aria-current={i === chapter || undefined}
                  onPointerEnter={(event) => { if (event.pointerType === 'mouse') peekTimeline(item.start) }}
                  onPointerLeave={() => peekTimeline(null)}
                  onClick={() => { onChapterSelect?.(i); onSeek(item.start) }}>
                  <span className="monitor__number">{String(i + 1).padStart(2, '0')}</span>
                  <span className="monitor__title">{item.title}</span>
                  <span className="monitor__start">{fmtClock(item.start)}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      {zoom ? (
        <FrameLightbox entranceOrigin={zoom.entranceOrigin} at={zoom.at} onAt={(at) => setZoom((current) => ({ ...current, at }))}
          items={shown.map((f) => ({ src: f.src, time: f.time, tag: `帧 ${f.index + 1}` }))}
          onClose={() => setZoom(null)} onSeek={onPlay} />
      ) : null}
    </aside>
  )
}
