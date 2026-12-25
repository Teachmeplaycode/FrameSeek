import React, { useLayoutEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import ThoughtLine from './react-bits/ThoughtLine'
import StepDetail, { ViewFrames } from './StepDetail'
import DotSpinner from './DotSpinner'
import ReadMap from './ReadMap'
import { IconAlert, IconBook, IconChat, IconCheck, IconChevron, IconClock, IconCompass, IconEye, IconGlobe, IconSparkle, IconStop, IconText, IconWave, Icon } from './Icons'
import { RecordMetrics } from './ExecutionRecord'
import SwarmCoverage from './SwarmCoverage'
import { actionState, visibleAction } from '../lib/executionRecord'
import { isVisibleStep, SKILL_GLYPHS, SKILL_NAMES, stepKind } from '../lib/steps'
import { fetchedFrames } from '../lib/monitor'
import { prefersReducedMotion } from '../lib/motion'

const KIND_ICON = { look: IconEye, speech: IconWave, text: IconText, web: IconGlobe, paper: IconBook, audience: IconChat, skill: IconSparkle, wait: IconClock, think: IconCompass }

// One row per step: its kind (an icon), what was done, to what, outcome. A click opens its detail.
function StepRow({ call, onSeek }) {
  const [open, setOpen] = useState(false)
  const bodyRef = useRef(null)
  const first = useRef(true)
  const { verb, target, meta } = visibleAction(call)
  const state = actionState(call)
  const canOpen = call.status !== 'running'

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    if (first.current || prefersReducedMotion()) {
      first.current = false
      gsap.set(el, { height: open ? 'auto' : 0, display: open ? 'block' : 'none' })
      return
    }
    if (open) {
      gsap.set(el, { display: 'block' })
      gsap.fromTo(el, { height: 0, opacity: 0 }, { height: 'auto', opacity: 1, duration: 0.24, ease: 'power2.out' })
    } else {
      gsap.to(el, { height: 0, opacity: 0, duration: 0.18, ease: 'power2.in', onComplete: () => gsap.set(el, { display: 'none' }) })
    }
  }, [open])

  return (
    <div className="step" data-status={call.status}>
      <button type="button" className="step__row" onClick={() => canOpen && setOpen((v) => !v)} aria-expanded={canOpen ? open : undefined}>
        <span className="step__mark" data-kind={stepKind(call)} aria-hidden="true">
          {call.status === 'running' ? <DotSpinner />
            : call.status === 'error' ? <IconAlert />
              : call.status === 'stopped' ? <IconStop /> : React.createElement(KIND_ICON[stepKind(call)])}
        </span>
        <span className="step__verb">{verb}</span>
        {target ? <span className="step__target">{target}</span> : null}
        <span className="step__meta mono-sm">{(state === '完成' || state === '进行中') && meta ? meta : state}</span>
        {canOpen ? <span className={`step__chevron ${open ? 'is-open' : ''}`}><IconChevron /></span> : null}
      </button>
      <div ref={bodyRef} className="step__body">{open ? <StepDetail call={call} onSeek={onSeek} /> : null}</div>
    </div>
  )
}

const LATEST_FRAMES = 5

// The frames the agent has just fetched, newest last, each with its time.
function latestFrames(calls) {
  const latest = fetchedFrames(calls).slice(-LATEST_FRAMES)
  return latest.length ? { frames: latest.map(([src]) => src), secs: latest.map(([, time]) => time) } : null
}

/**
 * Consecutive tool calls of an answer. While working it is an ink panel: the current step, the places
 * of the video read so far (ReadMap), the steps and the frames just fetched. When done it settles into
 * one line, "执行了 N 步 · 12.3s", that opens again on a click.
 * working: this group is the latest part of a running answer. progress: the run's current step label.
 * before: the answer's earlier steps, so the map keeps what they read. duration: of the video, if any.
 */
export default function StepGroup({ part, working, progress, onSeek, duration = null, before = [], record = null }) {
  const calls = part.calls.filter((c) => isVisibleStep(c) && stepKind(c) !== 'skill') // skills have their own block (SkillBlock)
  const current = [...calls].reverse().find((c) => c.status === 'running')
  const failed = calls.filter((c) => c.status === 'error').length
  const live = current ? `${visibleAction(current).verb}…` : `${progress || '思考中'}…`
  const elapsed = part.from != null && part.to != null ? Math.max(0, part.to - part.from) : undefined
  const latest = working ? latestFrames(calls) : null
  return (
    <>
      <SwarmCoverage calls={calls} onSeek={onSeek} working={working} />
      <ThoughtLine
        className="step-group"
        working={working}
        label={live}
        doneLabel={`执行记录 · 执行了 ${record?.toolCalls ?? calls.length} 步${failed ? ` · ${failed} 步失败` : ''}`}
        glyph={working ? <DotSpinner /> : failed ? <IconAlert /> : <IconCheck />}
        inset={duration ? <ReadMap calls={[...before, ...calls]} duration={duration} /> : null}
        steps={[
          ...calls.map((c) => <StepRow key={c.id} call={c} onSeek={onSeek} />),
          ...(record ? [<RecordMetrics key="receipt" record={record} />] : []),
          ...(latest ? [<ViewFrames key="latest" d={latest} onSeek={onSeek} />] : []),
        ]}
        elapsed={working ? undefined : elapsed}
        showTimer={working || elapsed != null}
        fontSize={12}
        color="var(--text-secondary)"
        defaultOpen={working}
      />
    </>
  )
}

/** A skill the answer ran (科普核查, 反诈识别…) as its own block, not a row in the fold: you see that a skill
 *  ran, what it is doing while it runs, and its outcome; the full report follows the answer (SkillReports). */
export function SkillBlock({ call, progress }) {
  const { target, meta } = visibleAction(call)
  const running = call.status === 'running'
  return (
    <div className="skill-block ink" data-status={call.status}>
      <span className="skill-block__icon" aria-hidden="true"><Icon name={SKILL_GLYPHS[call.tool] || 'sparkle'} /></span>
      <span className="skill-block__body">
        <span className="skill-block__head">
          <span className="skill-block__tag mono-sm">技能</span>
          <strong>{SKILL_NAMES[call.tool] || '技能操作'}</strong>
          <span className="skill-block__target">{target}</span>
        </span>
        <span className="skill-block__status mono-sm">
          {running ? <><DotSpinner />{progress || '运行中'}…</> : actionState(call) === '完成' ? meta : actionState(call)}
        </span>
      </span>
    </div>
  )
}
