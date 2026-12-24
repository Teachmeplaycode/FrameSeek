import React, { useEffect, useRef, useState } from 'react'
import { IconClose } from './Icons'
import { playbackCitation } from '../study/reviewVideo'
import { mediaUrl } from '../api/client'
import { PLAYING_EVENT } from '../lib/monitor'
import '../styles/source-player.css'

const LEAD = 1 // seconds of context before the cited moment
const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`

// The original video, opened at a cited moment ("回看原片"). request: { time, key } from a clicked
// time; a new key seeks again even to the same time. onFallback(time): the original couldn't be
// played, show the cached frames instead.
export default function SourcePlayer({ jobId, request, label = '原片', onClose, onFallback, onPlaying, videoTitle, onCite, onAsk }) {
  const ref = useRef(null)
  const [captureError, setCaptureError] = useState('')
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true) // fetching from the platform: the first seconds after import share the line
  const [now, setNow] = useState(request?.time ?? 0)

  useEffect(() => {
    const video = ref.current
    if (!video || !request) return
    setFailed(false)
    setLoading(true)
    const go = () => {
      video.currentTime = Math.max(0, request.time - LEAD)
      video.play().catch(() => {}) // a click started this, so sound may play; if not, the controls are there
    }
    if (video.readyState >= 1) go()
    else video.addEventListener('loadedmetadata', go, { once: true })
    return () => video.removeEventListener('loadedmetadata', go)
  }, [request])

  // WebKit can finish a buffered seek without another canplay or playing event.
  // A late event from the previous seek must not expose an unavailable frame.
  const revealFrame = ({ currentTarget: video }) => {
    if (!video.seeking && video.readyState >= video.HAVE_CURRENT_DATA) setLoading(false)
  }
  const ask = () => {
    const video = ref.current
    // Before the cited frame is ready, currentTime may still be zero or the previous seek.
    const time = video?.readyState >= 2 && !video.seeking ? video.currentTime : request.time
    onAsk({ jobId, time })
  }
  const capture = () => {
    const video = ref.current
    try {
      if (!video?.videoWidth || !video.videoHeight || video.seeking || video.readyState < 2) {
        return setCaptureError('请等当前画面加载后再截取。')
      }
      video.pause()
      const citation = playbackCitation(jobId, video.currentTime, videoTitle)
      if (!citation) return setCaptureError('当前时间不可引用。')
      const image = document.createElement('canvas')
      const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight))
      image.width = Math.round(video.videoWidth * scale)
      image.height = Math.round(video.videoHeight * scale)
      image.getContext('2d').drawImage(video, 0, 0, image.width, image.height)
      const jpeg = image.toDataURL('image/jpeg', .9).split(',')[1]
      if (!jpeg) throw new Error()
      onCite(citation, jpeg)
    } catch { setCaptureError('无法读取这个视频画面，可改用时间引用。') }
  }
  if (!request) return null
  const citation = onCite && playbackCitation(jobId, request.time, videoTitle)
  return (
    <aside className="source-player ink" aria-label={`${label}，从 ${clock(request.time)} 播放`}>
      <header className="source-player__head">
        <span className="source-player__badge">回看原片</span>
        <span className="source-player__time mono-sm">{clock(request.time)} · 正在 {clock(now)}</span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭原片"><IconClose size={14} /></button>
      </header>
      {failed ? (
        <div className="source-player__failed">
          <p>原视频暂时播放不了（平台链接可能已失效）。</p>
          {onFallback && <button type="button" className="btn btn--ghost" onClick={() => onFallback(request.time)}>改看 {clock(request.time)} 的缓存画面</button>}
        </div>
      ) : (
        <div className="source-player__frame">
          <video
            ref={ref}
            className="source-player__video"
            src={mediaUrl(jobId)}
            controls
            playsInline
            preload="metadata"
            onTimeUpdate={(e) => {
              const time = e.currentTarget.currentTime
              setNow(time)
              window.dispatchEvent(new CustomEvent(PLAYING_EVENT, { detail: { jobId, time } }))
            }}
            onError={() => setFailed(true)}
            onWaiting={() => setLoading(true)}
            onSeeking={() => setLoading(true)}
            onSeeked={revealFrame}
            onCanPlay={revealFrame}
            onPlaying={event => { revealFrame(event); onPlaying?.() }}
          />
          {loading ? <span className="source-player__loading" role="status">正在加载原片…</span> : null}
        </div>
      )}
      <div className="source-player__footer">
        <p className="source-player__note caption muted">{label} · 从引用时间前 {LEAD} 秒开始播放</p>
        {captureError && <span role="alert">{captureError}</span>}
        {onAsk && <button type="button" className="btn btn--ghost" onClick={ask}>问这个片段</button>}
        {citation && !failed && <button type="button" className="btn btn--ghost" disabled={loading} onClick={capture}>截帧到笔记</button>}
        {citation && !onAsk && <button type="button" className="btn btn--ghost" onClick={() => onCite(citation)}>
          将 {clock(request.time)} 记入笔记
        </button>}
      </div>
    </aside>
  )
}
