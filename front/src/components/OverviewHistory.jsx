import React, { useEffect, useRef, useState } from 'react'
import { overviewRequest } from '../api/client'
import { fmtTime } from '../lib/format'
import StreamingText from './StreamingText'
import '../styles/overview-history.css'

const phases = { preview: '首版预览', updating: '索引更新中', gaps: '仍有缺口', verified: '摘录核验完成' }

function Version({ state }) {
  const label = state.with_visual && state.phase === 'verified' ? '画面摘录已核对' : phases[state.phase]
  return <span>第 {state.version} 版 · {label || '预览'}</span>
}

function VisualSource({ state }) {
  if (!state.with_visual) return null
  return <p>视觉模型描述了 {state.visual_samples} 个采样时刻。这里只核对描述与原帧的对应关系，帧间内容请点时间回看。</p>
}

function SourceIssues({ state }) {
  const problems = []
  for (const [kind, title] of [['speech', '语音转写'], ['screen', '画面文字识别']]) {
    const status = state.source_issues?.[kind]
    if (status === 'unavailable') problems.push(title + '不可用')
    if (status === 'failed') problems.push(title + '失败')
  }
  return problems.length ? <p>{problems.join('、')}。本版只核对了已取得的材料。</p> : null
}

function SpeechRanges({ title, ranges, onTime }) {
  const [limit, setLimit] = useState(12)
  if (!ranges?.length) return null
  return <details>
    <summary>{title} {ranges.length} 段</summary>
    {ranges.slice(0, limit).map(([a, b]) => {
      // PCM boundaries can be less than a millisecond apart. Keep the original seek offset.
      const digits = b - a < .001 ? 5 : b - a < .1 ? 3 : 1
      const label = s => fmtTime(Number(s.toFixed(digits)), digits)
      return <button type="button" key={a} disabled={!onTime} onClick={() => onTime(a)}>
        {label(a)}–{label(b)}
      </button>
    })}
    {ranges.length > limit && <button type="button" onClick={() => setLimit(n => n + 12)}>
      更多区间（剩余 {ranges.length - limit} 段）
    </button>}
  </details>
}

// Read-only comparison. Never splice an old reply back into the thread sent to the agent.
function Previous({ state, onTime, duration }) {
  const [selected, setSelected] = useState(state.version - 1)
  const [snapshot, setSnapshot] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setSnapshot(null)
    setError('')
    overviewRequest(state, { version: selected, signal: controller.signal }).then(data => {
      if (!controller.signal.aborted && data.overview?.id === state.id && data.overview.version === selected) setSnapshot(data)
    }).catch(err => { if (!controller.signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [state.id, state.job_id, selected])
  return (
    <div className="overview-history__old">
      <label>对照版本
        <select value={selected} onChange={e => setSelected(Number(e.target.value))}>
          {Array.from({ length: state.version - 1 }, (_, i) => state.version - i - 1)
            .map(n => <option key={n} value={n}>第 {n} 版</option>)}
        </select>
      </label>
      {error ? <p role="alert">{error}</p> : !snapshot ? <p role="status">读取旧版…</p> : <>
        <p><Version state={snapshot.overview} /> · 索引 {snapshot.overview.index_version.slice(0, 8)}</p>
        <SourceIssues state={snapshot.overview} />
        <VisualSource state={snapshot.overview} />
        {(!!snapshot.overview.with_visual || !!state.with_visual) &&
          <p>有画面描述的分片 {snapshot.overview.with_visual || 0} → {state.with_visual || 0}</p>}
        <p>有文字的分片 {snapshot.overview.with_text} → {state.with_text}，核验通过的摘录 {snapshot.overview.supported} → {state.supported}</p>
        <StreamingText text={snapshot.content} streaming={false} onTime={onTime} duration={duration}
          evidence={{ items: snapshot.items || [] }} />
      </>}
    </div>
  )
}

export default function OverviewHistory({ message, onChange, onTime, duration, cites, onCites }) {
  const state = message.overview
  const [open, setOpen] = useState(false)
  const [working, setWorking] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(null)
  const [offline, setOffline] = useState(false)
  useEffect(() => () => request.current?.abort(), [state.id])

  useEffect(() => {
    if (!onChange || state.cancelled || state.version >= state.max_versions) return
    const controller = new AbortController()
    const { signal } = controller
    let timer
    let active = false
    const poll = async () => {
      if (signal.aborted || active) return
      clearTimeout(timer)
      if (document.hidden) return
      active = true
      let next = state.enabled && state.waiting.length ? 4000 : 45000
      try {
        const result = await overviewRequest(state, { since: state.revision, signal })
        if (signal.aborted) return
        setOffline(false)
        if (result.message) onChange(message.id, result.message)
      } catch (err) {
        if (signal.aborted) return
        setOffline(true)
        next = err.status === 403 || err.status === 404 ? 0 : 10000
      } finally {
        active = false
        if (!signal.aborted && next) timer = setTimeout(poll, next)
      }
    }
    // Let the SSE writer finish persisting the initial version before the first read.
    timer = setTimeout(poll, message.savedId ? 0 : 750)
    document.addEventListener('visibilitychange', poll)
    window.addEventListener('online', poll)
    return () => {
      clearTimeout(timer)
      controller.abort()
      window.removeEventListener('online', poll)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [state, message.id, message.savedId, onChange])

  const control = async action => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setWorking(true)
    setError('')
    try {
      const result = await overviewRequest(state, { action, signal: controller.signal })
      if (!controller.signal.aborted) {
        onChange(message.id, result.message)
        setConfirm(false)
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message)
    } finally {
      request.current = null
      if (!controller.signal.aborted) setWorking(false)
    }
  }
  const stopped = state.cancelled || state.version >= state.max_versions
  return (
    <section className="overview-history" aria-label="自动概览版本">
      <div className="overview-history__status" role="status">
        <strong><Version state={state} /></strong>
        <span>索引 {state.index_version.slice(0, 8)}</span>
      </div>
      <p>{state.with_visual ? '有画面描述的分片' : '有文字的分片'} {state.with_visual || state.with_text}/{state.shards}
        {' · '}画面采样 {state.frames} 张 · {state.with_visual ? '原帧匹配' : '摘录核验通过'} {state.supported}/{state.claims} 条</p>
      <VisualSource state={state} />
      {!!state.waiting.length && state.enabled && <p>等待{state.waiting.join('、')}。可先追问已就绪的内容。</p>}
      <SourceIssues state={state} />
      <SpeechRanges title="语音尚未核实" ranges={state.speech_missing} onTime={onTime} />
      <SpeechRanges title="语音转写失败" ranges={state.speech_failed} onTime={onTime} />
      {stopped ? <p>{state.cancelled ? '这条概览已停止更新。' : '已达自动更新上限。'}所有版本均可回看。</p>
        : <p>{state.enabled ? '本地自动更新' : '自动更新已暂停'} · 最多保留 {state.max_versions} 版</p>}
      <div className="overview-history__controls">
        {onCites && (!!message.evidence?.summary?.total || open) &&
          <button type="button" aria-pressed={cites} title="同时切换所有回答的时间标签" onClick={() => onCites(!cites)}>
            {cites ? '隐藏摘录时间' : '显示摘录时间'}
          </button>}
        {state.version > 1 && <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起旧版' : '对照旧版'}
        </button>}
        {onChange && !stopped && (confirm ? <>
          <button type="button" disabled={working} onClick={() => control('cancel')}>永久停止更新</button>
          <button type="button" disabled={working} onClick={() => setConfirm(false)}>返回</button>
        </> : <>
          <button type="button" disabled={working} onClick={() => control(state.enabled ? 'pause' : 'resume')}>
            {state.enabled ? '暂停自动更新' : '恢复自动更新'}
          </button>
          <button type="button" disabled={working} onClick={() => setConfirm(true)}>取消更新</button>
        </>)}
      </div>
      {error && <p role="alert">{error}</p>}
      {offline && <p role="status">暂时无法同步，仍可查看当前版本。</p>}
      {open && <Previous state={state} onTime={onTime} duration={duration} />}
    </section>
  )
}
