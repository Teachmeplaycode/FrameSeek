import React, { useEffect, useRef, useState } from 'react'
import { buildStepComments, buildSteps, getStepComments, getStepsAuto, linkFrameUrl, startStepsAuto, stepShotUrl } from '../../api/client'
import { fmtClock } from '../../lib/format'
import { PLAYING_EVENT, stepAt } from '../../lib/monitor'
import { IconChevron } from '../Icons'
import Working from '../Working'
import BenchIdle from './BenchIdle'
import StepsReview from './StepsReview'
import MoreMenu from '../MoreMenu'
import '../../styles/steps-tab.css'

// Step cards (backend modules/tutorials/steps.py): for a tutorial what it has you do, for any other video how its
// content moves on (kind 'content'), in order, each at its second. A screen over the list shows the step that is
// current — the one chosen, pointed at, or reached by the timeline or the player — with the frame from that
// moment. A card's time jumps the timeline there; 「卡在这步」 (「问这一步」) starts a question about that step;
// 导入笔记 hands the cards to the notes tab as material for a note. 读评论区 matches the comments and danmaku to
// the steps (backend modules/tutorials/stuck.py): a card then says how many viewers got stuck there and what fixed it.
const KIND = { stuck: '卡住', fix: '办法', version: '版本' }

// A step's picture, with its control boxed when the backend found it (modules/tutorials/step_marks.py: step.mark,
// normalized to the picture it was found on — the step's own shot or, on: 'frame', its keyframe). A marked
// picture is shown whole (contain, not the cards' cover crop, which would cut off a ribbon or menu bar at
// the top of a 4:3 recording); the box is placed in the rectangle the picture fills, measured on load.
function StepShot({ jobId, step }) {
  const [fill, setFill] = useState(null) // the picture's rectangle in the frame, as fractions
  const { mark } = step
  const src = mark?.on === 'frame' ? linkFrameUrl(jobId, step.frame) : stepShotUrl(jobId, step)
  const measure = (e) => {
    const img = e.currentTarget
    const frame = img.clientWidth / img.clientHeight
    const picture = img.naturalWidth / img.naturalHeight
    if (!frame || !picture) return
    setFill(picture > frame ? { x: 0, y: (1 - frame / picture) / 2, w: 1, h: frame / picture }
      : { x: (1 - picture / frame) / 2, y: 0, w: picture / frame, h: 1 })
  }
  if (step.frame == null && !step.shot) return <span className="step-screen__none">这一步没有画面</span>
  if (!mark) return <img src={src} alt="" loading="lazy" />
  const pct = (v) => `${(v * 100).toFixed(2)}%`
  return (
    <>
      <img src={src} alt="" loading="lazy" onLoad={measure}
        ref={(img) => { if (img?.complete && img.naturalWidth && !fill) measure({ currentTarget: img }) }} />
      {fill ? (
        <span className="step-card__mark" aria-hidden="true" style={{
          left: pct(fill.x + mark.x * fill.w), top: pct(fill.y + mark.y * fill.h),
          width: pct(mark.w * fill.w), height: pct(mark.h * fill.h),
        }} />
      ) : null}
    </>
  )
}

const two = (n) => String(n).padStart(2, '0')

// The step being followed, large: what is on the screen at that moment and where to click.
function StepScreen({ jobId, steps, at, onTurn, onSeek }) {
  const step = steps[at]
  return (
    <section className="step-screen ink" aria-label={`第 ${step.n} 步的画面`}>
      <button type="button" className={`step-card__shot${step.mark ? ' step-card__shot--marked' : ''}`} onClick={() => onSeek?.(step.time)} aria-label={`回到 ${fmtClock(step.time)}`}>
        <StepShot key={`${step.n}-${step.time}`} jobId={jobId} step={step} />
      </button>
      <div className="step-screen__bar">
        <strong className="step-screen__no">{two(step.n)}</strong>
        <span className="step-screen__facts">
          <span>共 {steps.length} 步 · {fmtClock(step.time)}</span>
          {step.mark ? <span className="step-card__mark-label">图上框出：{step.mark.label}</span> : null}
        </span>
        <button type="button" className="step-screen__turn" aria-label="上一步" disabled={at === 0} onClick={() => onTurn(at - 1)}><IconChevron size={18} /></button>
        <button type="button" className="step-screen__turn" aria-label="下一步" disabled={at === steps.length - 1} onClick={() => onTurn(at + 1)}><IconChevron size={18} /></button>
      </div>
    </section>
  )
}

function Viewers({ group, onSeek }) {
  return (
    <ul className="step-voices">
      {group.items.map((x) => (
        <li key={x.id} data-kind={x.kind}>
          <span className="step-voices__kind mono-sm">{KIND[x.kind]}</span>
          <span className="step-voices__body">
            <strong>{x.summary}</strong>
            <q>{x.text}</q>
            <span className="caption muted">
              {x.source === 'danmaku'
                ? <button type="button" className="link-btn" onClick={() => onSeek?.(x.time)}>弹幕 · {fmtClock(x.time)}</button>
                : `${x.source === 'reply' ? '回复' : '评论'} · ${x.author || '观众'}${x.likes ? ` · 赞 ${x.likes}` : ''}`}
            </span>
          </span>
        </li>
      ))}
    </ul>
  )
}
// The automatic run (backend modules/tutorials/steps_pipeline.py): waiting for the video to be read, cards, check.
const RUNNING = new Set(['queued', 'steps', 'review'])
const PHASES = [['queued', '等视频解析完'], ['steps', '整理步骤、框控件'], ['review', '检查漏步和缺参数']]
const READING = { frames: '抽帧', transcript: '语音转写', screentext: '画面文字' }

function Progress({ run }) {
  const at = PHASES.findIndex(([stage]) => stage === run.stage)
  const waiting = Object.keys(run.waiting || {}).map((k) => READING[k] || k)
  return (
    <section className="steps-progress term ink" role="status" aria-live="polite">
      <header className="term__head"><span className="term__name">步骤</span><span>{at + 1}/{PHASES.length}</span></header>
      <ol className="term__log">
        {PHASES.map(([stage, label], i) => (
          <li key={stage} data-state={i < at ? 'done' : i === at ? 'now' : 'next'}>{label}</li>
        ))}
      </ol>
      <div className="term__bar" aria-hidden="true"><span /></div>
      <p className="term__note">
        {run.stage === 'queued'
          ? `${waiting.length ? `${waiting.join('、')}还在进行，` : ''}读完后自动开始，不用刷新，切到别处也会继续。`
          : run.stage === 'steps' ? '读取关键帧及可用的语音、画面文字，一直整理到视频结尾，再在每一步的画面上找要点的控件。'
            : '对照视频检查有没有漏掉的步骤、缺的参数。'}
      </p>
    </section>
  )
}

export default function StepsTab({ video, time = 0, onSeek = null, onScrub = null, onStuck = null, onBusy = null, onToNotes = null }) {
  const jobId = video?.jobId
  const [state, setState] = useState(null)
  const [review, setReview] = useState(null) // the cards' check, as the automatic run leaves it
  const [run, setRun] = useState(null) // { stage, label, waiting, rebuilt, message }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [voices, setVoices] = useState(null) // getStepComments() answer
  const [reading, setReading] = useState(false)
  const [open, setOpen] = useState(null) // the step whose viewers' words are unfolded
  const [attempt, setAttempt] = useState(0) // a retry after a failed run starts it again
  const root = useRef(null)
  const [seen, setSeen] = useState(false) // the tab has been on screen: bench panels stay mounted while hidden
  const [current, setCurrent] = useState(0) // the step on the screen
  const [pointed, setPointed] = useState(null)
  const cards = state?.status === 'done' ? state.steps : null
  // Two steps may share a second: the one chosen stays.
  useEffect(() => { if (cards?.length) setCurrent((c) => (cards[c]?.time === time ? c : stepAt(cards, time))) }, [cards, time])
  useEffect(() => {
    if (!cards?.length) return undefined
    const follow = ({ detail }) => { if (detail.jobId === jobId) setCurrent(stepAt(cards, detail.time)) }
    window.addEventListener(PLAYING_EVENT, follow)
    return () => window.removeEventListener(PLAYING_EVENT, follow)
  }, [cards, jobId])
  useEffect(() => { root.current?.querySelector('.step-card[data-current]')?.scrollIntoView({ block: 'nearest' }) }, [current])

  useEffect(() => {
    const el = root.current
    if (!el || seen || typeof IntersectionObserver === 'undefined') return undefined
    const watch = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) setSeen(true) })
    watch.observe(el)
    return () => watch.disconnect()
  }, [seen, jobId])
  useEffect(() => { setSeen(false) }, [jobId])

  // Showing the tab starts the run (nothing new if it's already going or done) and follows it until done:
  // no button to press, no page to refresh. Hidden, it only reads what is there (a run costs a question).
  useEffect(() => {
    if (!jobId) return undefined
    const ctrl = new AbortController()
    let timer = null
    const take = (answer) => {
      setRun(answer.run)
      setState(answer.steps)
      setReview(answer.review)
      if (RUNNING.has(answer.run?.stage)) timer = setTimeout(follow, 2000)
    }
    const follow = () => getStepsAuto(jobId, { signal: ctrl.signal }).then(take).catch(() => { if (!ctrl.signal.aborted) timer = setTimeout(follow, 5000) })
    if (!seen) follow()
    else {
      startStepsAuto(jobId, { signal: ctrl.signal }).then(take).catch((err) => {
        if (err.name === 'AbortError') return
        setError(err.message)
        follow()
      })
    }
    getStepComments(jobId, { signal: ctrl.signal }).then(setVoices).catch(() => {})
    return () => { ctrl.abort(); clearTimeout(timer) }
  }, [jobId, attempt, seen])

  const readComments = async () => {
    setReading(true)
    setError('')
    try {
      setVoices(await buildStepComments(jobId))
    } catch (err) {
      setError(err.message)
    } finally {
      setReading(false)
    }
  }
  const working = busy || state?.status === 'running' || RUNNING.has(run?.stage) || reading
  useEffect(() => { onBusy?.(working) }, [working]) // eslint-disable-line react-hooks/exhaustive-deps
  const groups = voices?.status === 'done' ? voices.groups || [] : []
  const groupOf = (n) => groups.find((g) => g.step === n)
  const general = groupOf(0)

  const start = async () => {
    setBusy(true)
    setError('')
    try {
      setState(await buildSteps(jobId))
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  if (!jobId) return <p className="bench__note muted">导入视频后可以整理操作步骤。</p>
  const list = cards || []
  const at = Math.min(pointed ?? current, list.length - 1)
  const choose = (i) => { setCurrent(i); setPointed(null); onScrub?.(list[i].time) }
  const content = state?.kind === 'content'
  const running = busy || state?.status === 'running' || run?.stage === 'steps'
  return (
    <div className="steps-tab" ref={root}>
      {list.length ? (
        <>
          <StepScreen jobId={jobId} steps={list} at={at} onTurn={choose} onSeek={onSeek} />
          <header className="steps-tab__head">
            <span className="eyebrow">{content ? '内容步骤' : '操作步骤'}</span>
            <MoreMenu label="步骤的更多操作" className="steps-tab__more">
              {onToNotes ? <button type="button" role="menuitem" className="more-menu__item steps-tab__to-notes" onClick={onToNotes} disabled={running}>导入笔记</button> : null}
              {!content && voices?.status !== 'unavailable' ? (
                <button type="button" role="menuitem" className="more-menu__item" onClick={readComments} disabled={reading}>
                  {voices?.status === 'done' || voices?.status === 'empty' ? '重新读评论区' : '读评论区：别人卡在哪一步'}
                </button>
              ) : null}
            </MoreMenu>
          </header>
          {state.material?.frames > 0 ? <p className="caption muted steps-tab__note">根据关键帧整理，仅列画面可确认的内容。</p> : null}
          {reading ? <div className="steps-tab__working"><Working name="评论区" label="正在读评论区和弹幕" hint="读热门评论和弹幕，对到每一步上，一般 20–40 秒。" /></div> : null}
          {busy ? <div className="steps-tab__working"><Working name="步骤" label="正在重新整理步骤" hint="读取关键帧及可用的语音、画面文字，一直整理到视频结尾，长视频要一两分钟。" /></div> : null}
          {!busy && RUNNING.has(run?.stage) ? <Progress run={run} /> : null}
          {run?.rebuilt && run.stage === 'done' ? <p className="caption muted steps-tab__note">新素材就绪，步骤已重新整理。</p> : null}
          {!content && (voices?.status === 'done' || voices?.status === 'empty') ? (
            <div className="steps-tab__voices"><span className="caption muted">{voices.message}</span></div>
          ) : null}
          {content ? null : <StepsReview jobId={jobId} steps={list} onSeek={onSeek} review={review} />}
          <ol className="steps-tab__list">
            {list.map((s, i) => (
              <li key={`${s.n}-${s.time}`} className="step-card" data-current={i === current || undefined} data-pointed={i === pointed || undefined}
                onPointerEnter={(event) => { if (event.pointerType === 'mouse') setPointed(i) }} onPointerLeave={() => setPointed(null)}>
                <span className="step-card__no">{two(s.n)}</span>
                <div className="step-card__body">
                  <strong><button type="button" className="step-card__pick" aria-current={i === current ? 'step' : undefined} onClick={() => choose(i)}>{s.action}</button></strong>
                  {groupOf(s.n) ? (
                    <button type="button" className="step-card__voices" aria-expanded={open === s.n} onClick={() => setOpen((v) => (v === s.n ? null : s.n))}>
                      {[groupOf(s.n).stuck ? `${groupOf(s.n).stuck} 人卡在这` : '', groupOf(s.n).fixes ? `${groupOf(s.n).fixes} 个办法` : ''].filter(Boolean).join(' · ') || '评论区提到'}
                    </button>
                  ) : null}
                  <div className="step-card__more"><div>
                    {s.detail ? <p>{s.detail}</p> : null}
                    {onStuck ? <button type="button" className="link-btn" onClick={() => onStuck(s, state.kind)}>{content ? '问这一步' : '卡在这步'}</button> : null}
                  </div></div>
                </div>
                <button type="button" className="step-card__time ts-chip" title="回到这一秒" onClick={() => onSeek?.(s.time)}>{fmtClock(s.time)}</button>
                {open === s.n && groupOf(s.n) ? <Viewers group={groupOf(s.n)} onSeek={onSeek} /> : null}
              </li>
            ))}
          </ol>
          {general ? (
            <details className="steps-tab__general">
              <summary>和整个教程有关的 {general.items.length} 条</summary>
              <Viewers group={general} onSeek={onSeek} />
            </details>
          ) : null}
          <button type="button" className="link-btn steps-tab__redo" onClick={start} disabled={running}>{running ? '整理中…' : '重新整理'}</button>
        </>
      ) : (
        RUNNING.has(run?.stage) ? <Progress run={run} /> : busy ? (
          <div className="steps-tab__working">
            <Working name="步骤" label="正在整理步骤" hint="读取关键帧及可用的语音、画面文字，从开头到结尾按顺序列出每一步。一般 10–60 秒，视频越长越久；切到别的页也会继续。" />
          </div>
        ) : <BenchIdle name="步骤" title="整理步骤" action={run?.stage === 'failed' || state?.status === 'empty' ? '再试一次' : '整理步骤'}
          onAction={() => setAttempt((n) => n + 1)} note="打开这一页就会自动整理，算一次提问。"
          problem={run?.stage === 'failed' ? `没有整理完：${run.message}` : state?.status === 'empty' ? state.message : ''}>
          把视频按顺序列成步骤：教程写清每一步点哪里、填什么，其他视频写清每一段讲了什么。点时间就回到原视频那一秒，也可以导入笔记。
        </BenchIdle>
      )}
      {error ? <p className="bench__error">{error}</p> : null}
    </div>
  )
}
