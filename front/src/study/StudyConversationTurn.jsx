import React, { useId, useState } from 'react'
import { Icon } from '../components/Icons'
import MathText from '../components/MathText'
import { linkFrameUrl } from '../api/client'
import { fmtClock } from '../lib/format'
import { IconChevron, IconLink } from '../components/Icons'
import { TYPE_NAMES } from './questionTypes'

const STATES = { running: ['执行中', '[>]'], done: ['完成', '[x]'], error: ['失败', '[!]'], stopped: ['已停止', '[-]'] }

/** What the agent does, as a log on ink; `progress` is what goes on between two steps. */
function StudySteps({ steps, active, failed, progress }) {
  const [manualOpen, setManualOpen] = useState(null)
  const listId = useId()
  const open = steps.length > 0 && (manualOpen ?? (active || failed))
  const running = steps.find((step) => step.status === 'running')
  return (
    <div className="study-steps ink" data-open={open || active || undefined}>
      {steps.length ? (
        <button type="button" className="study-steps__toggle" aria-expanded={open} aria-controls={listId}
          onClick={() => setManualOpen(!open)}>
          <span>工具步骤</span><span className="study-steps__count">{steps.length}</span><IconChevron size={13} />
        </button>
      ) : null}
      <ol id={listId} className="study-steps__list" hidden={!open}>
        {steps.map((step) => (
          <li key={step.id} className="study-steps__step" data-state={step.status}>
            <span className="study-steps__mark" role="img" aria-label={STATES[step.status][0]}>{STATES[step.status][1]}</span>
            <div>
              <span>{step.status === 'running' ? step.label : step.label.replace(/^正在/, '')}</span>
              {step.detail && step.detail !== step.label ? <p>{step.detail}</p> : null}
            </div>
          </li>
        ))}
      </ol>
      {progress && !(open && running) ? <p className="study-chat__status study-steps__step" data-state="running" role="status"><span className="study-steps__mark" aria-hidden="true">[&gt;]</span>{running?.label || progress}</p> : null}
    </div>
  )
}

function StudyObservations({ observations }) {
  if (!observations.length) return null
  return (
    <ul className="study-observations" aria-label="阶段发现" aria-live="polite" aria-relevant="additions">
      {observations.map(({ id, text, frame }) => (
        <li key={id}>
          {frame ? (
            <figure>
              <img src={linkFrameUrl(frame.jobId, frame.index)} alt={`视频取帧 ${fmtClock(frame.time)}`} />
              <figcaption>{fmtClock(frame.time)}</figcaption>
            </figure>
          ) : null}
          <p><MathText text={text} /></p>
        </li>
      ))}
    </ul>
  )
}

function resultLabel(turn) {
  if (turn.result) {
    const { count, revised, imported, bankVersion } = turn.result
    const ver = bankVersion > 1 ? `v${bankVersion} · ` : ''
    if (revised) return `${ver}已调整题库 · 共 ${count} 道题`
    return `${ver}${imported ? '已整理' : '已生成'} ${count} 道题`
  }
  if (turn.documentStatus === 'complete') return `已整理 ${turn.documentCount} 道题`
  if (turn.documentStatus === 'failed') return '文档检查未完成'
  return '正在检查和修复题库'
}

/** The question set that came of a request: what is in it, and the way in. */
function StudyResult({ turn, busy, onOpenBank, onPracticeBank }) {
  const { result, documentId, documentStatus } = turn
  const bankId = documentId || result?.id
  const pending = documentId && documentStatus !== 'complete'
  const ready = Boolean(onPracticeBank && !pending && (result?.count > 0 || turn.documentCount > 0))
  const { outline = [], count = 0, picturedCount, verificationSummary: checks, warnings } = result || {}
  const checked = checks ? [[checks.verified, '已验证'], [checks.autoFixed, '已自动修正'], [checks.needsReview, '待确认'], [checks.basicChecked, '基础检查']]
    .filter(([n]) => n > 0).map(([n, label]) => `${label} ${n}`).join(' · ') : ''
  return (
    <div className="study-chat__result term ink">
      <div className="term__head"><span className="term__name">{result?.title || '题库'}</span></div>
      <div className="study-chat__bank">
        <strong>{resultLabel(turn)}</strong>
        {outline.length ? (
          <ol className="study-chat__outline">
            {outline.map(({ type, stem }, i) => <li key={i}><span>{TYPE_NAMES[type] || '题目'}</span><span><MathText text={stem} /></span></li>)}
          </ol>
        ) : null}
        {outline.length && count > outline.length ? <small>还有 {count - outline.length} 道</small> : null}
        {picturedCount > 0 ? <small>{picturedCount} 道含题图</small> : null}
        {checked ? <small className="study-chat__verify-summary">{checked}</small> : null}
        {warnings?.length ? <small className="term__help">{warnings.join(' ')}</small> : null}
        {turn.syncNote ? <small className="term__help" role="status">{turn.syncNote}</small> : null}
      </div>
      <div className="term__foot">
        <button className={ready ? 'study-chat__open' : 'term__run'} type="button" disabled={busy} onClick={() => onOpenBank(bankId, result?.bankVersion)}>
          <span>{pending ? '查看处理进度' : '打开题库'}</span>{ready ? null : <span aria-hidden="true">→</span>}
        </button>
        {ready ? (
          <button className="term__run" type="button" disabled={busy} onClick={() => onPracticeBank(bankId, result?.variantQuestionId)}>
            <span>直接开练</span><span aria-hidden="true">→</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}

export default function StudyConversationTurn({ turn, busy, progress, onOpenBank, onPracticeBank }) {
  const { result, documentId, error, stopped, summary, steps = [], observations = [] } = turn
  const bankId = documentId || result?.id
  return (
    <article className="study-chat__turn">
      <div className="study-chat__user">
        <p><MathText text={turn.message} /></p>
        {turn.label ? <small><IconLink size={13} />{turn.label}</small> : null}
      </div>
      {bankId || steps.length > 0 || observations.length > 0 || summary || progress || error || stopped ? (
        <div className="study-chat__reply" data-active={Boolean(progress) || undefined}>
          <Icon name="teach" className="study-chat__signature" />
          <div className="study-chat__reply-body">
            {steps.length > 0 || progress ? <StudySteps steps={steps} active={Boolean(progress)} failed={Boolean(error)} progress={progress} /> : null}
            <StudyObservations observations={observations} />
            {summary ? <p className="study-chat__observation"><MathText text={summary} /></p> : null}
            {error ? <p className="study-chat__error" role="alert">{error}</p> : stopped ? <p className="study-chat__status">已停止本轮任务</p> : null}
            {bankId ? <StudyResult turn={turn} busy={busy} onOpenBank={onOpenBank} onPracticeBank={onPracticeBank} /> : null}
          </div>
        </div>
      ) : null}
    </article>
  )
}
