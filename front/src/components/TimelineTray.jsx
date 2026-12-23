import React, { useEffect, useId, useRef, useState } from 'react'
import { IconChevron, IconScanEye } from './Icons'
import { fmtTime } from '../lib/format'
import '../styles/timeline-tray.css'

const DRAG_THRESHOLD = 16

// A time pointed at in an answer: { detail: seconds | null }. The strip shows the frame from that moment.
export const PEEK_EVENT = 'timeline:peek'
export const peekTimeline = (time) => window.dispatchEvent(new CustomEvent(PEEK_EVENT, { detail: time }))

// The scrubber points at a video time. The arrow, upward drag or ArrowUp opens the frame tray.
// cited: [{ time }] moments the answers point at, marked on the strip while it is folded too.
export default function TimelineTray({ open, onOpenChange, onSeek, onFind, time = 0, processing = false, busy = false, frames = [], selected = [], duration = 0, cited = [], children }) {
  const panelId = useId()
  const press = useRef(null)
  const suppressClick = useRef(false)
  const [peek, setPeek] = useState(null) // seconds under the pointer, or named in an answer
  const label = open ? '收起时间轴' : '展开时间轴'
  const span = duration || frames.at(-1)?.time || 0
  const position = Math.min(span, Math.max(0, time))
  const fill = span ? (position / span) * 100 : 0
  const status = processing ? '正在读取画面' : busy ? '正在回答' : undefined
  const ready = frames.filter((frame) => frame.src && (!frame.status || frame.status === 'ok')).length
  const frameCount = ready === frames.length ? `${ready} 帧` : `${ready}/${frames.length} 帧`
  const meta = processing && !frames.length
    ? '正在读取画面…'
    : `${frameCount} · ${fmtTime(position)} / ${fmtTime(span)}${selected.length ? ` · 已选 ${selected.length}` : ''}`

  useEffect(() => {
    const onPeek = (event) => setPeek(event.detail)
    window.addEventListener(PEEK_EVENT, onPeek)
    return () => window.removeEventListener(PEEK_EVENT, onPeek)
  }, [])
  const peekAt = peek != null && span ? `${(Math.min(span, Math.max(0, peek)) / span) * 100}%` : null
  const peekFrame = peekAt && !open
    ? frames.reduce((best, f) => (f.src && (!best || Math.abs(f.time - peek) < Math.abs(best.time - peek)) ? f : best), null)
    : null

  const onPointerDown = (event) => {
    if (event.button !== 0 || !event.isPrimary) return
    press.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
    suppressClick.current = false
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const onPointerUp = (event) => {
    const start = press.current
    if (start?.id !== event.pointerId) return
    press.current = null
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    suppressClick.current = Math.max(Math.abs(dx), Math.abs(dy)) >= DRAG_THRESHOLD
    if (Math.abs(dy) < DRAG_THRESHOLD || Math.abs(dy) < Math.abs(dx)) return
    if ((dy < 0) !== open) onOpenChange(dy < 0)
  }

  const onClick = (event) => {
    const dragged = suppressClick.current
    suppressClick.current = false
    if (!dragged || event.detail === 0) onOpenChange(!open)
  }

  const onKeyDown = (event) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    onOpenChange(event.key === 'ArrowUp')
  }

  const onScrubMove = (event) => {
    if (!span || !frames.length) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width) return
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
    setPeek(ratio * span)
  }

  return (
    <div className="timeline-tray" data-open={open || undefined} data-processing={processing || undefined} data-busy={busy || undefined}>
      <div id={panelId} className="timeline-tray__panel" hidden={!open}>{children}</div>
      <div className="timeline-tray__bar">
        <div className="timeline-tray__strip">
          <button type="button" className="timeline-tray__toggle-zone" onClick={() => onOpenChange(!open)} aria-expanded={open} aria-controls={panelId}>
            <span className="timeline-tray__label">时间轴</span>
          </button>
          <span
            className="timeline-tray__progress"
            style={{ '--timeline-position': `${fill}%` }}
            title={status}
            onPointerMove={onScrubMove}
            onPointerLeave={() => setPeek(null)}
          >
            {peekAt ? (
              <>
                <span className="timeline-tray__peek" data-frame={peekFrame ? '' : undefined} style={{ '--peek': peekAt }} aria-hidden="true">
                  {peekFrame ? <img src={peekFrame.src} alt="" /> : null}
                  <span>{fmtTime(peek)}</span>
                </span>
                <span className="timeline-tray__peek-at" style={{ left: peekAt }} aria-hidden="true" />
              </>
            ) : null}
            <span className="timeline-tray__progress-track" aria-hidden="true" />
            <span className="timeline-tray__progress-fill" aria-hidden="true" />
            {span ? cited.map((c) => (
              <i key={c.time} className="timeline-tray__cite" style={{ left: `${Math.min(100, (c.time / span) * 100)}%` }} aria-hidden="true" />
            )) : null}
            <span className="timeline-tray__progress-thumb" aria-hidden="true" />
            <input type="range" min={0} max={span} step={0.1} value={position} disabled={!span || !frames.length}
              aria-label="定位到视频时间" aria-valuetext={fmtTime(position)} aria-controls={panelId}
              onChange={(event) => onSeek(event.currentTarget.valueAsNumber)}
              onClick={(event) => {
                event.stopPropagation()
                if (!open) onSeek(event.currentTarget.valueAsNumber)
              }} />
          </span>
          <button type="button" className="timeline-tray__toggle-zone timeline-tray__meta" onClick={() => onOpenChange(!open)} aria-expanded={open} aria-controls={panelId}>
            {meta}
          </button>
          {onFind && ready > 1 && (
            <button type="button" className="timeline-tray__find" onClick={() => onFind(selected.at(-1))}
              aria-haspopup="dialog" title="从选中画面或当前时间开始查找">
              <IconScanEye size={15} /> 框选寻物
            </button>
          )}
        </div>
        <button type="button" className="timeline-tray__handle" aria-controls={panelId}
          aria-expanded={open} aria-label={label} title={label}
          onClick={onClick} onKeyDown={onKeyDown} onPointerDown={onPointerDown} onPointerUp={onPointerUp}
          onPointerCancel={() => { press.current = null }} onLostPointerCapture={() => { press.current = null }}>
          <span className="timeline-tray__arrow" aria-hidden="true"><IconChevron size={16} /></span>
        </button>
      </div>
    </div>
  )
}
