import React, { useState } from 'react'
import { fmtClock } from '../lib/format'
import { swarmCoverage } from '../lib/swarmCoverage'
import './SwarmCoverage.css'

const links = { sequence: '时间顺序', reference: '前后指代待核', conflict: '说法矛盾待核' }
const sources = { auto_asr: '原声', speech: '原声', raw_frame: '画面', manual_subtitle: '字幕', screentext: '画面文字' }

// Keep a long recording's thousands of separate receipts accessible without mounting a button for every one.
function TimePages({ rows, label, pageSize, groupTitle, children }) {
  const [page, setPage] = useState(0)
  if (rows.length <= pageSize) return children(rows)
  const count = Math.ceil(rows.length / pageSize)
  const index = Math.min(count - 1, page)
  return (
    <>
      <label className="swarm-coverage__page">
        {label}
        <select value={index} onChange={e => setPage(Number(e.target.value))}>
          {Array.from({ length: count }, (_, i) => {
            const start = i * pageSize
            const last = Math.min(rows.length, start + pageSize) - 1
            return <option key={i} value={i}>{groupTitle(start, last)}</option>
          })}
        </select>
      </label>
      {children(rows.slice(index * pageSize, (index + 1) * pageSize))}
    </>
  )
}

export default function SwarmCoverage({ calls, working, onSeek }) {
  const board = swarmCoverage(calls, working)
  if (!board) return null
  const p = board.task_progress
  const ranges = board.coverage_ranges || []
  const refs = new Map((board.materials || []).map(m => [m.ref, m]))
  const gaps = (board.chapters || []).filter(c => c.status === 'pending' || c.status === 'failed')
  const clues = (board.links || []).filter(l => links[l.kind] && l.refs?.every(ref => refs.has(ref)))
  const jump = (start, end, label = '') => (
    <button type="button" className="ts-chip" disabled={!onSeek} onClick={() => onSeek?.(start)}>
      {label}{fmtClock(start)}{end > start ? '–' + fmtClock(end) : ''}
    </button>
  )
  return (
    <section className="swarm-coverage" aria-label="蜂群任务与材料覆盖">
      <div className="swarm-coverage__stats" role="status">
        <strong>任务 {p.completed_shards}/{p.active_shards}</strong>
        <span>成功 {p.succeeded_chapters}</span><span>待补 {p.pending_chapters}</span>
        <span>失败 {p.failed_chapters}</span>
        {p.skipped_shards > 0 && <span>预筛跳过 {p.skipped_shards}</span>}
      </div>
      <details>
        <summary>原片材料覆盖 {ranges.length} 处{gaps.length > 0 && ' · 有缺口'}{clues.length > 0 && ' · 跨章线索'}</summary>
        <p>时间点只代表单帧。任务成功仅表示完成预览，结论须另行核验。</p>
        {gaps.map(c => (
          <p key={c.chapter_id}>{c.status === 'pending' ? '待补材料' : '预览失败'} · {fmtClock(c.start_sec)}–{fmtClock(c.end_sec)}</p>
        ))}
        <TimePages rows={clues} label="跨章线索" pageSize={6} groupTitle={(a, b) => `第 ${a + 1}–${b + 1} 组`}>
          {items => items.map((clue, i) => (
            <div className="swarm-coverage__times" key={i}>
              <span>{links[clue.kind]}</span>
              {clue.refs.map(ref => {
                const m = refs.get(ref)
                return <React.Fragment key={ref}>{jump(m.start_sec, m.end_sec, (sources[m.kind] || '') + ' ')}</React.Fragment>
              })}
            </div>
          ))}
        </TimePages>
        <TimePages rows={ranges} label="材料时间段" pageSize={12}
          groupTitle={(a, b) => `${fmtClock(ranges[a][0])}–${fmtClock(ranges[b][1])} · ${b - a + 1} 处`}>
          {items => (
            <div className="swarm-coverage__times">
              {items.map(([a, b]) => <React.Fragment key={a}>{jump(a, b)}</React.Fragment>)}
            </div>
          )}
        </TimePages>
      </details>
    </section>
  )
}
