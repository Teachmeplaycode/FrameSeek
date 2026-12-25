import React from 'react'
import { saveBlob } from '../api/client'
import { fmtClipTime, fmtTime } from '../lib/format'
import { executionRecord } from '../lib/executionRecord'
import '../styles/execution-record.css'

const ms = n => n < 1000 ? n + ' 毫秒' : (n / 1000).toFixed(2) + ' 秒'
const summary = (row, time) => [
  row.action, row.state, row.samples != null && '已取样 ' + row.samples + ' 帧',
  row.lines != null && '已查 ' + row.lines + ' 条文字',
  row.discrete && '仅限取样画面', row.maxStep != null && '相邻取样最大跨度 ' + row.maxStep.toFixed(2) + ' 秒',
  row.count != null && row.count + ' 项', row.attempts > 1 && '尝试 ' + row.attempts + ' 次',
  row.ranges?.length ? row.ranges.map(([a, b]) => fmtTime(a) + '–' + fmtTime(b)).join('、')
    : row.start != null && time(row.start) + (row.end != null && row.end >= row.start ? '–' + time(row.end) : ''),
  row.firstFrameMs != null && '首帧 ' + ms(row.firstFrameMs), row.firstMarkerMs != null && '首个标记 ' + ms(row.firstMarkerMs),
  row.elapsedMs != null && '耗时 ' + ms(row.elapsedMs),
].filter(Boolean).join(' · ')

export function RecordMetrics({ record }) {
  const download = () => saveBlob(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }), '帧寻执行记录.json')
  return <div className="execution-metrics">
    <span>{[
      record.feedbackMs != null && '首反馈 ' + ms(record.feedbackMs),
      record.evidenceMs != null && '首个证据 ' + ms(record.evidenceMs),
      record.elapsedMs != null && '耗时 ' + ms(record.elapsedMs),
      record.model || record.fee,
      record.promptTokens != null && '输入 ' + record.promptTokens + ' tokens',
      record.completionTokens != null && '输出 ' + record.completionTokens + ' tokens',
    ].filter(Boolean).join(' · ')}</span>
    <button type="button" className="link-btn" onClick={download}>导出执行记录</button>
  </div>
}

export default function ExecutionRecord({ message, active, onTime }) {
  const record = executionRecord(message, active)
  if (!record) return null
  const time = message.manual === 'clip' || message.manual === 'reference' || message.preview || message.generation ? fmtClipTime : fmtTime
  return <details className="execution-record">
    <summary>执行记录 · {record.state}{record.toolCalls > 0 && ' · ' + record.toolCalls + ' 次'}</summary>
    {record.actions.map((row, i) => <p key={i}>{summary(row, time)}</p>)}
    {message.manual === 'expression' && !active && message.cues?.length > 0 &&
      <div className="clip-request__choices">{message.cues.map(cue =>
        <button type="button" className="chip-btn" key={cue.time} onClick={() => onTime?.(cue.time)}>回看 {fmtTime(cue.time)}</button>)}</div>}
    {message.manual === 'clip' && !message.generation && <p>尚未生成文件</p>}
    <RecordMetrics record={record} />
  </details>
}
