import React, { useEffect, useMemo, useRef, useState } from 'react'
import { getLinkTranscript } from '../api/client'
import { PLAYING_EVENT } from '../lib/monitor'
import { correctionSummary, transcriptLines } from '../lib/transcriptView'
import '../styles/transcript-panel.css'

const WAITING = { pending: '正在等待转写…', running: '正在转写语音…', failed: '语音转写未完成', unavailable: '这段视频没有语音' }

// The spoken words, line by line, each time jumping the timeline to that moment. Where the tutorial
// glossary corrected a word (#168) the line is marked 「已校正」 and its original phrase is kept below,
// so the fix stays visible instead of silently rewriting what was said.
export default function TranscriptPanel({ jobId, transcript, time = 0, onSeek }) {
  const status = transcript?.status
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    setData(null)
    setError('')
    if (!jobId || status !== 'done') return undefined
    const controller = new AbortController()
    getLinkTranscript(jobId, { signal: controller.signal })
      .then((loaded) => { if (!controller.signal.aborted) setData(loaded) })
      .catch(() => { if (!controller.signal.aborted) setError('读取转写失败，稍后再试') })
    return () => controller.abort()
  }, [jobId, status])

  const lines = useMemo(() => transcriptLines(data), [data])
  // The sentence the timeline or the player is at.
  const listRef = useRef(null)
  const [said, setSaid] = useState(-1)
  useEffect(() => {
    const at = (t) => setSaid(t ? lines.findLastIndex((line) => line.start <= t + 0.5) : -1)
    at(time)
    const follow = ({ detail }) => { if (detail.jobId === jobId) at(detail.time) }
    window.addEventListener(PLAYING_EVENT, follow)
    return () => window.removeEventListener(PLAYING_EVENT, follow)
  }, [lines, time, jobId])
  useEffect(() => { listRef.current?.querySelector('[data-said]')?.scrollIntoView({ block: 'nearest' }) }, [said])
  const corrected = lines.filter((line) => line.corrections.length).length

  if (status !== 'done') return <div className="tx"><p className="tx__empty">{WAITING[status] || '暂无语音转写'}</p></div>
  if (error) return <div className="tx"><p className="tx__empty">{error}</p></div>
  if (!data) return <div className="tx"><p className="tx__empty">读取转写…</p></div>
  if (!lines.length) return <div className="tx"><p className="tx__empty">还没有可显示的转写</p></div>

  return (
    <div className="tx">
      <header className="tx__head">
        <span className="tx__count mono-sm">{lines.length} 句</span>
        {corrected ? <span className="tx__fixed mono-sm">已校正 {corrected} 句</span> : null}
      </header>
      <ol ref={listRef} className="tx__list">
        {lines.map((line, index) => (
          <li key={`${line.start}-${index}`} className="tx__line" data-said={index === said ? '' : undefined} data-corrected={line.corrections.length ? '' : undefined}>
            <button type="button" className="tx__time mono-sm" onClick={() => onSeek?.(line.start)} title="跳到这一句">
              {line.clock}
            </button>
            <div className="tx__body">
              <p className="tx__text">{line.text}</p>
              {line.corrections.length ? (
                <p className="tx__note mono-sm">
                  <span className="tx__badge">已校正</span>
                  <span>{correctionSummary(line)}</span>
                  {line.original ? <span className="tx__original">原句：{line.original}</span> : null}
                </p>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}
