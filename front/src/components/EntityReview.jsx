import React, { useEffect, useRef, useState } from 'react'
import { editTranscriptEntities } from '../api/client'
import { TRANSCRIPT_EDIT } from '../lib/transcriptStream'
import { SEEK_TITLE, useEvidence } from '../lib/evidence'
import { fmtClock } from '../lib/format'
import '../styles/entity-review.css'

const labels = { pending: '待确认', auto: '已自动修订', accepted: '已确认', rejected: '已拒绝', undone: '已撤销' }
const applied = item => ['auto', 'accepted'].includes(item.status)
const englishTerm = /^[A-Za-z][A-Za-z0-9 ._+#'&/-]{0,30}[A-Za-z0-9+#]$/
const termsOf = value => [...new Set(value.split(/[,，、;；\n]+/).flatMap(part => {
  const term = part.trim()
  return englishTerm.test(term) ? [term] : term.split(/\s+/).filter(Boolean)
}))]

function LinkTime({ seconds, onSeek }) {
  const { state } = useEvidence()
  if (!Number.isFinite(seconds)) return null
  if (state === 'none' || !onSeek) return <span>{fmtClock(seconds)}</span>
  return <button type="button" className="tx__time" title={SEEK_TITLE[state]}
    onClick={() => onSeek(seconds)}>{fmtClock(seconds)}</button>
}

function Basis({ evidence, onSeek }) {
  const repeats = evidence.filter(e => e.source === 'repeat')
  return <div className="entity-review__basis">
    {evidence.some(e => e.source === 'glossary') && <p>本片词表</p>}
    {evidence.filter(e => e.source === 'screen').map((e, i) =>
      <p key={i}>画面文字 <LinkTime seconds={e.start} onSeek={onSeek} /> {e.text}</p>)}
    {!!repeats.length && <p>其他转写片段 {repeats.map(e =>
      <LinkTime key={e.start} seconds={e.start} onSeek={onSeek} />)}</p>}
  </div>
}

export default function EntityReview({ jobId, data, onSeek, reload }) {
  const review = data.entity_review
  const revision = review?.revision ?? 0
  const items = review?.items || []
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [limit, setLimit] = useState(12)
  const running = useRef(null)
  const pending = items.filter(item => item.status === 'pending').length
  const value = draft ?? (review?.terms || []).join('、')
  useEffect(() => () => running.current?.abort(), [])

  const submit = async (action, item) => {
    if (running.current) return
    const terms = termsOf(value)
    if (action === 'scan' && (terms.length > 64 || terms.some(t => !/^[\u3400-\u9fff]{2,12}$/.test(t) && !englishTerm.test(t)))) {
      setError('请用逗号分隔，每项 2–12 个汉字或 2–32 个字符的英文名称，最多 64 项。')
      return
    }
    const controller = new AbortController()
    running.current = controller
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const detail = await editTranscriptEntities(jobId, { revision, action,
        ...(action === 'scan' ? { terms } : { id: item.id }) }, controller.signal)
      if (controller.signal.aborted || detail.jobId !== jobId) return
      window.dispatchEvent(new CustomEvent(TRANSCRIPT_EDIT, { detail }))
      if (action === 'scan') setDraft(current => current === draft ? null : current)
      const result = detail.entity_review.items
      const status = result.find(choice => choice.id === item?.id)?.status
      setNotice(action === 'scan' ? (result.length ? '已按最新材料检查。' : '当前材料中没有找到有依据的候选。') :
        labels[status] + '这条修订。')
      if (detail.index_pending) setError('修订已保存，章节索引尚未更新。')
    } catch (err) {
      if (controller.signal.aborted) return
      if (err.status === 409) reload()
      setError(err.message)
    } finally {
      running.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <details className="entity-review">
    <summary>人名与术语校正{pending ? ' · ' + pending + ' 条待确认' : ''}</summary>
    {review?.damaged && <p role="alert">部分校正记录无法读取，自动校正已暂停。请核对原句和词表后重新检查。</p>}
    {review?.truncated && <p role="status">还有候选未列出。处理当前候选后可再次检查，每次最多列出 256 条新候选。</p>}
    <p>词表仅用于本片的本地核对。对照画面文字和重复用词后再确认，原始转写会保留。</p>
    <label>本片词表
      <input value={value} onChange={event => setDraft(event.target.value)} placeholder="输入人名或术语，逗号分隔" maxLength={2111} />
    </label>
    <button type="button" className="link-btn" disabled={busy} onClick={() => submit('scan')}>保存词表并检查</button>
    {busy && <p role="status">正在核对原片材料…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {items.length > 0 && <ol className="entity-review__items" aria-label="校正记录">
      {items.slice(0, limit).map(item => <li key={item.id}>
        <div className="entity-review__row">
          <LinkTime seconds={item.start} onSeek={onSeek} />
          <strong>{item.from} → {item.to}</strong>
          <span>{labels[item.status]} · v{item.revision}</span>
        </div>
        <p>{applied(item) ? '修订后' : '候选句'}　{item.preview}</p>
        {item.conflict && <p>依据有冲突，请回看原片。</p>}
        <Basis evidence={item.evidence} onSeek={onSeek} />
        {item.inactive ? <p>重试后原句已有变化，保留上次选择供对照。</p> : <div className="entity-review__row">
          {applied(item) ? <button type="button" className="link-btn" disabled={busy} onClick={() => submit('undo', item)}>撤销修订</button>
            : <button type="button" className="link-btn" disabled={busy} onClick={() => submit('accept', item)}>确认修订</button>}
          {item.status === 'pending' && <button type="button" className="link-btn" disabled={busy} onClick={() => submit('reject', item)}>拒绝</button>}
        </div>}
      </li>)}
    </ol>}
    {items.length > limit && <button type="button" className="link-btn" onClick={() => setLimit(n => n + 12)}>
      更多记录（剩余 {items.length - limit} 条）
    </button>}
  </details>
}
