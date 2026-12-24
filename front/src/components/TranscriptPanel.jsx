import React, { useEffect, useMemo, useRef, useState } from 'react'
import { getLinkTranscript } from '../api/client'
import { PLAYING_EVENT } from '../lib/monitor'
import { SEEK_TITLE, useEvidence } from '../lib/evidence'
import { fmtClock } from '../lib/format'
import { asrAdvice, asrMessage, asrReason, correctionSummary, engineName, engineNames, transcriptLines } from '../lib/transcriptView'
import '../styles/transcript-panel.css'

const WAITING = {
  pending: '正在等待转写…', running: '正在转写语音…', failed: '语音转写未完成', unavailable: '语音引擎暂不可用',
  empty: '没有识别到语音', none: '这段视频没有可用的音轨',
}
const STATES = { success: '成功', failed: '失败', silence: '静音', preparing: '准备中', running: '识别中', pending: '待处理',
  retry: '重试', fallback: '切换引擎', partial: '部分读取', gaps: '音轨有缺口' }
const clock = (time) => {
  const millis = Math.round(time * 1000)
  const fraction = String(millis % 1000).padStart(3, '0').replace(/0+$/, '')
  return fmtClock(millis / 1000) + (fraction && `.${fraction}`)
}
const cost = (row) => [
  row.cached ? '复用' : Number.isInteger(row.attempts) && `尝试 ${row.attempts} 次`,
  Number.isFinite(row.elapsed_ms) && (row.elapsed_ms < 1000 ? `${row.elapsed_ms} ms` : `${Math.round(row.elapsed_ms / 100) / 10} 秒`),
].filter(Boolean).join(' · ')

function Timestamp({ start, onSeek, children }) {
  const { state } = useEvidence()
  if (!onSeek || state === 'none') return <span className="tx__time">{children}</span>
  return <button type="button" className="tx__time" title={SEEK_TITLE[state]} onClick={() => onSeek(start)}>{children}</button>
}

function Diagnostics({ info, status, onSeek }) {
  const [showAll, setShowAll] = useState(false)
  if (!info) return ['done', 'failed', 'empty'].includes(status) ? <p className="tx__empty">实际引擎未知</p> : null
  const { counts, read, chunks = [] } = info
  const issues = chunks.filter((row) => row.error || row.status === 'failed' || row.events?.length)
  const rows = showAll || !issues.length ? chunks : issues
  const engines = engineNames(info)
  const summary = engines ? `实际引擎 · ${engines}` : counts?.silence && !counts.failed ? '静音区间' : '转写详情'
  return (
    <details className="tx-diagnostics" open={status === 'failed' || undefined}>
      <summary>{summary}{counts?.failed ? ` · ${counts.failed} 块失败` : ''}</summary>
      <p>请求引擎 · {engineName(info.requested_engine)}</p>
      {engines && <p>已识别音频 · {Object.entries(info.engines).map(([key, seconds]) => `${engineName(key)} ${clock(seconds)}`).join('，')}</p>}
      {read && read.status !== 'pending' && <p>{['读取音轨', STATES[read.status], asrReason(read), cost(read)].filter(Boolean).join(' · ')}</p>}
      {counts?.total > 0 && <p>共 {counts.total} 块 · {Object.keys(STATES).filter((k) => counts[k] > 0)
        .map((k) => `${STATES[k]} ${counts[k]}`).join(' · ')}{counts.cached ? `（含复用 ${counts.cached} 块）` : ''}</p>}
      {rows.length > 0 && <ol className="tx-diagnostics__chunks" aria-label="分块记录">
        {rows.map((row) => (
          <li key={row.chunk_id}>
            <Timestamp start={row.start} onSeek={onSeek}>{clock(row.start)}–{clock(row.end)}</Timestamp>
            <span>{[STATES[row.status], engineName(row.engine), cost(row)].filter(Boolean).join(' · ')}</span>
            {row.events?.map((event, index) => <span key={index}>
              {[asrReason(event), event.status === 'fallback' ? `改用${engineName(event.engine)}` : '重试'].filter(Boolean).join(' · ')}
            </span>)}
            {(!row.events?.length || row.status === 'failed') && asrReason(row) && <span>{asrReason(row)}</span>}
          </li>
        ))}
      </ol>}
      {issues.length > 0 && issues.length < chunks.length && <button type="button" className="link-btn"
        onClick={() => setShowAll((current) => !current)}>{showAll ? '只看异常与重试' : '查看全部分块'}</button>}
    </details>
  )
}

// The spoken words, line by line, each time jumping the timeline to that moment. Where the tutorial
// glossary corrected a word (#168) the line is marked 「已校正」 and its original phrase is kept below,
// so the fix stays visible instead of silently rewriting what was said.
export default function TranscriptPanel({ jobId, transcript, time = 0, onSeek, visible = true, source, onRetry, publicDemo }) {
  const status = transcript?.status
  const retryable = status === 'failed' || status === 'unavailable'
  const canRead = status === 'done' || retryable || status === 'empty'
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    setData(null)
    setError('')
    if (!jobId || !canRead || !visible) return undefined
    const controller = new AbortController()
    getLinkTranscript(jobId, { signal: controller.signal })
      .then((loaded) => { if (!controller.signal.aborted) setData(loaded) })
      .catch(() => { if (!controller.signal.aborted) setError('读取转写失败，稍后再试') })
    return () => controller.abort()
  }, [jobId, status, canRead, visible, reload, source?.retrying])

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

  const info = data?.diagnostics || transcript?.diagnostics
  const message = asrMessage(transcript, publicDemo)
  const advice = retryable && message === (transcript?.message || '') && asrAdvice(info, publicDemo)

  return (
    <div className="tx">
      {(status !== 'done' || message.includes('未能保存')) && <p className="tx__empty">{message || WAITING[status] || '暂无语音转写'}</p>}
      {status !== 'none' && <Diagnostics info={info} status={status} onSeek={onSeek} />}
      {advice && <p className="tx__empty">{advice}</p>}
      {retryable && jobId && source?.id === jobId && onRetry && <div className="tx__retry">
        <button type="button" className="link-btn" disabled={source.retrying}
          onClick={() => onRetry(source, { transcriptOnly: true })}>{source.retrying ? '正在重试…' : '仅重试语音'}</button>
        {source.retryTranscriptOnly && source.retryError && <p role="alert">{source.retryError}</p>}
      </div>}
      {error ? <p className="tx__empty">{error} <button className="link-btn" type="button" onClick={() => setReload((n) => n + 1)}>重新读取</button></p>
        : canRead && !data ? <p className="tx__empty">读取转写…</p>
        : status === 'done' && !lines.length ? <p className="tx__empty">还没有可显示的转写</p> : null}
      {info?.retained && lines.length > 0 && <p className="tx__empty">下方保留上次转写的内容。</p>}
      {lines.length > 0 && <>
        <header className="tx__head">
          <span className="tx__count mono-sm">{lines.length} 句</span>
          {corrected ? <span className="tx__fixed mono-sm">已校正 {corrected} 句</span> : null}
        </header>
        <ol ref={listRef} className="tx__list">
          {lines.map((line, index) => (
            <li key={`${line.start}-${index}`} className="tx__line" data-said={index === said ? '' : undefined} data-corrected={line.corrections.length ? '' : undefined}>
              <Timestamp start={line.start} onSeek={onSeek}>{line.clock}</Timestamp>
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
      </>}
    </div>
  )
}
