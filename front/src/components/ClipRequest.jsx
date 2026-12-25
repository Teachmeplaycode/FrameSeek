import React, { useRef, useState } from 'react'
import { mediaUrl } from '../api/client'
import { selectClip, timesIn } from '../lib/clipIntent'
import { fmtClipTime } from '../lib/format'

const seconds = value => {
  const raw = value.trim()
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw)
  if (!/^(?:\d{1,2}:)?\d{1,2}:[0-5]\d(?:\.\d+)?$/.test(raw)) return NaN
  return timesIn(raw)[0]
}

export default function ClipRequest({ jobId, format, duration, prompt, onPreview, onObserve, onCancel }) {
  const [problem, setProblem] = useState('')
  const [selected, setSelected] = useState(null)
  const video = useRef(null)
  const preview = range => {
    const choice = selectClip('', { duration, format, clip: { start: range[0], end: range[1] } })
    if (choice.range) onPreview(choice.range)
    else setProblem(choice.message)
  }
  const inspect = (range, index) => {
    setSelected(index)
    setProblem('')
    if (!video.current) return
    video.current.currentTime = range[0]
    video.current.play().catch(() => {})
  }
  return (
    <section className="clip-request" aria-label="确认剪片范围">
      <p role="status">{prompt.message}</p>
      {prompt.candidates?.length > 0 && <>
        <div className="clip-request__choices">
          {prompt.candidates.map((range, i) => <button key={i} type="button" className="chip-btn"
            aria-pressed={selected === i} data-on={selected === i || undefined} onClick={() => inspect(range, i)}>
            回看第 {i + 1} 段 · {fmtClipTime(range[0])}–{fmtClipTime(range[1])}
          </button>)}
        </div>
        <video ref={video} src={mediaUrl(jobId)} muted playsInline controls preload="metadata" hidden={selected == null}
          onTimeUpdate={e => { if (selected != null && e.currentTarget.currentTime >= prompt.candidates[selected][1]) e.currentTarget.pause() }} />
        {selected != null && <button type="button" className="link-btn" onClick={() => preview(prompt.candidates[selected])}>选用第 {selected + 1} 段</button>}
      </>}
      {prompt.observe && <button className="link-btn" type="button" onClick={onObserve}>播放原片，标记表情</button>}
      <form className="clip-request__form" onSubmit={e => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        preview([seconds(data.get('start')), seconds(data.get('end'))])
      }}>
        <input name="start" placeholder="开始时间" aria-label="开始时间" required />
        <span>至</span>
        <input name="end" placeholder="结束时间" aria-label="结束时间" required />
        <button type="submit" className="chip-btn">预览片段</button>
        <button type="button" className="link-btn" onClick={onCancel}>取消剪片</button>
      </form>
      <small>可填秒数或分:秒，确认生成前不会导出。</small>
      {problem && <p role="alert">{problem}</p>}
    </section>
  )
}
