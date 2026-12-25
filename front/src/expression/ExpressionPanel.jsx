import React, { useEffect, useRef, useState } from 'react'
import { IconRewind } from '../components/Icons'
import { fmtTime } from '../lib/format'
import { cueLabel, cueRanges } from '../lib/clipIntent'
import { watchExpressions } from './watch'
import { searchExpressions } from './scan'
import { MAX_CUES } from './timeline'
import './expression.css'

const LABELS = {
  angry: '怒容', disgust: '厌恶表情', fearful: '惊恐表情', happy: '微笑',
  neutral: '中性表情', sad: '悲伤表情', surprised: '惊讶表情',
}
const STATUS = {
  queued: '正在排队，最多等 30 秒，可随时结束',
  waiting: '等待播放', ended: '跟播结束',
  loading: '正在加载本机模型…', hidden: '已暂停分析', pending: '正在观察…',
  absent: '未检测到人脸', multiple: '多人同框，暂不判断', dark: '光线太暗，暂不判断', unclear: '人脸太小或不完整', uncertain: '表情不明确',
}
const ERRORS = {
  range: '检索范围超出了可播放原片。请重新指定起止时间。',
  queue: '排队超时，未启动分析。请稍后重试。',
  unsupported: '当前浏览器不支持本机分析，请换用较新的浏览器。',
  model: '表情模型加载失败，请检查网络后重试。',
  inference: '分析中断，视频仍可播放。',
  timeout: '本机分析超时，请重试。',
  frame: '当前浏览器无法读取原片画面。',
}
const stamp = time => fmtTime(Math.round(time * 10) / 10)
const empty = { status: 'loading', cues: [] }

export default function ExpressionPanel({ videoRef, request, onCues, onClip, target, onPick }) {
  const { time: startAt, goal, request: question, source } = request
  const [range, setRange] = useState(request.observation?.whole ? null : request.scanRange)
  const search = goal === 'first' || goal === 'count' || goal === 'scan'
  const wanted = request.eventLabel || cueLabel(question)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState(empty)
  const cancel = useRef()
  useEffect(() => {
    if (search && videoRef.current) {
      cancel.current = searchExpressions(source, { label: wanted, range }, next => {
        // The old selection remains playable while the expanded query checks the source.
        setState(previous => !next.error && !next.scope && !next.changed
          ? { ...previous, mode: 'events', status: next.status, error: null, complete: false }
          : next)
      })
      return cancel.current
    }
    if (videoRef.current) return watchExpressions(videoRef.current, setState, startAt)
  }, [videoRef, startAt, attempt, search, wanted, range, source])

  const { label, status, error, cues, time } = state
  const stopped = status === 'stopped'
  const active = !stopped && !error && status !== 'ended'
  const retry = () => setAttempt(n => n + 1)
  const stop = () => {
    cancel.current?.('stopped')
    setState(s => ({ ...s, status: 'stopped', complete: false }))
  }
  const notify = useRef(onCues)
  notify.current = onCues
  useEffect(() => { if (state !== empty) notify.current?.(state) }, [state])
  const duration = videoRef.current?.duration
  const jump = target => {
    const video = videoRef.current
    if (!video || video.readyState < 1) return
    video.currentTime = target
    video.play().catch(() => {}) // Native controls remain available if playback needs another gesture.
  }
  const current = cue => time >= cue.time - 0.05 && time <= cue.end + 0.25
  const name = LABELS[wanted] || '表情'
  const caption = error ? '分析不可用' : search && state.complete
    ? state.samples && state.unknown === state.samples ? '取样画面中无法判断表情'
      : !cues.length ? '取样画面未找到稳定的' + name
      : goal === 'first' ? '最早的' + name + '候选 · ' + stamp(cues[0].time) : '检出 ' + cues.length + ' 段' + name + '候选'
    : stopped ? '已停止检索' : search && status === 'ended' ? '还有 ' + state.gaps.length + ' 段未查'
    : status === 'running' ? '正在查找' + name : LABELS[label] || STATUS[status]
  const missing = !search && target && status === 'ended' && !cueRanges(cues, target).length
  return (
    <section className="expression" aria-label={search ? '表情事件检索' : '表情线索'}>
      <div className="expression__bar">
        <span className="expression__live" role="status" data-detected={label || undefined}>
          <i aria-hidden="true" />{caption}
        </span>
        {time != null && <span className="expression__time mono-sm">{stamp(time)}</span>}
      </div>
      {search && <div className="expression__search">
        {state.scope && <div className="expression__coverage">
          <p>{state.whole ? '全片' : '选区'} {state.scope.map(stamp).join('–')}
            {state.blocks > 2 && ' · ' + Math.floor(state.checkedSeconds / (state.scope[1] - state.scope[0]) * 100) + '%'}
          </p>
          {!state.complete && <progress aria-label="取样进度" max={state.total} value={state.samples} />}
          <p className="expression__note">已取样 {state.samples}/{state.total} 帧
            {state.reused > 0 && ' · 复用 ' + state.reused + ' 帧'}
            {state.maxStep != null && ' · 最大间隔 ' + state.maxStep + ' 秒'}
          </p>
        </div>}
        {active ? <button type="button" className="chip-btn" onClick={stop}>停止检索</button>
          : stopped ? <button type="button" className="chip-btn" onClick={retry}>继续检索</button>
          : !error && !state.complete && <button type="button" className="chip-btn" onClick={retry}>补查缺口</button>}
        {!active && !error && range && !state.whole &&
          <button type="button" className="chip-btn" onClick={() => setRange(null)}>继续查全片</button>}
      </div>}
      {search && state.changed && <p className="expression__note">原片版本已变化或无法核对，已重新取样。</p>}
      {search && !active && state.gaps?.length > 0 &&
        <p className="expression__note">未查时段 {state.gaps.slice(0, 3).map(gap => gap.map(stamp).join('–')).join('、')}
          {state.gaps.length > 3 && ' 等 ' + state.gaps.length + ' 段'}</p>}
      {error && <p className="expression__error" role="alert">{ERRORS[error]}
        {error !== 'unsupported' && error !== 'range' && <button type="button" className="link-btn" onClick={retry}>重试</button>}
      </p>}
      {cues.length > 0 && Number.isFinite(duration) && duration > 0 &&
        <div className="expression__track" aria-hidden="true">
          {cues.map(cue => <i key={cue.time} data-current={current(cue) || undefined}
            style={{ left: cue.time / duration * 100 + '%', width: (cue.end - cue.time) / duration * 100 + '%' }} />)}
          {time != null && <b style={{ left: time / duration * 100 + '%' }} />}
        </div>}
      {missing && <p role="status" className="expression__empty">取样画面中没有找到所需的表情。可以重新播放或手动选段。</p>}
      {cues.length ? (
        <div className="expression__cues" role="group" aria-label="回看表情片段">
          {cues.map(cue => <React.Fragment key={cue.time}><button type="button"
            aria-label={`回看 ${stamp(cue.time)}${search ? '–' + stamp(cue.end) : ''} ${LABELS[cue.label]}`}
            aria-current={current(cue) || undefined} onClick={() => { onPick?.(cue); jump(cue.time) }}>
            <IconRewind size={13} /><span className="mono-sm">{stamp(cue.time)}{search && '–' + stamp(cue.end)}</span>{LABELS[cue.label]}
          </button>
          {onClip && (!search || state.complete) && cueRanges([cue], target).length > 0 && <button type="button" onClick={() => onClip([cue.time, cue.end])}>剪取 {stamp(cue.time)} 这段</button>}
          </React.Fragment>)}
        </div>
      ) : !search && !error && !missing && <p className="expression__empty">{status === 'ended' ? '已取样画面中没有持续的表情标记。' : '播放时会标记持续出现的表情，点时间即可回看。'}</p>}
      <p className="expression__note">
        {state.multiple > 0 && '有多人同框，无法确定你指的是谁。'}
        {goal === 'count' && !state.complete && '检索未完成，不能统计全片次数。'}
        {goal === 'first' && !state.complete && '检索未完成，不能确认全片第一次。'}
        {search && '每 0.2 秒取样，短暂变化可能漏检。'}
        {!search && cues.length >= MAX_CUES && `仅保留最近 ${MAX_CUES} 段。`}{cues.length > 0 && !search && '点时间回看。'}仅在本机分析，表情不代表真实情绪。
      </p>
      {search && state.scope && <details className="expression__detail">
        <summary>取样说明{state.unknown > 0 && ' · ' + state.unknown + ' 帧无法判断'}</summary>
        <p>仅标记单人清晰画面，不跨镜头确认人物身份。无人、多人、光线太暗或表情不清的帧会跳过。</p>
        <p>范围内连续 3 次观察一致才标记，边界处不足 3 次的变化可能漏检。取样进度仅保留在当前页，刷新后清空。</p>
        {state.gaps?.length > 3 && <p>未查时段 {state.gaps.map(gap => gap.map(stamp).join('–')).join('、')}</p>}
      </details>}
    </section>
  )
}
