import React, { useEffect, useRef, useState } from 'react'
import { buildCompare, checkCompare, createLinkJob, getCompare, getLinkJob, getRelated, linkFrameUrl, listSessions } from '../../api/client'
import { fmtClock } from '../../lib/format'
import Working from '../Working'
import CompareTable from './CompareTable'

const MAX_VIDEOS = 5
const POLL = 4000 // ms between looks at a recommended video being imported for comparison
const views = (n) => (n >= 10000 ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万` : String(n))
const bvid = (url) => url.replace(/\/$/, '').split('/').pop()
const LAST_KEY = (jobId) => `compare.last.${jobId}` // the videos last compared with this one
// Keep an in-flight comparison until its panel receives the outcome, even if the panel unmounts.
const comparisonRuns = new Map()

// Tutorials of the same task side by side (backend modules/tutorials/compare.py): one row per operation with
// each video's step for it, what differs, and which video suits whom. This video's times seek its
// timeline; another video's time opens that session at that second.
export default function CompareTab({ video, onSeek = null, onOpenSession = null, onBusy = null, sources, onImportLinks = null, activeId = video?.jobId }) {
  const jobId = video?.jobId
  const [sessions, setSessions] = useState(null)
  const [run, setRun] = useState(() => comparisonRuns.get(jobId) || null)
  const [picked, setPicked] = useState(() => run?.picked || [])
  const [includeBase, setIncludeBase] = useState(() => run?.includeBase ?? true)
  const maxOthers = MAX_VIDEOS - Number(includeBase)
  const selectedCount = picked.length + Number(includeBase)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [checkState, setCheckState] = useState(null)
  const startedHere = useRef(false)
  const busy = Boolean(run)
  const [related, setRelated] = useState(null)
  const base = sources?.find((source) => source.id === jobId)
  const attached = (sources || []).filter((source) => source.id && source.id !== jobId && source.kind !== 'images')
  const choices = [...attached, ...(sessions || []).filter((item) => !attached.some((source) => source.id === item.id))]
  const [importing, setImporting] = useState(null) // { url, title, id } being parsed in the background

  const refresh = (signal) => listSessions({ signal })
    .then((list) => { const others = list.filter((s) => s.id !== jobId && s.kind !== 'images'); setSessions(others); return others })

  useEffect(() => {
    if (!jobId) return undefined
    const ctrl = new AbortController()
    refresh(ctrl.signal).catch((err) => { if (err.name !== 'AbortError') setError(err.message) })
    getRelated(jobId, { signal: ctrl.signal }).then(setRelated).catch(() => {})
    let last = []
    try {
      last = JSON.parse(localStorage.getItem(LAST_KEY(jobId)) || '[]')
    } catch {
      last = []
    }
    const savedIds = Array.isArray(last) ? [jobId, ...last] : last?.ids || []
    if (!comparisonRuns.has(jobId) && savedIds.length >= 2) {
      getCompare(savedIds, { signal: ctrl.signal })
        .then((saved) => {
          if (!ctrl.signal.aborted && !startedHere.current && ['done', 'empty'].includes(saved.status)) {
            setResult(saved)
            setIncludeBase(savedIds.includes(jobId))
            setPicked(savedIds.filter((id) => id !== jobId))
          }
        })
        .catch(() => {})
    }
    return () => ctrl.abort()
  }, [jobId])

  useEffect(() => {
    if (!run) return undefined
    let subscribed = true
    run.completion.then(({ result: compared, error: failure }) => {
      if (!subscribed) return
      if (comparisonRuns.get(jobId) === run) comparisonRuns.delete(jobId)
      setResult(compared)
      setError(failure)
      setRun(null)
    })
    return () => { subscribed = false }
  }, [jobId, run])

  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length < maxOthers ? [...p, id] : p))
  const start = () => {
    if (!jobId || selectedCount < 2) return
    startedHere.current = true
    setError('')
    setResult(null)
    const pending = comparisonRuns.get(jobId)
    if (pending) {
      setPicked(pending.picked)
      setIncludeBase(pending.includeBase)
      setRun(pending)
      return
    }
    const ids = includeBase ? [jobId, ...picked] : picked
    const completion = buildCompare(ids).then((compared) => {
      try {
        localStorage.setItem(LAST_KEY(jobId), JSON.stringify({ ids }))
      } catch {
        // private mode: the table still shows for this visit
      }
      return { result: compared, error: '' }
    }, (err) => ({ result: null, error: err.message }))
    const next = { picked, includeBase, completion }
    comparisonRuns.set(jobId, next)
    setRun(next)
  }
  // A recommended video: import it here without leaving this one, then tick it once its speech is read.
  useEffect(() => {
    if (!importing?.id) return undefined
    let stop = false
    const look = async () => {
      try {
        const job = await getLinkJob(importing.id)
        if (!job.running && !['pending', 'running'].includes(job.transcript?.status) && !stop) {
          setPicked((p) => (p.includes(importing.id) || p.length >= maxOthers ? p : [...p, importing.id]))
          setRelated((r) => r && { ...r, items: r.items.map((it) => (it.url === importing.url ? { ...it, imported: true } : it)) })
          setImporting(null)
          return
        }
      } catch {
        // try again on the next look
      }
      if (!stop) timer = setTimeout(look, POLL)
    }
    let timer = setTimeout(look, POLL)
    return () => { stop = true; clearTimeout(timer) }
  }, [importing?.id, maxOthers]) // eslint-disable-line react-hooks/exhaustive-deps

  const importRelated = async (it) => {
    setError('')
    setImporting({ url: it.url, title: it.title, id: null })
    try {
      const ids = onImportLinks?.([it.url])
      const [id] = ids ? await ids : [(await createLinkJob(it.url)).job_id]
      if (!id) throw new Error('导入未完成，请查看会话里的解析进度')
      if (!ids) await refresh()
      setImporting({ url: it.url, title: it.title, id })
    } catch (err) {
      setImporting(null)
      setError(err.message)
    }
  }
  const tickImported = (it) => {
    const s = choices.find((x) => x.video_id === bvid(it.url) || x.url && bvid(x.url) === bvid(it.url))
    if (s) setPicked((p) => (p.includes(s.id) || p.length >= maxOthers ? p : [...p, s.id]))
  }

  const selectedUrls = (() => {
    const urls = []
    if (includeBase) {
      const baseUrl = base?.url || video?.url
      if (baseUrl && /^https?:\/\//i.test(baseUrl)) urls.push(baseUrl)
    }
    for (const id of picked) {
      const item = choices.find((x) => x.id === id)
      if (item?.url && /^https?:\/\//i.test(item.url)) urls.push(item.url)
    }
    return [...new Set(urls)]
  })()

  const runCompareCheck = async () => {
    if (selectedUrls.length < 2) return
    setCheckState({ busy: true, data: null, error: '' })
    try {
      const data = await checkCompare(selectedUrls)
      setCheckState({ busy: false, data, error: '' })
    } catch (err) {
      setCheckState({ busy: false, data: null, error: err.message || '主题预检失败' })
    }
  }

  useEffect(() => { setCheckState(null) }, [picked, includeBase, jobId])
  useEffect(() => { onBusy?.(busy || Boolean(importing)) }, [busy, importing]) // eslint-disable-line react-hooks/exhaustive-deps
  const jump = (v, cell) => (v.id === activeId ? onSeek?.(cell.time) : onOpenSession?.(v.id, cell.time))
  const compareError = error || (result?.status === 'empty' ? result.message : '')

  if (!jobId) return <p className="bench__note muted">导入视频后可以和别的教程对照。</p>
  return (
    <div className="compare-tab">
      {result?.status === 'done' ? (
        <>
          <header className="steps-tab__head">
            <span className="eyebrow">教程对照</span>
            <button type="button" className="link-btn" onClick={() => setResult(null)}>换一组</button>
          </header>
          <CompareTable result={result} currentId={activeId} onJump={jump} />
        </>
      ) : (
        <div className="compare-tab__pick">
          <h3>和别的教程对照</h3>
          <p className="body-sm muted">选 2 到 {MAX_VIDEOS} 个讲同一件事的教程：按操作对齐每一步，写出谁讲了、谁跳过了，哪个更适合你。没整理步骤的会先整理。</p>
          {sessions === null && !attached.length ? <p className="caption muted">读取会话…</p> : !choices.length ? (
            <p className="caption muted">还没有别的视频。先导入另一个讲同样操作的教程。</p>
          ) : (
            <ul className="compare-tab__list">
              {base && attached.length ? (
                <li>
                  <label className="compare-pick">
                    <input type="checkbox" checked={includeBase} onChange={() => setIncludeBase((value) => !value)}
                      disabled={busy || (!includeBase && picked.length >= MAX_VIDEOS)} />
                    <span className="compare-cell__blank" />
                    <span className="compare-pick__title">{base.title}</span>
                  </label>
                </li>
              ) : null}
              {choices.map((s) => (
                <li key={s.id}>
                  <label className="compare-pick">
                    <input type="checkbox" checked={picked.includes(s.id)} onChange={() => toggle(s.id)}
                      disabled={busy || (!picked.includes(s.id) && (picked.length >= maxOthers || ['reading', 'failed'].includes(s.status)))} />
                    {s.cover_index != null ? <img src={linkFrameUrl(s.id, s.cover_index)} alt="" loading="lazy" /> : <span className="compare-cell__blank" />}
                    <span className="compare-pick__title">{s.title}{s.status === 'reading' ? ' · 解析中' : ''}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {related?.status === 'done' && related.items.length ? (
            <section className="related">
              <h4>B 站相关教程</h4>
              <p className="caption muted">B 站在这个视频旁边推荐的，按和标题的相近程度排。导入后会自动勾上。</p>
              {importing ? <Working label={`正在解析：${importing.title.slice(0, 24)}`} hint="抓关键帧、转写语音，几分钟内好；好了会自动勾上，不用一直等在这里。" /> : null}
              <ul className="related__list">
                {related.items.map((it) => (
                  <li key={it.url} className="related__item">
                    <a href={it.url} target="_blank" rel="noopener noreferrer" className="related__cover" title="在 B 站打开">
                      {it.cover ? <img src={`${it.cover}@160w_90h_1c.webp`} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <span className="compare-cell__blank" />}
                    </a>
                    <span className="related__body">
                      <span className="related__title">{it.title}</span>
                      <span className="caption muted">{it.author} · {fmtClock(it.duration)} · {views(it.views)} 播放</span>
                    </span>
                    {it.imported
                      ? <button type="button" className="btn btn--ghost btn--sm" onClick={() => tickImported(it)}>已导入，勾上</button>
                      : <button type="button" className="btn btn--ghost btn--sm" onClick={() => importRelated(it)} disabled={Boolean(importing)}>导入</button>}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {busy ? <Working label="正在对照这几个教程" hint="没整理步骤的先整理，再把同一个操作对成一行。一般半分钟到一分钟。" /> : null}
          {checkState?.data ? (
            <div className="compare-check" role="status" style={{ padding: '0.65rem 0.8rem', borderRadius: '8px', border: '1px solid var(--border-default)', marginBottom: '0.75rem', fontSize: 'var(--fs-body-sm)' }}>
              <strong>
                {checkState.data.same === true ? `主题一致：${checkState.data.topic || '讲的是同一任务'}`
                  : checkState.data.same === false ? '提示：这几个教程可能不是同一个主题'
                    : '暂无法确定主题是否一致'}
              </strong>
              {checkState.data.message ? <p className="caption muted" style={{ margin: '0.25rem 0 0' }}>{checkState.data.message}</p> : null}
              {Array.isArray(checkState.data.items) && checkState.data.items.length ? (
                <ul style={{ margin: '0.4rem 0 0', paddingLeft: '1.1rem' }}>
                  {checkState.data.items.map((it) => (
                    <li key={it.url} className="caption muted">{it.title || it.url}：{it.about || it.error || '已读取'}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : checkState?.error ? (
            <p className="caption muted" role="alert">{checkState.error}</p>
          ) : null}
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="button" className="btn btn--dark" onClick={start} disabled={busy || selectedCount < 2}>
              {busy ? '对照中…（可能要半分钟）' : selectedCount >= 2 ? `对照这 ${selectedCount} 个教程` : includeBase ? '先选一个教程' : '先选两个教程'}
            </button>
            {selectedUrls.length >= 2 ? (
              <button type="button" className="btn btn--ghost" onClick={runCompareCheck} disabled={busy || checkState?.busy}>
                {checkState?.busy ? '预检主题中…' : '预检主题一致性'}
              </button>
            ) : null}
          </div>
          <p className="caption muted">算一次提问。</p>
        </div>
      )}
      {compareError ? <p className="bench__error" role="alert">{compareError}</p> : null}
    </div>
  )
}
