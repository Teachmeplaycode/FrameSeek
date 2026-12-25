import React, { useState } from 'react'
import { apiUrl, linkFrameUrl, saveBlob } from '../api/client'
import { fmtTime } from '../lib/format'
import { useEvidence } from '../lib/evidence'
import { Outline } from './ObjectFrame'
import '../styles/investigation.css'

const titles = {
  strategy: '拆解目标', locate: '比对参考图', scan: '查找目标', text: '检索原文', review: '补查画面',
  context: '查看前后', verify: '复核候选', report: '整理时间线', clip: '拟定剪辑范围',
  clues: '查找文字线索', alternate: '复核其他候选', prepare: '等待素材就绪', shortlist: '筛选关键画面',
}
const reasons = {
  reuse: '沿用当前视频已核对的目标',
  uncertain: '有疑似线索，转到附近加密取样', gap: '初查没有明确命中，改查采样空白',
  boundary: '已有候选，继续核对剩余时段', speech: '按原话搜索语音转写', screen: '核对画面中的文字',
  no_match: '证据不足，结束查找', check: '用原片画面复核初步线索',
  alternative: '首选未通过复核，回到其他线索', hints: '用片中对应文字定位，再核对画面',
  diverse: '保留均匀取样，也检查画面变化明显的时刻',
  choose: '多段画面符合，请选定一处再剪辑', clarify: '缺少明确目标，等待补充',
}
const order = { first: '最早候选', last: '最晚候选', best: '推荐候选', all: '首个候选' }
const time = t => fmtTime(t, 2)
const span = range => range.map(time).join(' – ')

function thumbnail(point, jobId) {
  if (Number.isInteger(point.frame) && point.frame >= 0) return linkFrameUrl(jobId, point.frame)
  if (/^\d{8}\.jpg$/.test(point.extra)) return apiUrl('/api/link-jobs/' + jobId + '/extra/' + point.extra)
  return null
}

function PlanSteps({ plan, running, failed }) {
  const index = plan.steps.indexOf(plan.current)
  return <ol className="investigation__steps">
    {plan.steps.map((key, i) => {
      const status = i < index || (!running && !failed) ? 'done' : i === index ? failed ? 'cut' : 'active' : 'pending'
      return <li key={key} data-state={status} aria-current={status === 'active' ? 'step' : undefined}>
        <span>{status === 'done' ? '✓' : status === 'cut' ? '–' : i + 1}</span>
        {key === 'context' && plan.context === 'after' ? '查看后续' : key === 'context' && plan.context === 'before'
          ? '查看此前' : titles[key] || '核对素材'}
        {reasons[plan.reasons[key]] && <small>{reasons[plan.reasons[key]]}</small>}
      </li>
    })}
  </ol>
}

function EvidenceStrip({ result, jobId, play, disabled }) {
  const [expanded, setExpanded] = useState(false)
  const { timeline, anchor } = result
  const before = timeline.filter(p => p.time < anchor)
  const after = timeline.filter(p => p.time > anchor)
  // Keep the anchor and the nearest visible changes above the fold on phones.
  const primary = new Set([anchor, (before.findLast(p => p.kind !== 'match') || before.at(-1))?.time,
    (after.find(p => p.kind !== 'match') || after[0])?.time])
  const compact = timeline.length > 3 && result.order !== 'all'
  const points = !compact || expanded ? timeline : timeline.filter(p => primary.has(p.time))
  return <>
    <ol className="investigation__timeline" aria-label="证据时间线">
      {points.map(point => {
        const src = thumbnail(point, jobId)
        return <li key={point.time} data-anchor={point.time === anchor}>
          <button type="button" onClick={() => play?.(point.time)}
            disabled={disabled} aria-label={'回看 ' + time(point.time) + ' ' + point.note}>
            {src && <span className="investigation__thumb"><img src={src} alt="" /><Outline box={point.bbox || null} /></span>}
            <span className="investigation__note">
              <time>{time(point.time)}</time>
              <span>{point.note}</span>
            </span>
          </button>
        </li>
      })}
    </ol>
    {compact && <button type="button" className="link-btn" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
      {expanded ? '收起时间线' : '展开时间线 · ' + timeline.length + ' 个时刻'}
    </button>}
  </>
}

export default function InvestigationPanel({ message, jobId, onTime, onStop, renderStudio, renderLookup, onChoice, otherSource }) {
  const { plan, investigation: result } = message
  const running = message.status === 'running'
  const failed = message.status === 'error'
  const [open, setOpen] = useState(!message.savedId)
  const playback = useEvidence()
  const disabled = !onTime || (!otherSource && playback.state === 'none')
  const steps = <PlanSteps plan={plan} running={running} failed={failed} />
  const title = running ? titles[plan.current] : failed ? message.stopped ? '已停止' : '未完成'
    : result?.anchor != null ? order[result.order] + ' · ' + time(result.anchor) : '没有确认候选'
  const range = message.range || result?.range
  const format = message.format || result?.format
  const allowPreview = format && range && !running && !failed && !message.dismissed
  const label = result?.channel === 'speech' ? '条转写' : result?.channel === 'screen' ? '条画面文字' : '个采样点'
  return <section className="investigation" aria-label="视频检索计划">
    <header>
      <span>自主规划{plan.target ? ' · ' + plan.target : result?.photo ? ' · 参考图' : ''}</span>
      <span>{span([plan.start, plan.end])}</span>
    </header>
    <div className="investigation__headline">
      <strong role="status">{title}</strong>
      {result?.anchor != null && !running && !failed && !disabled &&
        <button type="button" className="chip-btn" onClick={() => onTime(result.anchor)}>定位到原片</button>}
      {running && <button type="button" className="chip-btn" disabled={message.stopPending}
        onClick={onStop}>{message.stopPending ? '正在停止' : '停止任务'}</button>}
    </div>
    {running ? steps : <details>
      <summary>查看计划{plan.reasons.alternate ? ' · 已重新选择候选' : plan.reasons.review ? ' · 已调整补查范围' : ''}</summary>
      {steps}
    </details>}
    {result && !failed && !running && <>
      {result.timeline.length > 0 && <EvidenceStrip result={result} jobId={jobId} play={onTime} disabled={disabled} />}
      {result.warnings.map(note => <p key={note}>{note}</p>)}
      <details>
        <summary>已查 {result.checked.length} {label}{result.gaps?.length && label === '个采样点'
          ? ' · 最大间隔 ' + (result.gaps[0][1] - result.gaps[0][0]).toFixed(2) + ' 秒' : ''}</summary>
        <p>{label === '个采样点' ? '只检查取样画面，采样间可能遗漏。' : '仅在已有文字记录中查找，识别可能有误。'}</p>
        {result.missing?.length > 0 && <p>未读到 {result.missing.map(time).join('、')}</p>}
        <p className="investigation__ticks">{result.checked.map(time).join('、')}</p>
      </details>
      {result.photo && <details><summary>查看截图比对或框选重查</summary>{renderLookup?.()}</details>}
      {message.text && result.timeline.length > 0 && <button type="button" className="link-btn"
        onClick={() => saveBlob(new Blob(['\uFEFF', message.text], { type: 'text/plain;charset=utf-8' }), '帧寻时间线报告.txt')}>
        下载时间线报告
      </button>}
      {format && !range && result.candidates.length > 1 && !otherSource &&
        <div className="investigation__choices">{result.candidates.map(row => <button key={row.time}
          type="button" className="chip-btn" onClick={() => { setOpen(true); onChoice(row.range) }}>
          预览 {time(row.time)} 附近
        </button>)}</div>}
      {allowPreview && (open ? renderStudio?.({ ...message, range, format }) :
        <button type="button" className="chip-btn" onClick={() => setOpen(true)}>打开剪辑预览 · {span(range)}</button>)}
      {message.dismissed && <p role="status">已取消剪片，时间线仍可回看。</p>}
    </>}
  </section>
}
