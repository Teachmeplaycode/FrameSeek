import React, { useEffect, useMemo, useRef, useState } from 'react'
import { IconClose, IconSearch } from './Icons'
import { searchGlobal } from '../api/client'
import {
  buildCommandItems,
  buildRemoteCommandItems,
  createDebouncedSearchRunner,
  filterCommandItems,
  groupCommandItems,
  highlightSegments,
} from '../lib/commandPalette'
import { searchStudyMistakes } from '../lib/studySearch'
import { THEME_LABEL } from '../lib/theme'
import '../styles/command-palette.css'

function HighlightText({ text, query }) {
  const parts = useMemo(() => highlightSegments(text, query), [text, query])
  if (!parts.length) return null
  return parts.map((part, i) => (
    part.match
      ? <mark key={i} className="command-palette__mark">{part.text}</mark>
      : <React.Fragment key={i}>{part.text}</React.Fragment>
  ))
}

export default function CommandPalette({
  open,
  onClose,
  sessions = [],
  folders = [],
  chapters = [],
  activeSessionId = null,
  themeChoice = 'system',
  publicDemo = false,
  studyNavEnabled = null,
  destinations,
  onSelect,
}) {
  const dialogRef = useRef(null)
  const inputRef = useRef(null)
  const listRef = useRef(null)
  const itemRefs = useRef(new Map())
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [remoteState, setRemoteState] = useState({ query: '', items: [] })
  const [searching, setSearching] = useState(false)
  const publicDemoRef = useRef(publicDemo)
  publicDemoRef.current = publicDemo

  const runnerRef = useRef(null)
  if (!runnerRef.current) {
    runnerRef.current = createDebouncedSearchRunner({
      delay: 180,
      run: async (q, { signal }) => {
        const [remoteRes, mistakeRes] = await Promise.allSettled([
          searchGlobal(q, { limit: 8, signal }),
          publicDemoRef.current ? Promise.resolve([]) : searchStudyMistakes(q, { limit: 6 }),
        ])
        const data = remoteRes.status === 'fulfilled' && remoteRes.value ? remoteRes.value : {}
        const mistakes = mistakeRes.status === 'fulfilled' && Array.isArray(mistakeRes.value) ? mistakeRes.value : []
        return buildRemoteCommandItems({
          messages: Array.isArray(data.messages) ? data.messages : [],
          notes: Array.isArray(data.notes) ? data.notes : [],
          mistakes,
        })
      },
      onLoading: (busy) => setSearching(busy),
      onResult: (items, q) => {
        setRemoteState({ query: q || '', items: Array.isArray(items) ? items : [] })
      },
      onError: (_err, q) => {
        setRemoteState({ query: q || '', items: [] })
      },
    })
  }

  const allItems = useMemo(
    () => buildCommandItems({
      sessions,
      folders,
      chapters,
      activeSessionId,
      themeLabel: THEME_LABEL[themeChoice] || '跟随系统',
      publicDemo,
      studyNavEnabled,
      destinations,
    }),
    [sessions, folders, chapters, activeSessionId, themeChoice, publicDemo, studyNavEnabled, destinations],
  )

  const trimmedQuery = query.trim()
  const localFiltered = useMemo(() => filterCommandItems(allItems, query), [allItems, query])
  const remoteItems = trimmedQuery && remoteState.query === trimmedQuery ? remoteState.items : []
  const mergedItems = useMemo(
    () => (trimmedQuery ? [...remoteItems, ...localFiltered] : localFiltered),
    [trimmedQuery, remoteItems, localFiltered],
  )
  const groups = useMemo(() => groupCommandItems(mergedItems), [mergedItems])
  const filtered = useMemo(() => groups.flatMap((group) => group.items), [groups])
  const indexById = useMemo(() => new Map(filtered.map((item, idx) => [item.id, idx])), [filtered])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined
    if (open) {
      setQuery('')
      setActiveIndex(0)
      setRemoteState({ query: '', items: [] })
      setSearching(false)
      if (!dialog.open) dialog.showModal()
      requestAnimationFrame(() => inputRef.current?.focus())
    } else {
      runnerRef.current?.cancel()
      setRemoteState({ query: '', items: [] })
      if (dialog.open) dialog.close()
    }
    return undefined
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    if (!trimmedQuery) {
      runnerRef.current?.cancel()
      setRemoteState({ query: '', items: [] })
      return undefined
    }
    runnerRef.current?.schedule(trimmedQuery)
    return () => {
      runnerRef.current?.cancel()
    }
  }, [open, trimmedQuery])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  useEffect(() => {
    if (!open || !filtered.length) return
    const clamped = Math.min(activeIndex, filtered.length - 1)
    if (clamped !== activeIndex) {
      setActiveIndex(clamped)
      return
    }
    if (clamped === 0 && listRef.current) {
      listRef.current.scrollTop = 0
      return
    }
    const activeItem = filtered[clamped]
    itemRefs.current.get(activeItem.id)?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, filtered, open])

  const runItem = (item) => {
    if (!item) return
    runnerRef.current?.cancel()
    onClose?.()
    onSelect?.(item.payload)
  }

  const handleKeyDown = (e) => {
    if (e.nativeEvent?.isComposing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (filtered.length) setActiveIndex((idx) => (idx + 1) % filtered.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (filtered.length) setActiveIndex((idx) => (idx - 1 + filtered.length) % filtered.length)
    } else if (e.key === 'Enter') {
      if (filtered[activeIndex]) {
        e.preventDefault()
        runItem(filtered[activeIndex])
      }
    }
  }

  const activeItemId = filtered[activeIndex]?.id

  return (
    <dialog
      ref={dialogRef}
      className="command-palette"
      aria-label="全局快捷搜索"
      onCancel={(e) => {
        e.preventDefault()
        onClose?.()
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose?.()
      }}
    >
      <div className="command-palette__header">
        <IconSearch className="command-palette__icon" size={16} />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls="command-palette-listbox"
          aria-activedescendant={activeItemId ? `cmd-opt-${activeItemId}` : undefined}
          aria-autocomplete="list"
          className="command-palette__input"
          placeholder="搜索会话、消息正文、笔记、错题、章节或操作…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        {searching ? <span className="command-palette__status" role="status">检索中…</span> : null}
        {query ? (
          <button
            type="button"
            className="command-palette__clear"
            aria-label="清空搜索"
            onClick={() => {
              setQuery('')
              inputRef.current?.focus()
            }}
          >
            <IconClose size={14} />
          </button>
        ) : null}
        <kbd className="command-palette__kbd">Esc</kbd>
      </div>

      <div ref={listRef} id="command-palette-listbox" role="listbox" className="command-palette__list">
        {groups.length ? (
          groups.map((group) => (
            <div key={group.id} className="command-palette__group">
              <div className="command-palette__group-label">{group.label}</div>
              {group.items.map((item) => {
                const idx = indexById.get(item.id)
                const active = idx === activeIndex
                return (
                  <button
                    key={item.id}
                    id={`cmd-opt-${item.id}`}
                    ref={(el) => {
                      if (el) itemRefs.current.set(item.id, el)
                      else itemRefs.current.delete(item.id)
                    }}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-active={active || undefined}
                    className="command-palette__item"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => runItem(item)}
                  >
                    <span className="command-palette__item-main">
                      <span className="command-palette__item-title">
                        <HighlightText text={item.title} query={trimmedQuery} />
                      </span>
                      {item.subtitle ? (
                        <span className="command-palette__item-sub">
                          <HighlightText text={item.subtitle} query={trimmedQuery} />
                        </span>
                      ) : null}
                    </span>
                    {item.meta ? <span className="command-palette__item-meta">{item.meta}</span> : null}
                  </button>
                )
              })}
            </div>
          ))
        ) : searching ? (
          <div className="command-palette__empty">正在跨会话检索「{query}」…</div>
        ) : (
          <div className="command-palette__empty">没有找到与「{query}」匹配的消息、笔记、错题、会话或操作</div>
        )}
      </div>

      <div className="command-palette__footer">
        <div className="command-palette__hints">
          <span className="command-palette__hint"><kbd className="command-palette__kbd">↑↓</kbd> 选择</span>
          <span className="command-palette__hint"><kbd className="command-palette__kbd">↵</kbd> 打开</span>
        </div>
        <span>共 {filtered.length} 项</span>
      </div>
    </dialog>
  )
}
