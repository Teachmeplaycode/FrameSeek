import React, { useState } from 'react'
import { apiUrl, linkFrameUrl } from '../api/client'
import { fmtTime } from '../lib/format'
import { screenshotRanges } from '../lib/executionRecord'
import ObjectFrame, { Detail, Outline } from './ObjectFrame'
import '../styles/object-finder.css'
import '../styles/screenshot-results.css'

const timeLabel = t => fmtTime(t, 2)
const span = pair => pair.map(timeLabel).join(' – ')
const notes = {
  timeout: '已到本轮 5 秒时限。保留此前的结果。',
  unavailable: '暂时读不到补查画面，请检查原片是否可用。',
  partial: '有些画面无法读取，未计入结果。',
}

function choices(calls, jobId) {
  const matches = calls.flatMap(c => c.data?.matches || []).filter(hit =>
    Number.isFinite(hit.time) && hit.time >= 0 && (Number.isInteger(hit.frame) || /^\d{8}\.jpg$/.test(hit.extra)))
  // Only a reference to a frame in this job may become a candidate.
  const selected = []
  for (const hit of matches.sort((a, b) => b.score - a.score)) {
    if (selected.some(other => Math.abs(other.time - hit.time) < .45)) continue
    const src = Number.isInteger(hit.frame) ? linkFrameUrl(jobId, hit.frame)
      : apiUrl('/api/link-jobs/' + jobId + '/extra/' + hit.extra)
    const box = hit.bbox
    const valid = Array.isArray(box) && box.length === 4 && box.every(v => Number.isFinite(v) && v >= 0 && v <= 1)
      && box[2] > box[0] && box[3] > box[1]
    selected.push({ src, time: hit.time, box: valid ? box : null })
  }
  return selected.slice(0, 5)
}

export default function ScreenshotResults({ message, jobId, supported, onReview, onWatch, onStop, busy, picked, playback }) {
  const [editing, setEditing] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [box, setBox] = useState(null)
  const calls = message.parts.flatMap(part => part.calls || []).filter(c => ['screenshot.locate', 'screenshot.review'].includes(c.tool))
  if (!calls.length) return null
  const data = calls.findLast(c => c.data)?.data
  const matches = choices(calls, jobId)
  const active = matches.find(hit => hit.time === picked) || matches[0]
  const ongoing = message.status === 'running'
  const lookup = message.lookup
  const canReview = supported && lookup?.image && !busy
  const checking = calls.at(-1).status === 'running' && ongoing
  const retry = (options, text) => {
    if (!canReview) return
    const previous = [...new Set([...(lookup.review.previous || []), ...(data?.sampled || [])])].slice(-60)
    if (onReview(text, { image: lookup.image, review: { ...lookup.review, previous, ...options } })) {
      setEditing(false)
      setConfirm(false)
    }
  }
  return (
    <section className="shot-results" aria-label="截图定位结果">
      <header>
        <strong role="status">{matches.length ? '相似画面 · ' + matches.length + ' 处' : checking
          ? calls.length > 1 ? '正在补查采样空白' : '正在比对截图'
          : !data ? '没有可用的比对结果' : data.checked?.length === 0 ? '暂无可检查画面' : '已查画面未发现明显匹配'}</strong>
        {checking && <button type="button" className="chip-btn" disabled={message.stopPending} onClick={onStop}>{message.stopPending ? '正在停止' : '停止查找'}</button>}
      </header>
      {data?.exclude ? <p>仅查其余时段，已跳过先前选区 {span(data.exclude)}。</p>
        : lookup?.review?.before != null && <p>先查选区 {span([lookup.review.after || 0, lookup.review.before])}。</p>}
      {matches.length > 0 && <>
        <p>{playback === 'original' ? '点时间回看原片。' : playback === 'other' ? '点时间切换到对应视频。'
          : playback === 'cache' ? '原片不可用，点时间查看缓存画面。' : '原片暂不可回看。'}外观相似，不能据此确认是同一物件。</p>
        <div className="shot-results__choices">
          {matches.map(hit => <button type="button" key={hit.time} aria-pressed={hit.time === picked}
            disabled={playback === 'none'} aria-label={'回看候选 ' + timeLabel(hit.time)} onClick={() => onWatch(hit)}>
            <span><img src={hit.src} alt="" /><Outline box={hit.box} /></span>
            <time>{timeLabel(hit.time)}</time>
          </button>)}
        </div>
        {picked != null && <div className="shot-results__actions">
          <span role="status">已选 {timeLabel(picked)}</span>
          <button className="link-btn" type="button" onClick={() => onWatch(null)}>撤销选择</button>
        </div>}
        {active.box && <details className="shot-results__zoom">
          <summary>放大目标区域 · {timeLabel(active.time)}</summary>
          <Detail src={active.src} box={active.box} label="候选局部 · 仅按截图特征匹配" />
        </details>}
      </>}
      {data?.discrete && <details>
        <summary>已查 {data.checked.length} 帧{data.gaps?.length ? ' · 最大间隔 ' + (data.gaps[0][1] - data.gaps[0][0]).toFixed(2) + ' 秒' : ''}</summary>
        <p>查找范围 {screenshotRanges(data)?.map(span).join('、') || '未知'}。仅检查以下时刻，间隔内仍可能遗漏。</p>
        <p className="shot-results__times">{data.checked.map(timeLabel).join('、')}</p>
        {data.gaps?.length > 0 && <p>较大空白　{data.gaps.map(span).join('、')}</p>}
        {data.sampled && <p>本轮补查 {data.sampled.length} 帧，耗时 {data.elapsed_ms} 毫秒。</p>}
      </details>}
      {notes[data?.outcome] && <p role="status">{notes[data.outcome]}</p>}
      {!supported && !ongoing && <p>当前版本不支持框选补查，可以在时间轴选帧复核。</p>}
      {canReview && !editing && !confirm && <div className="shot-results__actions">
        {lookup.review.before != null && data?.discrete &&
          <button type="button" className="chip-btn" onClick={() => onReview('继续查这张截图在其余时段的相似画面', {
            image: lookup.image, review: { region: lookup.review.region, exclude: [data.start, data.end] },
          })}>继续查其余时段</button>}
        <button className="chip-btn" type="button" onClick={() => { setBox(null); setEditing(true) }}>框选目标重查</button>
        <button className="link-btn" type="button" onClick={() => setConfirm(true)}>{active ? '复查附近' : '继续补查'}</button>
      </div>}
      {canReview && editing && <>
        <p>在原截图上拖动，或点两个对角。仅在当前视频内复查，最多补看 12 帧、5 秒。</p>
        <ObjectFrame frame={{ src: lookup.image.url }} box={box} onChange={setBox} />
        <div className="shot-results__actions">
          <button className="chip-btn" type="button" disabled={!box}
            onClick={() => retry({ region: box, focus: null }, '按选框复查这张截图')}>按选框复查</button>
          <button className="link-btn" type="button" onClick={() => setEditing(false)}>取消框选</button>
        </div>
      </>}
      {canReview && confirm && <>
        <p>再补查一轮{active ? '，优先检查 ' + timeLabel(active.time) + ' 附近' : ''}。最多 12 帧、5 秒，不调用付费模型。</p>
        <div className="shot-results__actions">
          <button className="chip-btn" type="button" onClick={() => retry({ focus: active?.time ?? null }, '复查这张截图的相似画面')}>确认补查</button>
          <button className="link-btn" type="button" onClick={() => setConfirm(false)}>暂不补查</button>
        </div>
      </>}
    </section>
  )
}
