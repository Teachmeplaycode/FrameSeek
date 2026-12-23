import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import gsap from 'gsap'
import { IconCheck, IconClose, IconFilm, IconFolder, IconHistory, IconImage } from './Icons'
import { linkFrameUrl } from '../api/client'
import { fmtAgo, fmtClock } from '../lib/format'
import { prefersReducedMotion } from '../lib/motion'
import { useEscape } from '../lib/useEscape'
import { platformName } from '../lib/platforms'
import { groupSessionsByFolder } from '../lib/sessionFolders'
import '../styles/history-drawer.css'

// One saved session: cover frame, title, and a mono line of identifiers and counts.
// Deleting asks for a second click on the same button.
export function SessionItem({
  session,
  current = false,
  compact = false,
  draggable = false,
  dragging = false,
  onDragStart,
  onDragEnd,
  folders = [],
  onMoveSession,
  onOpen,
  onDelete,
}) {
  const [confirming, setConfirming] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const moveRef = useRef(null)
  const s = session
  const part = s.part > 1 ? ` · P${s.part}` : ''
  const CoverIcon = s.kind === 'images' ? IconImage : IconFilm
  const age = fmtAgo(s.updated)
  const canMove = Boolean(onMoveSession && folders.length > 0)

  useEffect(() => {
    if (!moveOpen) return undefined
    const close = (e) => {
      if (!moveRef.current?.contains(e.target)) setMoveOpen(false)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setMoveOpen(false)
      }
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [moveOpen])

  const moveTo = (folderId) => {
    setMoveOpen(false)
    if ((s.folder_id || null) === (folderId || null)) return
    onMoveSession?.(s.id, folderId)
  }

  return (
    <li
      className={`session-item ${compact ? 'session-item--compact' : ''}`}
      data-current={current || undefined}
      data-menu-open={moveOpen || undefined}
      draggable={draggable || undefined}
      data-dragging={dragging || undefined}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
    >
      <button type="button" className="session-item__open" onClick={() => onOpen(s.id)} title={s.title}>
        {compact ? null : (
          <span className="session-item__cover">
            {s.cover_index != null ? <img src={linkFrameUrl(s.id, s.cover_index)} alt="" loading="lazy" /> : <CoverIcon size={18} />}
          </span>
        )}
        <span className="session-item__body">
          <span className="session-item__row">
            <span className="session-item__title">{s.title || s.video_id}</span>
            {compact ? <span className="session-item__ago">{age}</span> : null}
          </span>
          <span className="session-item__meta">
            <span className="session-item__details">
              {[platformName(s.platform) || s.video_id, s.kind === 'images' ? `图文 · ${s.image_count || s.frames_total} 张` : `视频${part} · ${fmtClock(s.duration)}`,
                s.questions ? `${s.questions} 问` : '未提问'].join(' · ')}
            </span>
            {!compact ? <span className="session-item__ago">{age}</span> : null}
          </span>
          {!compact && s.last_question ? <span className="session-item__last">{s.last_question}</span> : null}
        </span>
      </button>
      {canMove && !confirming ? (
        <span ref={moveRef} className="session-item__move-wrap">
          <button
            type="button"
            className="icon-btn session-item__move"
            aria-label="移动到文件夹"
            aria-haspopup="menu"
            aria-expanded={moveOpen}
            title="移动到文件夹"
            onClick={() => setMoveOpen((v) => !v)}
          >
            <IconFolder size={12} />
          </button>
          {moveOpen ? (
            <div className="session-item__move-menu" role="menu" aria-label="选择目标文件夹">
              <button type="button" role="menuitem" onClick={() => moveTo(null)}>
                <span>未分类</span>
                {!s.folder_id ? <IconCheck size={12} /> : null}
              </button>
              {folders.map((folder) => (
                <button key={folder.id} type="button" role="menuitem" onClick={() => moveTo(folder.id)}>
                  <span>{folder.name}</span>
                  {s.folder_id === folder.id ? <IconCheck size={12} /> : null}
                </button>
              ))}
            </div>
          ) : null}
        </span>
      ) : null}
      {onDelete ? (
        confirming ? (
          <button type="button" className="session-item__confirm" onClick={() => onDelete(s.id)} onBlur={() => setConfirming(false)} autoFocus>
            确认删除
          </button>
        ) : (
          <button type="button" className="icon-btn session-item__delete" aria-label="删除会话" onClick={() => setConfirming(true)}>
            <IconClose size={12} />
          </button>
        )
      ) : null}
    </li>
  )
}

// Staggered entrance (after the ClubProject menu): two colour layers sweep in from the right,
// the panel follows, then its rows. Closing reverses it, the layers trailing behind the panel.
export function useStaggeredDrawer(rootRef, open) {
  const timeline = useRef(null)
  const first = useRef(true)
  useLayoutEffect(() => {
    const root = rootRef.current
    const panel = root.querySelector('.history__panel')
    const layers = root.querySelectorAll('.history__layer')
    const rows = root.querySelectorAll('.history__head, .history__empty, .session-item, .account-card')
    timeline.current?.kill()
    // Settings unmounts its contents on close to discard secrets and QR sessions.
    if (!panel) {
      first.current = false
      gsap.set(layers, { xPercent: 105, autoAlpha: 0 })
      return undefined
    }
    if (first.current || prefersReducedMotion()) {
      first.current = false
      gsap.set(panel, { xPercent: open ? 0 : 105, autoAlpha: open ? 1 : 0 })
      gsap.set(layers, { xPercent: open ? 0 : 105, autoAlpha: 0 })
      gsap.set(rows, { clearProps: 'transform', autoAlpha: 1 })
      return undefined
    }
    const tl = gsap.timeline({ defaults: { ease: 'power3.inOut' } })
    if (open) {
      gsap.set(layers, { xPercent: 105, autoAlpha: 1 })
      gsap.set(rows, { x: 24, autoAlpha: 0 })
      tl.to(layers, { xPercent: 0, duration: 0.46, stagger: 0.075, ease: 'power4.out' }, 0)
        .to(panel, { xPercent: 0, autoAlpha: 1, duration: 0.56, ease: 'power4.out' }, 0.14)
        .to(rows, { x: 0, autoAlpha: 1, duration: 0.34, stagger: 0.045, ease: 'power2.out', clearProps: 'transform' }, 0.24)
        .set(layers, { autoAlpha: 0 }, 0.72)
    } else {
      gsap.set(layers, { xPercent: 0, autoAlpha: 1 })
      tl.to(rows, { x: 24, autoAlpha: 0, duration: 0.2, stagger: { each: 0.025, from: 'end' }, ease: 'power2.in' }, 0)
        .to(panel, { xPercent: 105, autoAlpha: 0, duration: 0.4 }, 0.08)
        .to(layers, { xPercent: 105, duration: 0.4, stagger: { each: 0.07, from: 'end' } }, 0.14)
        .set(layers, { autoAlpha: 0 })
        .set(rows, { x: 0, autoAlpha: 1 })
    }
    timeline.current = tl
    return () => tl.kill()
  }, [open, rootRef])
}

// Right-side drawer listing every saved session; available from the top bar at any stage.
export function HistoryDrawer({ open, sessions, folders = [], error, currentId, onOpen, onDelete, onMoveSession, onClose }) {
  useEscape(onClose, open)
  const rootRef = useRef(null)
  useStaggeredDrawer(rootRef, open)
  const { folderGroups, uncategorized } = useMemo(
    () => groupSessionsByFolder(sessions, folders),
    [sessions, folders],
  )
  const hasFolders = folderGroups.some((g) => g.sessions.length > 0)
  const renderItem = (s) => (
    <SessionItem
      key={s.id}
      session={s}
      current={s.id === currentId}
      folders={folders}
      onMoveSession={onMoveSession}
      onOpen={onOpen}
      onDelete={onDelete}
    />
  )
  return (
    <div ref={rootRef} className="history history--sessions" data-open={open || undefined} aria-hidden={!open} inert={open ? undefined : ''}>
      <div className="history__backdrop" onClick={onClose} />
      <span className="history__layer history__layer--accent" aria-hidden="true" />
      <span className="history__layer history__layer--ink" aria-hidden="true" />
      <aside className="history__panel" role="dialog" aria-label="历史会话">
        <header className="history__head">
          <span className="history__mark" aria-hidden="true"><IconHistory size={18} /></span>
          <h2 className="history__title">历史会话</h2>
          <span className="history__count" title={`${sessions.length} 条会话`}>{sessions.length}</span>
          <button type="button" className="icon-btn history__close" aria-label="关闭" onClick={onClose}><IconClose /></button>
        </header>
        {error ? <p className="history__empty">{error}</p> : null}
        {!error && !sessions.length ? <p className="history__empty">还没有会话。解析一个视频链接后，对话会自动保存在这里。</p> : null}
        <div className="history__list">
          {hasFolders ? (
            <>
              {folderGroups.filter((g) => g.sessions.length > 0).map(({ folder, sessions: items }) => (
                <section key={folder.id} className="history__folder-group" aria-label={folder.name}>
                  <h3 className="history__folder-label">
                    <IconFolder size={13} />
                    <span>{folder.name}</span>
                    <span className="history__folder-count">{items.length}</span>
                  </h3>
                  <ul className="history__sublist">{items.map(renderItem)}</ul>
                </section>
              ))}
              {uncategorized.length ? (
                <section className="history__folder-group" aria-label="未分类">
                  <h3 className="history__folder-label">
                    <span>未分类</span>
                    <span className="history__folder-count">{uncategorized.length}</span>
                  </h3>
                  <ul className="history__sublist">{uncategorized.map(renderItem)}</ul>
                </section>
              ) : null}
            </>
          ) : (
            <ul className="history__sublist">{sessions.map(renderItem)}</ul>
          )}
        </div>
      </aside>
    </div>
  )
}
