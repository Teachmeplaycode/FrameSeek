import React, { useEffect, useId, useRef, useState } from 'react'
import { IconCheck, IconChevronDown, IconFilm, IconImage } from './Icons'
import { retryLabel } from '../lib/importProgress'
import { readStatus } from './ImportActivity'
import '../styles/source-picker.css'

const titleOf = (source, index) => source.title && !/^https?:\/\//i.test(source.title) ? source.title : `视频 ${index + 1}`
const available = (source) => source.id && ['reading', 'done'].includes(source.status)

export default function SourcePicker({ sources, jobId, navigation, onRetry }) {
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const trigger = useRef(null)
  const panel = useRef(null)
  useEffect(() => {
    if (!expanded) return
    const close = (event) => {
      if (!panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) setExpanded(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('focusin', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('focusin', close)
    }
  }, [expanded])

  const index = sources?.findIndex((item) => item.id === jobId)
  if (!jobId || !sources || sources.length < 2 || index < 0) return null
  const current = sources[index]
  const title = titleOf(current, index)
  const Icon = current.kind === 'images' ? IconImage : IconFilm
  const failed = sources.filter((source) => source.status === 'failed')
  const pending = sources.filter((source) => !source.id && source.status !== 'failed')
  const ready = sources.find((source) => source.id === navigation.offer && source.id !== jobId && available(source))
  const choose = (source) => {
    setExpanded(false)
    trigger.current?.focus({ preventScroll: true })
    navigation.open(source.id)
  }
  return (
    <div className="source-picker" onKeyDown={(event) => {
      if (expanded && event.key === 'Escape') {
        event.stopPropagation()
        setExpanded(false)
        trigger.current?.focus({ preventScroll: true })
      }
    }}>
      <button ref={trigger} type="button" className="source-picker__trigger" aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined} title={title} aria-label={`切换视频，当前第 ${index + 1} 个，共 ${sources.length} 个，${title}`}
        onClick={() => setExpanded((open) => !open)}>
        <Icon size={15} /><span className="source-picker__number">{index + 1}/{sources.length}</span>
        <strong>{title}</strong><IconChevronDown size={14} />
      </button>
      {expanded ? (
        <div id={panelId} ref={panel} className="source-picker__panel" role="group" aria-label="会话视频">
          <div className="source-picker__heading">会话视频 · {sources.length}</div>
          {sources.map((source, i) => {
            const retry = retryLabel(source)
            const label = titleOf(source, i)
            return <div key={source.key || source.id || i} className="source-picker__row">
              <button type="button" onClick={() => choose(source)} disabled={!available(source)}
                aria-current={source.id === jobId ? 'true' : undefined} title={label}>
                <span className="source-picker__number">{String(i + 1).padStart(2, '0')}</span>
                <strong>{label}</strong>
                <span>{source.queued ? '等待回答' : source.followUp ? '问题已保留' : readStatus(source)}</span>
                {source.id === jobId ? <IconCheck size={16} /> : null}
              </button>
              {retry && onRetry ? <button type="button" className="link-btn" disabled={source.retrying}
                onClick={() => onRetry(source)}>{source.retrying ? '正在重试' : retry}</button> : null}
            </div>
          })}
        </div>
      ) : null}
      <div className="source-picker__status" role="status">
        {navigation.opening ? '正在切换…' : navigation.error || (
          navigation.automatic ? <><span>就绪后切换</span><button type="button" className="link-btn" onClick={navigation.stay}>留在当前</button></>
            : pending.length ? `${pending.length} 个解析中`
            : failed.length ? <button type="button" className="link-btn" onClick={() => setExpanded(true)}>{failed.length} 个解析失败 · 查看</button>
            : ready ? <><span>新视频已就绪</span><button type="button" className="link-btn" onClick={() => choose(ready)}>切换</button></>
            : current.status === 'reading' ? readStatus(current) : null
        )}
      </div>
    </div>
  )
}
