import React, { useEffect, useRef, useState } from 'react'
import { fetchSource, getLinkJob, linkFrameUrl } from '../api/client'
import SourcePlayer from '../components/SourcePlayer'
import { fmtClock } from '../lib/format'
import { reviewPlayback } from './reviewVideo'
import './review-video.css'

// Keep the answer sheet mounted while watching. Only a real playing event
// counts as playback; opening a dialog or seeing a cached frame does not.
export default function ReviewVideoDialog({ moment, onPlaying, onClose, onAsk, onCite }) {
  const dialog = useRef(null)
  const reported = useRef(false)
  const [media, setMedia] = useState()
  useEffect(() => {
    const el = dialog.current
    el.showModal()
    const ctl = new AbortController()
    const options = { signal: ctl.signal }
    const timeout = setTimeout(() => { ctl.abort(); setMedia(null) }, 12000)
    Promise.all([getLinkJob(moment.jobId, options), fetchSource(moment.jobId, options).catch(() => null)])
      .then(([job, source]) => reviewPlayback(moment, job, source))
      .catch(() => null)
      .then(result => {
        clearTimeout(timeout)
        if (!ctl.signal.aborted) setMedia(result)
      })
    return () => {
      clearTimeout(timeout)
      ctl.abort()
      el.close()
    }
  }, [moment])

  const frame = media?.closest
  return <dialog className="sheet review-video" aria-label="回看视频片段" ref={dialog} onCancel={onClose}>
    {media?.original ?
      <SourcePlayer jobId={moment.jobId} request={moment} label={media.title} onClose={onClose} onAsk={onAsk} onCite={onCite} videoTitle={media.title}
        onPlaying={() => {
          if (reported.current) return
          reported.current = true
          onPlaying?.()
        }}
        onFallback={frame ? () => setMedia({ ...media, original: false }) : undefined} />
      : <>
        <header className="sheet__head"><strong className="sheet__name">{media?.title || '回看视频'} · {fmtClock(moment.time)}</strong>
          <button type="button" className="btn btn--ghost" onClick={onClose}>关闭</button>
        </header>
        <div className="sheet__body">{frame ? <>
          <img alt={'缓存画面 ' + fmtClock(frame.time)} src={linkFrameUrl(moment.jobId, frame.index)}
            onError={() => setMedia(null)} />
          {onAsk && <button type="button" className="btn btn--ghost" onClick={() => onAsk(moment)}>问这个片段</button>}
          <p>原片暂不可用，显示最近的缓存画面 · {fmtClock(frame.time)}</p>
        </> : media === undefined ? <p role="status">正在查找视频…</p>
          : <p role="alert">这个片段暂时无法访问。关闭后可以查看笔记或继续练习。</p>}</div>
      </>}
  </dialog>
}
