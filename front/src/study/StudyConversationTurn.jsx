import React, { useId, useState } from 'react'
import { Icon } from '../components/Icons'
import MathText from '../components/MathText'
import { linkFrameUrl } from '../api/client'
import { fmtClock } from '../lib/format'
import { IconAlert, IconArrowRight, IconBook, IconCheck, IconChevron, IconLink, IconStop } from '../components/Icons'

const stateLabels = { running: '执行中', done: '完成', error: '失败', stopped: '已停止' }
const stateIcons = { done: IconCheck, error: IconAlert, stopped: IconStop }

function StudySteps({ steps, active, failed }) {
  const [manualOpen, setManualOpen] = useState(null)
  const listId = useId()
  const open = manualOpen ?? (active || failed)
  const running = steps.find((step) => step.status === 'running')
  return (
    <div className="study-steps">
      <button type="button" className="study-steps__toggle" aria-expanded={open} aria-controls={listId}
        onClick={() => setManualOpen(!open)}>
        <IconChevron size={13} /><span>工具步骤</span><span className="study-steps__count">{steps.length}</span>
      </button>
      {active && !open && running ? <span className="study-steps__current" role="status">{running.label}</span> : null}
      <ol id={listId} className="study-steps__list" hidden={!open}>
        {steps.map((step) => {
          const StatusIcon = stateIcons[step.status]
          return (
            <li key={step.id} className="study-steps__step" data-state={step.status}>
              <span className="study-steps__mark" role="img" aria-label={stateLabels[step.status]}>
                {StatusIcon ? <StatusIcon size={13} /> : <i aria-hidden="true" />}
              </span>
              <div>
                <span>{step.status === 'running' ? step.label : step.label.replace(/^正在/, '')}</span>
                {step.detail && step.detail !== step.label ? <p>{step.detail}</p> : null}
              </div>
            </li>
          )
        })}
      </ol>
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

export default function StudyConversationTurn({ turn, busy, progress, onOpenBank, onPracticeBank }) {
  const { result, documentId, documentStatus, error, stopped, summary, steps = [], observations = [] } = turn
  const bankId = documentId || result?.id
  const documentPending = documentId && documentStatus !== 'complete'
  const canStartDirectly = Boolean(onPracticeBank && bankId && !documentPending && (result?.count > 0 || turn.documentCount > 0))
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
            {steps.length > 0 && <StudySteps steps={steps} active={Boolean(progress)} failed={Boolean(error)} />}
            {progress && !steps.some((step) => step.status === 'running') ? <p className="study-chat__status" role="status">{progress}</p> : null}
            <StudyObservations observations={observations} />
            {summary ? <p className="study-chat__observation"><MathText text={summary} /></p> : null}
            {error ? <p className="study-chat__error" role="alert">{error}</p> : stopped ? <p className="study-chat__status">已停止本轮任务</p> : null}
            {bankId ? (
              <div className="study-chat__result">
                <strong>{resultLabel(turn)}</strong>
                <div className="study-chat__bank">
                  {result ? <span className="study-chat__bank-title"><IconBook size={17} /><span>{result.title}</span></span> : null}
                  <div className="study-chat__bank-actions">
                    {canStartDirectly ? (
                      <button className="study-chat__open study-chat__open--primary" type="button" disabled={busy} onClick={() => onPracticeBank(bankId, result?.variantQuestionId)}>
                        直接开练<IconArrowRight size={15} />
                      </button>
                    ) : null}
                    <button className="study-chat__open" type="button" disabled={busy} onClick={() => onOpenBank(bankId, result?.bankVersion)}>
                      {documentPending ? '查看处理进度' : '打开题库'}<IconArrowRight size={15} />
                    </button>
                  </div>
                </div>
                {result?.picturedCount > 0 ? <small>{result.picturedCount} 道含题图</small> : null}
                {result?.verificationSummary ? (
                  <small className="study-chat__verify-summary">
                    {[
                      result.verificationSummary.verified > 0 ? `已验证 ${result.verificationSummary.verified}` : '',
                      result.verificationSummary.autoFixed > 0 ? `已自动修正 ${result.verificationSummary.autoFixed}` : '',
                      result.verificationSummary.needsReview > 0 ? `待确认 ${result.verificationSummary.needsReview}` : '',
                      result.verificationSummary.basicChecked > 0 ? `基础检查 ${result.verificationSummary.basicChecked}` : '',
                    ].filter(Boolean).join(' · ')}
                  </small>
                ) : null}
                {result?.warnings?.length ? <small>{result.warnings.join(' ')}</small> : null}
                {turn.syncNote ? <small role="status">{turn.syncNote}</small> : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </article>
  )
}
