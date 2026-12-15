import React, { useEffect, useState } from 'react'
import { buildStepsReview, getStepsReview } from '../../api/client'
import { fmtClock } from '../../lib/format'

// The step cards' self-check (backend modules/tutorials/steps_review.py): could someone do the whole tutorial from
// the cards alone? 检查一遍 asks once (counts as a question) and lists what the cards leave out — a step
// shown but not carded (漏步), two in the wrong order (顺序), a value the video uses but the card omits
// (缺参数) — each with the second to look at. When the cards are made again the old check says it's stale.
const KIND = { missing: '漏步', order: '顺序', param: '缺参数' }

const where = (x) => (x.kind === 'missing' ? (x.step ? `第 ${x.step} 步之后` : '最前面') : `第 ${x.step} 步`)

export default function StepsReview({ jobId, steps, onSeek = null, review: given = null }) {
  const [review, setReview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cards = steps.map((s) => `${s.n}|${s.time}|${s.action}`).join('\n') // re-read when the cards change

  useEffect(() => {
    if (!jobId || given) return undefined // the automatic run hands its check down (StepsTab)
    const ctrl = new AbortController()
    getStepsReview(jobId, { signal: ctrl.signal }).then(setReview).catch(() => {})
    return () => ctrl.abort()
  }, [jobId, cards, given])
  useEffect(() => { if (given) setReview(given) }, [given])

  const check = async () => {
    setBusy(true)
    setError('')
    try {
      setReview(await buildStepsReview(jobId))
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const status = review?.status
  const issues = status === 'done' ? review.issues || [] : []
  const running = busy || status === 'running'
  const label = running ? '正在检查…' : status === 'done' || status === 'empty' ? '重新检查' : '检查一遍'
  const note = status === 'stale' ? '步骤卡重新整理过，再检查一遍'
    : status === 'done' || status === 'empty' ? review.message
      : '只看步骤卡能不能从头做到尾：查漏步、顺序和缺的参数。'
  return (
    <div className="steps-review" data-status={status || 'none'}>
      <div className="steps-review__bar">
        <span className={`caption ${issues.length ? 'steps-review__found' : 'muted'}`}>{note}</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={check} disabled={running}>{label}</button>
      </div>
      {issues.length ? (
        <details className="steps-review__list" open={issues.length <= 3 || undefined}> {/* a long list starts folded: the cards come first */}
          <summary>逐条看</summary>
          <ul>
            {issues.map((x) => (
              <li key={`${x.kind}-${x.step}-${x.time}`} data-kind={x.kind}>
                <span className="steps-review__kind mono-sm">{KIND[x.kind]}</span>
                <span className="steps-review__body">
                  <span>{where(x)}：{x.note}</span>
                  <button type="button" className="link-btn" onClick={() => onSeek?.(x.time)}>{fmtClock(x.time)}</button>
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {error ? <p className="bench__error">{error}</p> : null}
    </div>
  )
}
