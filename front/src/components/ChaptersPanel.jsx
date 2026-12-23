import React, { useState } from 'react'
import { fmtClock } from '../lib/format'
import Working from './Working'
import '../styles/timeline-dock.css'

// The video's table of contents (backend modules/chapters): titles with time ranges and a one-line
// summary each. data is the polled /chapters answer; onSeek(start) points the timeline at a chapter.
// It folds away (remembered like the timeline) and shows why the build failed or is still running.
// embedded: inside the workbench sidebar — always open, no fold. active: index of the chapter picked
// (highlighted here and on the timeline); onSelect(i) picks one, onHover(i | null) previews it.
export default function ChaptersPanel({ data = null, onSeek = null, embedded = false, active = null, onSelect = null, onHover = null }) {
  const [folded, setOpen] = useState(() => {
    try {
      return localStorage.getItem('chapters.open') !== '0'
    } catch {
      return true
    }
  })
  const toggle = () => setOpen((v) => {
    try {
      localStorage.setItem('chapters.open', v ? '0' : '1')
    } catch {
      // private mode: still toggles for this visit
    }
    return !v
  })
  const open = embedded || folded
  if (!data) return embedded ? <p className="bench__note muted">有可用画面或文字后，章节会自动生成。</p> : null
  const list = data.status === 'done' ? data.chapters || [] : []
  const showStatus = data.status === 'done' && (data.provisional || data.updating || data.needs_retry)
  const statusMessage = data.message || (data.updating ? '正在根据新增内容更新章节'
    : data.provisional ? '已根据现有内容生成，后续自动补充' : '部分章节摘要暂未生成，已有章节仍可使用')
  return (
    <section className="chapters" data-open={open || undefined} data-embedded={embedded || undefined} aria-label="视频章节目录">
      <header className="chapters__head">
        <span className="eyebrow">章节目录</span>
        {data.status === 'running' ? <span className="mono-sm chapters__note">生成中…</span> : null}
        {data.status === 'failed' ? <span className="mono-sm chapters__error">{data.message || '章节生成失败'}</span> : null}
        {!['done', 'running', 'failed'].includes(data.status) ? <span className="mono-sm chapters__note">{data.message || '暂时无法生成章节'}</span> : null}
        {data.status === 'done' && !list.length ? <span className="mono-sm chapters__note">{data.message || '没有生成章节'}</span> : null}
        {list.length ? <span className="mono-sm muted">{list.length} 章</span> : null}
        {embedded ? null : (
          <button type="button" className="link-btn chapters__fold" onClick={toggle} aria-expanded={open}>
            {open ? '收起' : '展开'}
          </button>
        )}
      </header>
      {open && showStatus ? (
        <p className="bench__note chapters__note" role="status">
          {statusMessage}
        </p>
      ) : null}
      {open && embedded && data.status === 'running' ? (
        <div className="steps-tab__working">
          <Working label="正在生成章节目录" hint="先用已有画面和文字生成，语音与画面文字处理完成后会自动补充。" />
        </div>
      ) : null}
      {open && data.summary ? <p className="chapters__overview body-sm">{data.summary}</p> : null}
      {open && list.length ? (
        <ol className="chapters__list">
          {list.map((c, i) => (
            <li key={`${c.start}-${c.title}`}>
              <button type="button" className="chapters__item" data-active={active === i || undefined}
                aria-current={active === i ? 'true' : undefined}
                onClick={() => { onSelect?.(i); onSeek?.(c.start) }}
                onPointerEnter={() => onHover?.(i)} onPointerLeave={() => onHover?.(null)}
                onFocus={() => onHover?.(i)} onBlur={() => onHover?.(null)}
                title={`${c.title} ${fmtClock(c.start)}–${fmtClock(c.end)}`}>
                <span className="chapters__no mono-sm">{String(i + 1).padStart(2, '0')}</span>
                <span className="chapters__body">
                  <strong>{c.title}</strong>
                  <span className="chapters__summary">{c.summary}</span>
                </span>
                <span className="chapters__time mono-sm muted">{fmtClock(c.start)}–{fmtClock(c.end)}</span>
              </button>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  )
}
