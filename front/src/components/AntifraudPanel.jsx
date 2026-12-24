import React, { useState, useEffect } from 'react'
import { fetchAntifraudReport } from '../api/client'
import { IconClose, IconLink, IconUser } from './Icons'
import { IconQrCode, IconPhone } from './antifraud-icons'
import '../styles/terminal.css'
import '../styles/reports.css'

const VERDICT = {
  fraud: { label: '高风险线索', tone: 'bad' },
  suspicious: { label: '可疑', tone: 'warn' },
  safe: { label: '未见明显信号', tone: 'ok' },
}
const RISK_LABEL = { high: '高', medium: '中', low: '低' }
const RISK_TONE = { high: 'bad', medium: 'warn', low: 'ok' }

function fmtTime(seconds) {
  if (!seconds && seconds !== 0) return '--:--'
  const s = Math.max(0, Math.round(seconds))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

function Claim({ claim }) {
  const verdict = VERDICT[claim.verdict] || VERDICT.safe
  return (
    <li>
      <header className="report__entry-head" data-tone={verdict.tone}>
        <span className="report__mark">{verdict.label}</span>
        <span>{claim.status === 'unverified' ? '待人工核实 · ' : ''}风险 {RISK_LABEL[claim.risk] || claim.risk}</span>
        <time className="report__time">{fmtTime(claim.timestamp?.start)}</time>
      </header>
      <p className="report__said">{claim.claim}</p>
      {claim.original_text ? <p className="report__aside"><b>原文</b>{claim.original_text}</p> : null}
      {claim.reason ? <p>{claim.reason}</p> : null}
      {claim.sources?.length > 0 ? (
        <p className="report__aside"><b>依据</b>{claim.sources.map((s, i) => (
          <span key={i} title={s.snippet}>{i ? '、' : ''}{[s.kind || '来源', s.name || s.title].filter(Boolean).join(' · ')}</span>
        ))}</p>
      ) : null}
    </li>
  )
}

function Drainage({ signals = [], qrcodes = [] }) {
  const byKind = {}
  for (const s of signals) byKind[s.kind] = (byKind[s.kind] || 0) + 1
  const items = [
    [byKind.wechat_id, '微信号', IconUser], [byKind.phone, '手机号', IconPhone], [byKind.phone_400, '400 电话', IconPhone],
    [(byKind.url || 0) + (byKind.short_url || 0), '网址', IconLink], [qrcodes.length, '二维码', IconQrCode],
  ].filter(([n]) => n)
  if (!items.length) return null
  return (
    <div className="report__signals" aria-label="引流线索">
      {items.map(([n, label, Icon]) => <span key={label} className="antifraud__badge"><Icon size={14} /> {label} ×{n}</span>)}
    </div>
  )
}

const INSTITUTION_STATUS = {
  record_found: '找到官方登记记录', official_reference: '官方提及 · 登记未确认',
  unverified: '未核实', error: '核查失败 · 未核实',
}

function Institutions({ result }) {
  if (!result) return null
  return <section className="report__part" aria-label="机构公开证据核查">
    <h3>机构公开证据核查</h3>
    <p className="report__aside">{result.message}</p>
    {result.omitted > 0 && <p role="status">另有 {result.omitted} 个机构超出本轮核查上限，尚未核实。</p>}
    {result.configuration_error && <p role="status">{result.configuration_error}</p>}
    <ul className="report__entries">{result.items?.map((item) => <li key={item.name}>
      <header className="report__entry-head" data-tone={item.status === 'record_found' ? 'ok' : 'off'}>
        <span className="report__mark">{INSTITUTION_STATUS[item.status] || '未核实'}</span>
        <time className="report__time">{fmtTime(item.timestamp?.start)}</time>
      </header>
      <p className="report__said">{item.name}</p>
      <p>{item.reason}</p>
      {item.record && <p className="report__aside">记录状态：{item.record.registration_state} · 统一社会信用代码/注册号：{item.record.registration_code}</p>}
      {item.sources?.length ? <details className="report__sources" open>
        <summary>来源 {item.sources.length} 条</summary>
        <ul>{item.sources.map((source, i) => <li key={i} className="report__source">
          {/^https?:\/\//i.test(source.url || '') ? <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title || source.url}</a> : <strong>{source.title}</strong>}
          <span data-trusted={source.official || undefined}>{source.official ? '官方来源' : '第三方线索（未核实）'}</span>
          <blockquote>{source.snippet}</blockquote>
        </li>)}</ul>
      </details> : null}
    </li>)}</ul>
  </section>
}

// report: a finished report to show as it is (the 反诈识别 skill's result in an answer); nothing is fetched.
export default function AntifraudPanel({ jobId, videoTitle, onClose, transcript, screentext, frameRevision, report: given = null }) {
  // Refresh once each background source reaches a final state; progress-only updates
  // do not repeatedly start paid model calls or external institution queries.
  const revision = [transcript, screentext].map((stage) =>
    ['done', 'empty', 'none', 'unavailable', 'failed'].includes(stage?.status)
      ? `${stage.status}:${stage.count || 0}` : 'waiting').join('|') + `|${frameRevision || 'waiting'}`
  const [report, setReport] = useState(given)
  const [loading, setLoading] = useState(!given)
  const [error, setError] = useState('')

  useEffect(() => {
    if (given) return undefined
    let stopped = false
    const controller = new AbortController()
    setReport(null)
    setLoading(true)
    setError('')
    fetchAntifraudReport(jobId, { signal: controller.signal })
      .then((r) => { if (!stopped) setReport(r) })
      .catch((err) => { if (!stopped) setError(err.message) })
      .finally(() => { if (!stopped) setLoading(false) })
    return () => { stopped = true; controller.abort() }
  }, [jobId, revision, given])

  if (loading || error || !report) {
    return (
      <div className="term ink">
        <ul className="term__log"><li data-state={loading ? 'now' : error ? 'failed' : 'none'}>{loading ? '正在分析诈骗风险' : error ? `反诈分析失败：${error}` : '暂无反诈分析结果'}</li></ul>
        {error && onClose ? <div className="term__foot"><button type="button" className="term__word" onClick={onClose}>关闭</button></div> : null}
      </div>
    )
  }

  const risk = report.assessment?.risk || report.score?.level
  return (
    <div className="report" role="dialog" aria-label="反诈分析报告">
      {given ? null : (
        <header className="report__head">
          <div><h2>反诈识别</h2><p>{videoTitle}</p></div>
          {onClose ? <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><IconClose size={16} /></button> : null}
        </header>
      )}
      <dl className="report__figures">
        <div className="antifraud__score-level"><dt>风险</dt>{' '}<dd data-tone={RISK_TONE[risk] || 'off'}>{RISK_LABEL[risk] || '待定'}</dd></div>
        <div><dt>规则评分</dt><dd>{report.score?.total ?? 0}</dd></div>
        <div><dt>话术</dt><dd data-zero={!report.score?.base || undefined}>{report.score?.base ?? 0}</dd></div>
        <div><dt>引流</dt><dd data-zero={!report.score?.drainage_bonus || undefined}>{report.score?.drainage_bonus ?? 0}</dd></div>
      </dl>
      <Drainage signals={report.drainage_signals} qrcodes={report.qrcodes} />
      <div className="report__part">
        {report.assessment?.reason ? <p role="status">{report.assessment.reason}</p> : null}
        {report.summary ? <p>{report.summary}</p> : null}
        {report.message ? <p role="status" className="report__aside">{report.message}</p> : null}
      </div>
      <Institutions result={report.institutions} />
      {report.claims?.length > 0 ? (
        <section className="report__part">
          <h3>说法</h3>
          <ol className="report__entries">{report.claims.map((c) => <Claim key={c.id} claim={c} />)}</ol>
        </section>
      ) : <p className="report__aside">没有找到需要留意的说法。</p>}
      {report.disclaimer ? <p className="report__foot">{report.disclaimer}</p> : null}
    </div>
  )
}
