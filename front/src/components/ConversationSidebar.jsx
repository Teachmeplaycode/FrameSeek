import React, { useEffect, useMemo, useRef, useState } from 'react'
import { IconCheck, IconChevron, IconClose, IconEdit, IconFolder, IconFolderPlus, IconPlus, IconSearch } from './Icons'
import { SessionItem } from './SessionList'
import SnakeMark from './SnakeMark'
import Wordmark from './Wordmark'
import { useEscape } from '../lib/useEscape'
import { formatShortcut } from '../lib/platform'
import { groupSessionsByFolder, readCollapsedFolders, writeCollapsedFolders } from '../lib/sessionFolders'
import '../styles/desktop-sidebar.css'

const DOCKED_QUERY = '(min-width: 1100px)'
const SESSION_DRAG_MIME = 'text/x-frameseek-session'

export default function ConversationSidebar({
  open,
  onClose,
  sessions = [],
  folders = [],
  error,
  currentId,
  currentTitle,
  onNew,
  onOpen,
  onDelete,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveSession,
}) {
  const [overlay, setOverlay] = useState(false)
  const [collapsed, setCollapsed] = useState(() => readCollapsedFolders())
  const [filter, setFilter] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [renamingId, setRenamingId] = useState('')
  const [renameName, setRenameName] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [folderBusy, setFolderBusy] = useState(false)
  const [folderError, setFolderError] = useState('')
  const [draggingId, setDraggingId] = useState('')
  const [dropTarget, setDropTarget] = useState('')
  const closeRef = useRef(null)
  const createInputRef = useRef(null)
  const renameInputRef = useRef(null)

  useEffect(() => {
    const docked = window.matchMedia(DOCKED_QUERY)
    const update = () => setOverlay(!docked.matches)
    update()
    docked.addEventListener('change', update)
    return () => docked.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    if (open && overlay) closeRef.current?.focus({ preventScroll: true })
  }, [open, overlay])

  useEffect(() => {
    if (creating) createInputRef.current?.focus()
  }, [creating])

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [renamingId])

  useEscape(onClose, open && overlay)

  const pendingTitle = sessions.some((session) => session.id === currentId)
    ? ''
    : currentTitle?.trim() || (currentId ? '当前会话' : '')

  const normalizedFilter = filter.trim().toLowerCase()
  const visibleSessions = useMemo(
    () => (normalizedFilter
      ? sessions.filter((s) => `${s.title || ''} ${s.video_id || ''} ${s.last_question || ''}`.toLowerCase().includes(normalizedFilter))
      : sessions),
    [sessions, normalizedFilter],
  )

  const { folderGroups, uncategorized } = useMemo(
    () => groupSessionsByFolder(visibleSessions, folders),
    [visibleSessions, folders],
  )

  const draggingSession = useMemo(
    () => (draggingId ? sessions.find((s) => s.id === draggingId) || null : null),
    [draggingId, sessions],
  )

  const toggleCollapsed = (folderId) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(folderId)) next.delete(folderId)
      else next.add(folderId)
      writeCollapsedFolders(next)
      return next
    })
  }

  const expandFolder = (folderId) => {
    setCollapsed((prev) => {
      if (!prev.has(folderId)) return prev
      const next = new Set(prev)
      next.delete(folderId)
      writeCollapsedFolders(next)
      return next
    })
  }

  const submitCreate = async (e) => {
    e.preventDefault()
    const clean = newName.trim()
    if (!clean || !onCreateFolder || folderBusy) return
    setFolderBusy(true)
    setFolderError('')
    try {
      await onCreateFolder(clean)
      setNewName('')
      setCreating(false)
    } catch (err) {
      setFolderError(err.message || '创建文件夹失败')
    } finally {
      setFolderBusy(false)
    }
  }

  const submitRename = async (e, folderId) => {
    e.preventDefault()
    const clean = renameName.trim()
    if (!clean || !onRenameFolder || folderBusy) return
    setFolderBusy(true)
    setFolderError('')
    try {
      await onRenameFolder(folderId, clean)
      setRenamingId('')
      setRenameName('')
    } catch (err) {
      setFolderError(err.message || '重命名失败')
    } finally {
      setFolderBusy(false)
    }
  }

  const removeFolder = async (folderId) => {
    if (!onDeleteFolder || folderBusy) return
    setFolderBusy(true)
    setFolderError('')
    setConfirmDeleteId('')
    try {
      await onDeleteFolder(folderId)
    } catch (err) {
      setFolderError(err.message || '删除文件夹失败')
    } finally {
      setFolderBusy(false)
    }
  }

  const startDrag = (session) => (e) => {
    setDraggingId(session.id)
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData(SESSION_DRAG_MIME, session.id)
      e.dataTransfer.setData('text/plain', session.id)
    }
  }

  const endDrag = () => {
    setDraggingId('')
    setDropTarget('')
  }

  const allowDrop = (targetKey) => (e) => {
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    if (dropTarget !== targetKey) setDropTarget(targetKey)
  }

  const leaveDrop = (targetKey) => (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return
    if (dropTarget === targetKey) setDropTarget('')
  }

  const dropTo = (folderId, targetKey) => async (e) => {
    e.preventDefault()
    const sessionId = e.dataTransfer?.getData(SESSION_DRAG_MIME)
      || e.dataTransfer?.getData('text/plain')
      || draggingId
    setDropTarget('')
    setDraggingId('')
    if (!sessionId || !onMoveSession) return
    const targetSession = sessions.find((s) => s.id === sessionId)
    if ((targetSession?.folder_id || null) === (folderId || null)) return
    if (folderId) expandFolder(folderId)
    setFolderError('')
    try {
      await onMoveSession(sessionId, folderId)
    } catch (err) {
      setFolderError(err.message || '移动会话失败')
    }
  }

  const renderSession = (session) => (
    <SessionItem
      key={session.id}
      session={session}
      compact
      draggable={Boolean(onMoveSession)}
      dragging={draggingId === session.id}
      onDragStart={startDrag(session)}
      onDragEnd={endDrag}
      folders={folders}
      onMoveSession={onMoveSession}
      current={session.id === currentId}
      onOpen={onOpen}
      onDelete={onDelete}
    />
  )

  return (
    <>
      {open ? <div className="desktop-sidebar-backdrop" onClick={onClose} aria-hidden="true" /> : null}
      <aside id="desktop-conversations" className="desktop-sidebar" aria-label="会话侧栏" hidden={!open}>
        <header className="desktop-sidebar__header">
          <SnakeMark state="static" className="desktop-sidebar__mark" />
          <Wordmark className="desktop-sidebar__wordmark" />
          <button type="button" className="desktop-sidebar__close" ref={closeRef} onClick={onClose} aria-label="收起会话侧栏">
            <IconClose />
          </button>
        </header>

        <button type="button" className="desktop-sidebar__action desktop-sidebar__new" onClick={onNew}>
          <IconPlus />
          新会话
        </button>

        {sessions.length > 0 ? (
          <div className="desktop-sidebar__filter">
            <IconSearch size={13} className="desktop-sidebar__filter-icon" />
            <input
              type="search"
              value={filter}
              placeholder={`筛选会话… (${formatShortcut('K')})`}
              aria-label="筛选历史会话"
              onChange={(e) => setFilter(e.target.value)}
            />
            {filter ? (
              <button type="button" className="desktop-sidebar__folder-btn" aria-label="清空筛选" onClick={() => setFilter('')}>
                <IconClose size={11} />
              </button>
            ) : null}
          </div>
        ) : null}

        <section className="desktop-sidebar__recent" aria-labelledby="desktop-recent-conversations">
          <h2 id="desktop-recent-conversations" className="desktop-sidebar__title">
            最近会话
            <span className="desktop-sidebar__title-tools">
              {sessions.length ? <span className="desktop-sidebar__count" aria-hidden="true">{String(sessions.length).padStart(2, '0')}</span> : null}
              {onCreateFolder ? (
                <button
                  type="button"
                  className="desktop-sidebar__add-folder"
                  aria-label="新建文件夹"
                  title="新建文件夹"
                  onClick={() => {
                    setFolderError('')
                    setCreating((v) => !v)
                  }}
                >
                  <IconFolderPlus size={14} />
                </button>
              ) : null}
            </span>
          </h2>

          {creating ? (
            <form className="desktop-sidebar__folder-form" onSubmit={submitCreate}>
              <input
                ref={createInputRef}
                type="text"
                maxLength={40}
                value={newName}
                disabled={folderBusy}
                placeholder="输入文件夹名称…"
                aria-label="新文件夹名称"
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setCreating(false)
                    setNewName('')
                  }
                }}
              />
              <button type="submit" className="desktop-sidebar__folder-btn" aria-label="确认创建" disabled={!newName.trim() || folderBusy}>
                <IconCheck size={13} />
              </button>
              <button
                type="button"
                className="desktop-sidebar__folder-btn"
                aria-label="取消创建"
                onClick={() => {
                  setCreating(false)
                  setNewName('')
                }}
              >
                <IconClose size={12} />
              </button>
            </form>
          ) : null}

          {folderError ? <p className="desktop-sidebar__status" role="status">{folderError}</p> : null}
          {error ? <p className="desktop-sidebar__status" role="status">{error}</p> : null}

          {folderGroups.length > 0 ? (
            <div className="desktop-sidebar__folders">
              {folderGroups.map(({ folder, sessions: items }) => {
                const isCollapsed = collapsed.has(folder.id)
                const isEditing = renamingId === folder.id
                const isConfirmingDelete = confirmDeleteId === folder.id
                const hasCurrent = items.some((item) => item.id === currentId)
                const isDropTarget = dropTarget === folder.id
                return (
                  <div
                    key={folder.id}
                    className={`desktop-sidebar__folder ${isDropTarget ? 'is-drop-target' : ''}`}
                    data-collapsed={isCollapsed || undefined}
                    onDragOver={allowDrop(folder.id)}
                    onDragLeave={leaveDrop(folder.id)}
                    onDrop={dropTo(folder.id, folder.id)}
                  >
                    {isEditing ? (
                      <form className="desktop-sidebar__folder-form" onSubmit={(e) => submitRename(e, folder.id)}>
                        <input
                          ref={renameInputRef}
                          type="text"
                          maxLength={40}
                          value={renameName}
                          disabled={folderBusy}
                          aria-label="重命名文件夹"
                          onChange={(e) => setRenameName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation()
                              setRenamingId('')
                            }
                          }}
                        />
                        <button type="submit" className="desktop-sidebar__folder-btn" aria-label="保存名称" disabled={!renameName.trim() || folderBusy}>
                          <IconCheck size={13} />
                        </button>
                        <button type="button" className="desktop-sidebar__folder-btn" aria-label="取消重命名" onClick={() => setRenamingId('')}>
                          <IconClose size={12} />
                        </button>
                      </form>
                    ) : (
                      <div className="desktop-sidebar__folder-head" data-has-current={(isCollapsed && hasCurrent) || undefined}>
                        <button
                          type="button"
                          className="desktop-sidebar__folder-toggle"
                          aria-expanded={!isCollapsed}
                          onClick={() => toggleCollapsed(folder.id)}
                          onDoubleClick={(e) => {
                            e.preventDefault()
                            if (!onRenameFolder) return
                            setRenamingId(folder.id)
                            setRenameName(folder.name)
                          }}
                          title={folder.name}
                        >
                          <IconChevron size={12} className="desktop-sidebar__folder-chevron" />
                          <IconFolder size={13} className="desktop-sidebar__folder-icon" />
                          <span className="desktop-sidebar__folder-name">{folder.name}</span>
                          <span className="desktop-sidebar__folder-count">{String(items.length).padStart(2, '0')}</span>
                        </button>
                        <span className="desktop-sidebar__folder-actions">
                          {onRenameFolder ? (
                            <button
                              type="button"
                              className="desktop-sidebar__folder-btn"
                              aria-label={`重命名 ${folder.name}`}
                              title="重命名"
                              onClick={() => {
                                setRenamingId(folder.id)
                                setRenameName(folder.name)
                              }}
                            >
                              <IconEdit size={12} />
                            </button>
                          ) : null}
                          {onDeleteFolder ? (
                            isConfirmingDelete ? (
                              <button
                                type="button"
                                className="session-item__confirm"
                                onClick={() => removeFolder(folder.id)}
                                onBlur={() => setConfirmDeleteId('')}
                                autoFocus
                              >
                                确认删除
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="desktop-sidebar__folder-btn"
                                aria-label={`删除 ${folder.name}`}
                                title="删除文件夹（保留会话）"
                                onClick={() => setConfirmDeleteId(folder.id)}
                              >
                                <IconClose size={12} />
                              </button>
                            )
                          ) : null}
                        </span>
                      </div>
                    )}
                    {!isCollapsed ? (
                      items.length ? (
                        <ul className="desktop-sidebar__list desktop-sidebar__folder-list">
                          {items.map(renderSession)}
                        </ul>
                      ) : (
                        <p className="desktop-sidebar__folder-empty">拖动会话到这里</p>
                      )
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}

          {!error && !pendingTitle && !sessions.length && !folders.length ? (
            <p className="desktop-sidebar__status">还没有会话</p>
          ) : null}

          <div
            className={`desktop-sidebar__uncategorized ${dropTarget === 'uncategorized' ? 'is-drop-target' : ''}`}
            data-dragging-from-folder={Boolean(draggingSession?.folder_id) || undefined}
            onDragOver={folders.length ? allowDrop('uncategorized') : undefined}
            onDragLeave={folders.length ? leaveDrop('uncategorized') : undefined}
            onDrop={folders.length ? dropTo(null, 'uncategorized') : undefined}
          >
            {folders.length ? (
              <div className="desktop-sidebar__section-label">
                <span>{draggingSession?.folder_id ? '拖动到此处移出文件夹' : '未分类'}</span>
                {uncategorized.length ? (
                  <span className="desktop-sidebar__folder-count">{String(uncategorized.length).padStart(2, '0')}</span>
                ) : null}
              </div>
            ) : null}
            <ul className="desktop-sidebar__list">
              {pendingTitle ? (
                <li className="session-item desktop-sidebar__pending" data-current aria-current="true" title={pendingTitle}>
                  <span className="session-item__title">{pendingTitle}</span>
                </li>
              ) : null}
              {uncategorized.map(renderSession)}
            </ul>
          </div>
        </section>
      </aside>
    </>
  )
}
