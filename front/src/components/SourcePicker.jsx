import React, { useId, useLayoutEffect, useRef, useState } from 'react'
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
  useLayoutEffect(() => {
    const menu = panel.current
    if (!expanded || !menu) return
    // The keyboard and retained tasks change how much of the chat is visible.
    const chat = menu.closest('.chat')
    const viewport = window.visualViewport
    const fit = () => {
      const bounds = chat.getBoundingClientRect()
      const anchor = menu.parentElement.getBoundingClientRect()
      const top = viewport?.offsetTop ?? 0
      const above = anchor.top - Math.max(top, bounds.top) - 12
      const below = Math.min(top + (viewport?.height ?? innerHeight), bounds.bottom) - anchor.bottom - 12
      const flip = above < 140 && below > above
      menu.toggleAttribute('data-below', flip)
      menu.style.setProperty('--source-room', Math.max(0, flip ? below : above) + 'px')
    }
    fit()
    const resize = new ResizeObserver(fit)
    resize.observe(chat)
    resize.observe(menu.closest('.composer'))
    viewport?.addEventListener('resize', fit)
    viewport?.addEventListener('scroll', fit)
    const close = (event) => {
      if (!panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) setExpanded(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('focusin', close)
    return () => {
      resize.disconnect()
      viewport?.removeEventListener('resize', fit)
      viewport?.removeEventListener('scroll', fit)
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
                onClick={() => {
                  // The retry button disappears while resolving. Keep Escape on this picker.
                  trigger.current?.focus({ preventScroll: true })
                  onRetry(source)
                }}>{source.retrying ? '正在重试' : retry}</button> : null}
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

// Local tools and investigation plans need an active video. Never offer an unrelated older source.
export function LinkedTask({ tasks, sources, jobId, disabled, onChoose, onDismiss }) {
  const task = tasks?.[0]
  if (!task) return null
  const batch = sources.filter((source) => task.keys.includes(source.key || source.id))
  const choices = batch.filter((source) => available(source) && source.kind !== 'images')
  const multiple = task.keys.length > 1
  const waiting = batch.some((source) => !source.id && source.status !== 'failed')
  const hint = choices.length ? multiple ? '选择新视频' : choices[0].title
    : waiting ? '等待视频就绪' : batch.some((source) => source.status === 'failed') ? '任务已保留，请重试链接' : '需要视频素材'
  return (
    <div className="linked-task" role="group" aria-label="选择任务视频">
      <div className="linked-task__heading">
        <strong>{task.command}{tasks.length > 1 ? ` · 1/${tasks.length}` : ''}</strong>
        <span title={task.input}>{task.input || hint}</span>
        <button type="button" className="link-btn" onClick={() => onDismiss(task.id)}>取消任务</button>
      </div>
      {choices.length > 0 ? <div className="linked-task__choices">
        {task.input && <span title={hint}>{hint}</span>}
        {choices.map((source) => <button type="button" className="chip-btn" key={source.id}
          disabled={disabled} title={source.title} onClick={() => onChoose({ ...task, sourceId: source.id })}>
          <span>{multiple ? source.title : source.id === jobId ? '在当前视频执行' : '切换并执行'}</span>
        </button>)}
      </div> : task.input && <span role="status">{hint}</span>}
    </div>
  )
}
