import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import gsap from 'gsap'
import { IconClose, IconLink } from './Icons'
import { prefersReducedMotion } from '../lib/motion'
import { streamFactCheck, getFactCheck } from '../api/factcheck'
import '../styles/terminal.css'
import '../styles/reports.css'

const VERDICT = {
  correct: { label: '正确', tone: 'ok' },
  partial: { label: '部分正确', tone: 'warn' },
  wrong: { label: '错误', tone: 'bad' },
  unverifiable: { label: '无法核实', tone: 'off' },
}
const verdictOf = (claim) => VERDICT[claim.verdict] || VERDICT.unverifiable

const RISK_LABEL = { high: '高风险', medium: '中风险', low: '低风险' }
// The search engine's site authority (DeepSeek search, 0–4) for sources outside the whitelist.
const AUTHORITY = { 3: '较可信网站', 2: '普通网页', 1: '可信度低', 0: '可信度很低' }

function Source({ src }) {
  const about = src.trusted
    ? [src.name || '权威来源', src.kind].filter(Boolean).join(' · ')
    : [src.name, AUTHORITY[src.authority] || '普通网页'].filter(Boolean).join(' · ')
  return (
    <li className="report__source">
      <a href={src.url} target="_blank" rel="noopener noreferrer" title="在新标签页打开出处">{src.title}<IconLink size={12} /></a>
      <span data-trusted={src.trusted || undefined} title={src.authority != null ? `搜索引擎评定的站点权威度 ${src.authority}/4` : undefined}>{about}</span>
      {src.snippet ? <blockquote>{src.snippet}</blockquote> : null}
    </li>
  )
}

// What was said, with the exaggerated words marked where they stand.
function Said({ text, terms }) {
  const found = terms.filter((t) => t && text.includes(t))
  if (!found.length) return <>「{text}」</>
  const parts = text.split(new RegExp(`(${found.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`))
  return <>「{parts.map((part, i) => (found.includes(part) ? <mark key={i}>{part}</mark> : part))}」</>
}

function Claim({ claim, onSeek }) {
  const verdict = verdictOf(claim)
  const exaggeration = claim.exaggeration?.detected ? claim.exaggeration : null
  const said = claim.original_text || claim.claim
  return (
    <li id={`claim-${claim.id}`} data-row>
      <header className="report__entry-head" data-tone={verdict.tone}>
        <span className="report__mark">{verdict.label}</span>
        <span>{RISK_LABEL[claim.risk] || '中风险'}</span>
        <span>{claim.evidence?.source === 'screentext' ? '画面文字' : '语音转写'}</span>
        <button type="button" className="report__time" onClick={() => onSeek?.(claim.timestamp.start)}>{claim.timestamp.label}</button>
      </header>
      <p className="report__said"><Said text={said} terms={exaggeration?.terms || []} /></p>
      {claim.claim && claim.claim !== said ? <p className="report__aside"><b>命题</b>{claim.claim}</p> : null}
      {claim.reason ? <p>{claim.reason}</p> : null}
      {exaggeration ? <p className="report__aside"><b>夸大用语</b>{exaggeration.terms.join('、')}{exaggeration.note ? `（${exaggeration.note}）` : ''}</p> : null}
      {claim.sources.length > 0 ? (
        <details className="report__sources" open>
          <summary>出处 {claim.sources.length} 条{claim.sources.some((s) => s.trusted) ? '，含权威来源' : ''}</summary>
          <ol>{claim.sources.map((s, i) => <Source key={s.url || i} src={s} />)}</ol>
        </details>
      ) : <p className="report__aside">未找到可参考的来源。</p>}
    </li>
  )
}

function Summary({ summary, claims }) {
  const figures = Object.entries(VERDICT).map(([key, v]) => [v.label, summary[key] || 0])
  figures.push(['夸大用语', summary.exaggerations || 0], ['权威来源', summary.trusted_sources || 0])
  return (
    <>
      {claims.length > 1 ? (
        <div className="report__cells" data-row>
          {claims.map((c, i) => (
            <button key={c.id} type="button" data-tone={verdictOf(c).tone} aria-label={`第 ${i + 1} 条说法：${verdictOf(c).label}`} title={c.original_text || c.claim}
              onClick={(e) => e.currentTarget.closest('.report').querySelector(`#claim-${CSS.escape(c.id)}`)?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' })} />
          ))}
        </div>
      ) : null}
      <dl className="report__figures" data-row>
        {figures.map(([label, n]) => <div key={label}><dt>{label}</dt><dd data-zero={n === 0 || undefined}>{n}</dd></div>)}
      </dl>
    </>
  )
}

function useEntrance(ref) {
  useEffect(() => {
    const el = ref.current
    if (!el || prefersReducedMotion()) return
    const ctx = gsap.context(() => {
      gsap.from(el.querySelectorAll('[data-row]'), { opacity: 0, y: 8, duration: 0.3, stagger: 0.04, ease: 'power2.out' })
    }, el)
    return () => ctx.revert()
  }, [])
}

// embedded: rendered inside the workbench sidebar (no overlay, no close button); `open` then means the
// tab is showing, and each time it shows the saved report is read again (unless a check is running).
// report: a finished report to show as it is (the 科普核查 skill's result in an answer); readOnly
// hides starting a new check.
export default function FactCheckReport({ jobId, video, onSeek, onClose, open = false, embedded = false, report: given = null, readOnly = false }) {
  const [report, setReport] = useState(given)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState({ count: 0, total: 0, verifying: '' })
  const ctrlRef = useRef(null)
  const shellRef = useRef(null)
  useEntrance(shellRef)

  const loadSaved = useCallback(async () => {
    try {
      const r = await getFactCheck(jobId)
      if (r) setReport(r)
    } catch { /* ignore */ }
  }, [jobId])

  const runningRef = useRef(false)
  useEffect(() => {
    if (open && jobId && !runningRef.current && !given) loadSaved()
  }, [open, jobId, loadSaved, given])

  useEffect(() => () => ctrlRef.current?.abort(), [])

  const start = useCallback(async ({ web, papers } = {}) => {
    ctrlRef.current?.abort()
    const ctrl = new AbortController()
    ctrlRef.current = ctrl
    setRunning(true)
    runningRef.current = true
    setError('')
    setProgress({ count: 0, total: 0, verifying: '' })
    setReport(null)
    try {
      const r = await streamFactCheck(jobId, {
        web, papers, signal: ctrl.signal,
        onEvent(ev) {
          if (ev.type === 'factcheck.claims_extracted') setProgress((p) => ({ ...p, total: ev.count }))
          if (ev.type === 'factcheck.claim.verifying') setProgress((p) => ({ ...p, verifying: ev.claim }))
          if (ev.type === 'factcheck.claim.done') setProgress((p) => ({ ...p, count: p.count + 1 }))
        },
      })
      if (!ctrl.signal.aborted) setReport(r)
    } catch (err) {
      if (err.name !== 'AbortError') setError(err.message || '核查失败')
    } finally {
      if (ctrlRef.current === ctrl) { setRunning(false); runningRef.current = false }
    }
  }, [jobId])

  const stop = useCallback(() => { ctrlRef.current?.abort(); setRunning(false); runningRef.current = false }, [])

  const sortedClaims = useMemo(() => {
    if (!report?.claims) return []
    return [...report.claims].sort((a, b) => {
      const ra = { high: 0, medium: 1, low: 2 }[a.risk] ?? 2
      const rb = { high: 0, medium: 1, low: 2 }[b.risk] ?? 2
      return ra - rb
    })
  }, [report])

  if (!open && !embedded) return null

  return (
    <div className="report" ref={shellRef} role="region" aria-label="科普核查报告">
      {readOnly ? null : (
        <header className="report__head">
          <div><h2>科普核查报告</h2><p>{video?.title || '视频'}</p></div>
          {running ? <button type="button" className="btn btn--ghost" onClick={stop}>停止</button>
            : <button type="button" className="btn btn--dark" onClick={() => start({})}>{report ? '重新核查' : '开始核查'}</button>}
          {embedded ? null : <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><IconClose size={16} /></button>}
        </header>
      )}
      {running ? (
        <div className="term ink" data-row>
          <ul className="term__log"><li data-state="now">
            {progress.total === 0 ? '正在抽取说法' : `核实 ${progress.count} / ${progress.total}`}{progress.verifying ? `：${progress.verifying}` : ''}
          </li></ul>
          <div className="term__bar" aria-hidden="true"><span style={progress.total ? { width: `${Math.round(progress.count / progress.total * 100)}%` } : undefined} /></div>
        </div>
      ) : null}
      {error ? <p className="field-error" role="alert">{error}</p> : null}
      {report ? (
        <>
          {report.summary ? <Summary summary={report.summary} claims={report.claims || []} /> : null}
          {sortedClaims.length ? <ol className="report__entries">{sortedClaims.map((c) => <Claim key={c.id} claim={c} onSeek={onSeek} />)}</ol>
            : <p className="report__aside">未发现可核实的事实性说法。</p>}
          {report.disclaimer ? <p className="report__foot">{report.disclaimer}</p> : null}
        </>
      ) : !running && !error && !readOnly ? (
        <p className="report__aside">从视频转写和画面文字中抽出可核实的说法，用权威来源逐一核实。每条结论给出正确、部分正确、错误或无法核实，附出处和夸大用语标注。</p>
      ) : null}
    </div>
  )
}
