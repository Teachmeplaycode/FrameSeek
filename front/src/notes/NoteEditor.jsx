import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import BackupExport, { useBackupExport } from '../storage/BackupExport'
import { getHealth, getNotes, notesExportUrl, notesImageUrl, saveNoteBoard } from '../api/client'
import { hostedLibrary, localBrowserLibrary } from '../library/hosted'
import SaveToLibraryDialog from '../library/SaveToLibraryDialog'
import { studyScope } from '../hooks/useStudySession'
import { IconArrowLeft } from '../components/Icons'
import PreviewDialog from '../components/PreviewDialog'
import LiquidIndicator from '../components/LiquidIndicator'
import MoreMenu from '../components/MoreMenu'
import { formatShortcut, modKeyLabel } from '../lib/platform'
import { captureWindowOrigin } from '../lib/window-motion'
import { BlockEdit, BlockView, clock } from './blocks'
import { bounds, defaultBoard, documentOrder, flow, readingOrder, reindexDocumentOrder, settleRevision } from './layout'
import '../styles/terminal.css'
import './notes.css'

const MIN_ZOOM = 0.15
const READABLE = 0.45 // a board that is too wide for the window is not shrunk any further when it is opened
const MAX_ZOOM = 3
const MIN_W = 160
const SAVE_DELAY = 800 // ms after the last change
const HISTORY = 60
const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
const TYPE_LABEL = { title: '标题', section: '小节', figure: '图片', mindmap: '思维导图', text: '文字' }

// The note editor (#/notes/<jobId>): the agent's note laid out on an endless canvas. Drag the
// background (or scroll) to move around, ⌘/Ctrl + scroll or the buttons to zoom; drag a block to
// move it, its corner to resize it, double-click to edit it. Changes save by themselves; the export
// and the printout read the blocks top to bottom, left to right.
export default function NoteEditor({ jobId }) {
  const [state, setState] = useState({ loading: true, error: '', note: null })
  const waiting = useRef('failed') // how the message is marked when there is no note to show
  const [board, setBoard] = useState(null)
  const [viewMode, setViewMode] = useState('document') // document (WYSIWYG export layout) | canvas
  const [selected, setSelected] = useState(null)
  const [editing, setEditing] = useState(null)
  const [saveState, setSaveState] = useState('saved') // saved | pending | saving | error
  const canvasRef = useRef(null)
  const modeSwitchRef = useRef(null)
  const docItemRefs = useRef({})
  const blockRefs = useRef({})
  const heights = useRef({})
  const past = useRef([])
  const future = useRef([])
  const saveTimer = useRef(0)
  const latest = useRef(null)
  const revision = useRef(null)
  const saving = useRef(null)
  const conflicted = useRef(false)
  const [needsFlow, setNeedsFlow] = useState(false)

  // ---- load --------------------------------------------------------------------------------
  useEffect(() => {
    let stopped = false
    getNotes(jobId).then((r) => {
      if (stopped) return
      if (r.status !== 'done' || !r.note) {
        waiting.current = r.status === 'running' ? 'now' : 'none'
        setState({ loading: false, error: r.status === 'running' ? '笔记还在生成，请稍后刷新。' : '这个视频还没有生成笔记：回到工作台的「笔记」里先生成。', note: null })
        return
      }
      setState({ loading: false, error: '', note: r.note })
      revision.current = r.revision || null
      document.title = `${r.note.title} · 笔记`
      if (r.board?.blocks) {
        setBoard({ ...r.board, version: 1, viewport: r.board.viewport || { x: 40, y: 40, zoom: 0.8 }, blocks: r.board.blocks })
        if (r.board.needs_measure) setNeedsFlow(true)
      }
      else {
        setBoard(defaultBoard(r.note))
        setNeedsFlow(true) // place the blocks again once their real heights are known
      }
    }).catch((err) => { if (!stopped) setState({ loading: false, error: err.message, note: null }) })
    return () => { stopped = true }
  }, [jobId])

  // Real heights (unscaled: offsetHeight ignores the canvas transform), for flow, fit and export.
  const measure = useCallback(() => {
    for (const [id, el] of Object.entries(blockRefs.current)) if (el) heights.current[id] = el.offsetHeight
  }, [])
  useLayoutEffect(measure)

  // ---- save ----------------------------------------------------------------------------------
  const save = useCallback(async () => {
    clearTimeout(saveTimer.current)
    saveTimer.current = 0
    if (conflicted.current) return false
    if (saving.current) return saving.current
    if (!latest.current) return true
    saving.current = (async () => {
      let sent
      setSaveState('saving')
      try {
        do {
          sent = latest.current
          const result = await saveNoteBoard(jobId, sent, revision.current)
          revision.current = result.revision || revision.current
        } while (latest.current !== sent)
        setSaveState('saved')
        return true
      } catch (err) {
        conflicted.current = err.status === 409
        setSaveState(conflicted.current ? 'conflict' : 'error')
        return false
      }
    })()
    try { return await saving.current } finally { saving.current = null }
  }, [jobId])
  const schedule = useCallback((b) => {
    latest.current = b
    if (conflicted.current) return
    setSaveState('pending')
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(save, SAVE_DELAY)
  }, [save])
  useEffect(() => {
    const flush = () => { if (saveTimer.current) save() }
    window.addEventListener('beforeunload', flush)
    return () => window.removeEventListener('beforeunload', flush)
  }, [save])

  // Every content change goes through here: history for undo, then a save.
  const commit = useCallback((next, { history = true } = {}) => {
    setBoard((prev) => {
      const b = typeof next === 'function' ? next(prev) : next
      if (history && prev) {
        past.current = [...past.current.slice(-HISTORY + 1), prev.blocks]
        future.current = []
      }
      schedule(b)
      return b
    })
  }, [schedule])
  const setViewport = useCallback((fn) => setBoard((b) => {
    const next = { ...b, viewport: fn(b.viewport) }
    schedule(next)
    return next
  }), [schedule])

  // First open: wait for the pictures, measure, place everything without overlaps, fit to screen.
  useEffect(() => {
    if (!needsFlow || !board || viewMode !== 'canvas') return
    let stopped = false
    const imgs = [...(canvasRef.current?.querySelectorAll('img') || [])]
    const ready = Promise.race([Promise.all(imgs.map((i) => (i.complete ? null : i.decode().catch(() => null)))), new Promise((r) => setTimeout(r, 2500))])
    ready.then(() => requestAnimationFrame(() => {
      if (stopped) return
      measure()
      setNeedsFlow(false)
      const fitNewBoard = !board.needs_measure
      commit((b) => {
        const { needs_measure, changed_blocks, ...copy } = b
        return { ...copy, blocks: needs_measure ? settleRevision(b.blocks, heights.current, changed_blocks) : flow(b.blocks, heights.current) }
      }, { history: false })
      if (fitNewBoard) requestAnimationFrame(() => fit())
    }))
    return () => { stopped = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsFlow, board === null, viewMode])

  // ---- view: pan and zoom ---------------------------------------------------------------------
  const zoomAt = useCallback((factor, cx, cy) => setViewport((v) => {
    const zoom = clamp(v.zoom * factor, MIN_ZOOM, MAX_ZOOM)
    const k = zoom / v.zoom
    return { zoom, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k }
  }), [setViewport])
  const zoomCenter = (factor) => {
    const r = canvasRef.current.getBoundingClientRect()
    zoomAt(factor, r.width / 2, r.height / 2)
  }
  const fit = useCallback(() => {
    const el = canvasRef.current
    if (!el) return
    setBoard((b) => {
      if (!b) return b
      measure()
      // A note reads like a page: fit its width, start at the top, scroll down from there.
      const box = bounds(b.blocks, heights.current)
      const pad = el.clientWidth < 760 ? 20 : 48
      const zoom = clamp((el.clientWidth - pad * 2) / box.w, READABLE, 1)
      const next = { ...b, viewport: { zoom, x: pad - box.x * zoom + Math.max(0, el.clientWidth - pad * 2 - box.w * zoom) / 2, y: pad - box.y * zoom } }
      schedule(next)
      return next
    })
  }, [measure, schedule])
  // A block is written in at its natural size, whatever the zoom; move the canvas until all of it shows.
  useLayoutEffect(() => {
    const form = editing && viewMode === 'canvas' && blockRefs.current[editing]?.querySelector('.nb-edit')
    if (!form) return
    const view = canvasRef.current.getBoundingClientRect()
    const box = form.getBoundingClientRect()
    const shift = (start, end, from, to) => (end > to ? Math.max(from - start, to - end) : start < from ? from - start : 0)
    const dx = shift(box.left, box.right, view.left + 24, view.right - 24)
    const dy = shift(box.top, box.bottom, view.top + 24, view.bottom - 24)
    if (dx || dy) setViewport((v) => ({ ...v, x: v.x + dx, y: v.y + dy }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, viewMode])
  // Wheel: zoom with ⌘/Ctrl (and trackpad pinch, which arrives as ctrl+wheel), pan otherwise.
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return undefined
    const onWheel = (e) => {
      if (e.target.closest('.nb-edit')) return
      e.preventDefault()
      const r = el.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.0025), e.clientX - r.left, e.clientY - r.top)
      else setViewport((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAt, setViewport, viewMode, board === null]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- pointer: pan the background, move or resize a block ------------------------------------------
  const gesture = useRef(null)
  const onPointerDown = (e) => {
    if (e.button !== 0 || editing) return
    const blockEl = e.target.closest('[data-block]')
    const resize = e.target.closest('[data-resize]')
    const v = board.viewport
    if (!blockEl) {
      setSelected(null)
      gesture.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, x: v.x, y: v.y }
    } else {
      const id = blockEl.dataset.block
      const b = board.blocks.find((x) => x.id === id)
      setSelected(id)
      gesture.current = { kind: resize ? 'resize' : 'move', id, sx: e.clientX, sy: e.clientY, x: b.x, y: b.y, w: b.w, before: board.blocks, moved: false }
    }
    gesture.current.pointer = e.pointerId
  }
  // Take the pointer only once it moves: a still press stays a click (or a double-click to edit).
  const capture = (e, g) => {
    if (!g.captured) { canvasRef.current.setPointerCapture?.(g.pointer); g.captured = true }
  }
  const onPointerMove = (e) => {
    const g = gesture.current
    if (!g) return
    const dx = e.clientX - g.sx
    const dy = e.clientY - g.sy
    if (g.kind === 'pan') {
      capture(e, g)
      setBoard((b) => ({ ...b, viewport: { ...b.viewport, x: g.x + dx, y: g.y + dy } }))
      return
    }
    if (!g.moved && Math.hypot(dx, dy) < 3) return
    capture(e, g)
    g.moved = true
    const z = board.viewport.zoom
    setBoard((b) => ({ ...b, blocks: b.blocks.map((x) => (x.id !== g.id ? x
      : g.kind === 'move' ? { ...x, x: Math.round(g.x + dx / z), y: Math.round(g.y + dy / z) }
        : { ...x, w: Math.max(MIN_W, Math.round(g.w + dx / z)) })) }))
  }
  const onPointerUp = () => {
    const g = gesture.current
    gesture.current = null
    if (!g) return
    if (g.kind === 'pan') schedule({ ...board })
    else if (g.moved) {
      past.current = [...past.current.slice(-HISTORY + 1), g.before]
      future.current = []
      schedule(board)
    }
  }

  // ---- edit, add, delete, reorder, undo --------------------------------------------------------------
  const patch = (id, change) => commit((b) => ({ ...b, blocks: b.blocks.map((x) => (x.id === id ? { ...x, ...change } : x)) }))
  const remove = (id) => {
    commit((b) => {
      const remaining = b.blocks.filter((x) => x.id !== id)
      return { ...b, blocks: viewMode === 'document' ? reindexDocumentOrder(documentOrder(remaining)) : remaining }
    })
    setSelected(null)
    if (editing === id) setEditing(null)
  }
  const moveBlock = (id, delta) => {
    commit((b) => {
      const ordered = documentOrder(b.blocks)
      const idx = ordered.findIndex((x) => x.id === id)
      const target = idx + delta
      if (idx < 0 || target < 0 || target >= ordered.length) return b
      const next = [...ordered]
      ;[next[idx], next[target]] = [next[target], next[idx]]
      return { ...b, blocks: reindexDocumentOrder(next) }
    })
  }
  const insertTextAfter = (afterId = null) => {
    const id = `text-${Date.now().toString(36)}`
    commit((b) => {
      const ordered = documentOrder(b.blocks)
      const fresh = { id, type: 'text', x: 0, y: 0, w: 760, text: '' }
      const idx = afterId ? ordered.findIndex((x) => x.id === afterId) : ordered.length - 1
      const next = [...ordered]
      next.splice(idx >= 0 ? idx + 1 : ordered.length, 0, fresh)
      return { ...b, blocks: reindexDocumentOrder(next) }
    })
    setSelected(id)
    setEditing(id)
  }
  const addText = () => {
    if (viewMode === 'document') {
      insertTextAfter(selected)
      return
    }
    const el = canvasRef.current
    const v = board.viewport
    const id = `text-${Date.now().toString(36)}`
    const x = Math.round((el.clientWidth / 2 - v.x) / v.zoom - 160)
    const y = Math.round((el.clientHeight / 2 - v.y) / v.zoom - 40)
    commit((b) => ({ ...b, blocks: [...b.blocks, { id, type: 'text', x, y, w: 320, text: '' }] }))
    setSelected(id)
    setEditing(id)
  }
  const syncDocOrderToExport = () => {
    commit((b) => ({ ...b, blocks: reindexDocumentOrder(documentOrder(b.blocks)) }))
  }
  const relayout = () => {
    measure()
    commit((b) => ({ ...b, blocks: flow(b.blocks, heights.current) }))
    requestAnimationFrame(() => fit())
  }
  const switchMode = (nextMode) => {
    if (nextMode === viewMode) return
    setEditing(null)
    setViewMode(nextMode)
    if (nextMode === 'canvas') {
      requestAnimationFrame(() => fit())
    }
  }
  const scrollToBlock = (id) => {
    setSelected(id)
    docItemRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  const undo = useCallback(() => {
    if (!past.current.length) return
    setBoard((b) => {
      future.current = [b.blocks, ...future.current]
      const next = { ...b, blocks: past.current.pop() }
      schedule(next)
      return next
    })
  }, [schedule])
  const redo = useCallback(() => {
    if (!future.current.length) return
    setBoard((b) => {
      past.current = [...past.current, b.blocks]
      const next = { ...b, blocks: future.current.shift() }
      schedule(next)
      return next
    })
  }, [schedule])
  useEffect(() => {
    const onKey = (e) => {
      if (editing || e.target.closest?.('input, textarea')) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo() }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo() }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && selected) { e.preventDefault(); remove(selected) }
      else if (e.key === 'Enter' && selected && !e.target.closest?.('button, a')) { e.preventDefault(); setEditing(selected) }
      else if (e.key === 'Escape') setSelected(null)
      else if (mod && (e.key === '=' || e.key === '+') && viewMode === 'canvas') { e.preventDefault(); zoomCenter(1.2) }
      else if (mod && e.key === '-' && viewMode === 'canvas') { e.preventDefault(); zoomCenter(1 / 1.2) }
      else if (mod && e.key === '0' && viewMode === 'canvas') { e.preventDefault(); fit() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const exportMarkdown = async () => {
    if (!await save()) return
    window.location.href = notesExportUrl(jobId)
  }
  const [shown, setShown] = useState(null)
  const previewExport = async (kind, control) => {
    const entranceOrigin = captureWindowOrigin(control)
    if (!await save()) return // the export reads the saved board
    setShown({ kind, entranceOrigin, src: kind === 'image' ? notesImageUrl(jobId) : `${notesExportUrl(jobId)}?preview=1&t=${Date.now()}` })
  }
  const print = async () => {
    if (!await save()) return
    window.print()
  }
  const goBack = async () => {
    if (saveTimer.current) await save()
    if (window.history.length > 1) {
      window.history.back()
    } else {
      window.location.hash = ''
    }
  }

  const backup = useBackupExport({ url: notesExportUrl(jobId), beforeRead: save })
  const [libState, setLibState] = useState({ busy: false, saved: '', error: '', api: null })
  const openSaveToLibrary = async () => {
    if (libState.busy) return
    setLibState((s) => ({ ...s, busy: true, error: '' }))
    try {
      await save()
      let lib = window.frameSeekDesktop?.library || null
      if (!lib) {
        const health = await getHealth()
        if (health?.public) {
          lib = hostedLibrary({
            user: health.user || null,
            studyScope: studyScope(health),
            libraryEnabled: health.library_enabled === true,
          }, () => {})
        } else if (health?.local_library_enabled) {
          lib = localBrowserLibrary()
        }
      }
      if (!lib) throw new Error('本地笔记服务未就绪，请返回主页面查看。')
      setLibState((s) => ({ ...s, busy: false, api: lib, error: '' }))
    } catch (err) {
      setLibState((s) => ({ ...s, busy: false, error: err?.message || '无法打开本地笔记目录' }))
    }
  }

  if (state.loading || state.error || !board) {
    return (
      <div className="nb-page nb-page--message">
        <section className="term ink nb-message">
          <header className="term__head"><span className="term__name">笔记</span></header>
          <ul className="term__log"><li data-state={state.loading ? 'now' : waiting.current}>{state.loading ? '正在打开笔记…' : state.error}</li></ul>
          <div className="term__foot"><button type="button" className="term__run" onClick={goBack}><span>返回</span></button></div>
        </section>
      </div>
    )
  }

  const v = board.viewport
  const docBlocks = documentOrder(board.blocks)
  const tocItems = docBlocks.filter((b) => b.type === 'section' || b.type === 'mindmap')
  const pictures = docBlocks.filter((b) => b.type === 'figure').length
  const savedLabel = { saved: '已保存', pending: '有改动', saving: '保存中…', error: '保存失败，请重试', conflict: '版本已更新，保存已暂停' }[saveState]
  const savedMark = { saved: 'done', pending: 'now', saving: 'now' }[saveState] || 'failed'
  const canvas = viewMode === 'canvas'
  return (
    <div className="nb-page" data-mode={viewMode}>
      <header className="nb-bar">
        <button type="button" className="icon-btn nb-bar__back" onClick={goBack} aria-label="返回" title="返回上一页"><IconArrowLeft size={18} /></button>
        <strong>{state.note.title}</strong>
        <div ref={modeSwitchRef} className="nb-modes" role="tablist" aria-label="编辑视图">
          <LiquidIndicator containerRef={modeSwitchRef} activeKey={viewMode} axis="horizontal" />
          <button type="button" role="tab" aria-selected={!canvas} onClick={() => switchMode('document')}>文档排版</button>
          <button type="button" role="tab" aria-selected={canvas} onClick={() => switchMode('canvas')}>自由画布</button>
        </div>
        <div className="nb-bar__tools">
          <button type="button" className="btn btn--ghost" onClick={addText}>添加文字</button>
          <button type="button" className="btn btn--ghost" onClick={(event) => previewExport('page', event.currentTarget)}>预览</button>
          <button type="button" className="btn btn--ghost" disabled={libState.busy} onClick={openSaveToLibrary}
            title={libState.error || (libState.saved ? `已保存到 ${libState.saved}` : '选择目录将当前笔记与配图保存到本地笔记库')}>
            {libState.busy ? '准备中…' : libState.saved ? '已加入本地笔记' : '加入到本地笔记'}
          </button>
          <MoreMenu label="更多操作" className="nb-more">
            <button type="button" role="menuitem" className="more-menu__item" data-narrow onClick={addText}>添加文字</button>
            <button type="button" role="menuitem" className="more-menu__item" data-narrow onClick={(event) => previewExport('page', event.currentTarget)}>预览</button>
            <button type="button" role="menuitem" className="more-menu__item" onClick={(event) => previewExport('image', event.currentTarget)}>存为长图</button>
            <button type="button" role="menuitem" className="more-menu__item" onClick={print}>打印 / PDF</button>
            <button type="button" role="menuitem" className="more-menu__item" disabled={backup.busy} onClick={backup.open}>备份笔记</button>
            {canvas
              ? <button type="button" role="menuitem" className="more-menu__item" onClick={relayout} title="按页面顺序重新排列标题、小节和图片">整理布局</button>
              : <button type="button" role="menuitem" className="more-menu__item" onClick={syncDocOrderToExport} title="将当前文档顺序写入导出数据，确保导出与当前视图完全一致">对齐导出顺序</button>}
          </MoreMenu>
          <button type="button" className="btn btn--dark" onClick={exportMarkdown}>导出 Markdown</button>
        </div>
      </header>

      {saveState === 'conflict' ? <div className="nb-conflict ink" role="alert"><span>笔记已在其他页面更新。此页改动尚未保存，请保留需要的内容后重新载入。</span>
        <button type="button" className="term__word" onClick={() => window.location.reload()}>重新载入</button>
      </div> : null}
      {backup.dialog}
      {libState.api ? (
        <SaveToLibraryDialog
          library={libState.api}
          jobId={jobId}
          defaultTitle={state.note.title}
          onSaved={(saved) => setLibState({ busy: false, saved: saved.path, error: '', api: null })}
          onClose={() => setLibState((s) => ({ ...s, api: null }))}
        />
      ) : null}

      {shown ? (
        <PreviewDialog title={shown.kind === 'image' ? '笔记长图' : '导出预览'} src={shown.src} entranceOrigin={shown.entranceOrigin}
          image={shown.kind === 'image'} onClose={() => setShown(null)}>
          <button type="button" className="btn btn--ghost" onClick={() => setShown(null)}>关闭</button>
          {shown.kind === 'image' && <BackupExport url={shown.src} name="笔记.png">备份长图</BackupExport>}
          {shown.kind === 'image'
            ? <a className="btn btn--dark" href={shown.src} download="笔记.png">下载长图</a>
            : <button type="button" className="btn btn--dark" onClick={exportMarkdown}>导出 Markdown</button>}
        </PreviewDialog>
      ) : null}

      {!canvas ? (
        <div className="nb-doc-shell">
          {tocItems.length > 0 ? (
            <aside className="nb-doc-outline ink" aria-label="笔记目录">
              <strong>目录</strong>
              <ol>
                {tocItems.map((item) => (
                  <li key={item.id} data-selected={selected === item.id || undefined}>
                    <button type="button" onClick={() => scrollToBlock(item.id)}>
                      <span>{item.type === 'mindmap' ? '思维导图' : item.title || '未命名小节'}</span>
                      {item.start != null ? <time>{clock(item.start)}</time> : null}
                    </button>
                  </li>
                ))}
              </ol>
            </aside>
          ) : null}
          <main className="nb-doc-scroll" onClick={(e) => { if (e.target === e.currentTarget) setSelected(null) }}>
            <article className="nb-doc-paper" aria-label="所见即所导文档编辑器">
              {docBlocks.map((b, idx) => (
                <section
                  key={b.id}
                  ref={(el) => { docItemRefs.current[b.id] = el }}
                  className="nb-doc-block"
                  data-type={b.type}
                  data-selected={selected === b.id || undefined}
                  data-editing={editing === b.id || undefined}
                  onClick={() => setSelected(b.id)}
                  onDoubleClick={() => { if (editing !== b.id) setEditing(b.id) }}
                >
                  {editing !== b.id ? (
                    <div className="nb-ops ink" role="group" aria-label={`${TYPE_LABEL[b.type]}操作`} onClick={(e) => e.stopPropagation()}>
                      <button type="button" className="term__word" onClick={() => setEditing(b.id)} title="编辑这一块">编辑</button>
                      <button type="button" className="term__word" disabled={idx === 0} onClick={() => moveBlock(b.id, -1)} title="上移" aria-label="上移">↑</button>
                      <button type="button" className="term__word" disabled={idx === docBlocks.length - 1} onClick={() => moveBlock(b.id, 1)} title="下移" aria-label="下移">↓</button>
                      <button type="button" className="term__word" onClick={() => insertTextAfter(b.id)} title="在下方插入文字块">+ 文字</button>
                      <button type="button" className="term__word" onClick={() => remove(b.id)} title="删除这一块" aria-label="删除这一块">删除</button>
                    </div>
                  ) : null}
                  {editing === b.id ? (
                    <BlockEdit block={b} kind={TYPE_LABEL[b.type]} onCancel={() => setEditing(null)} onDone={(change) => { patch(b.id, change); setEditing(null) }} />
                  ) : (
                    <BlockView block={b} />
                  )}
                </section>
              ))}
              <button type="button" className="btn btn--ghost nb-doc-append" onClick={() => insertTextAfter(null)}>在末尾添加一段</button>
            </article>
          </main>
        </div>
      ) : (
        <div ref={canvasRef} className="nb-canvas" style={{ '--grid': `${24 * v.zoom}px`, '--unzoom': Math.max(1, 1 / v.zoom), backgroundPosition: `${v.x}px ${v.y}px` }}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
          data-panning={gesture.current?.kind === 'pan' || undefined}>
          <div className="nb-world" style={{ transform: `translate(${v.x}px, ${v.y}px) scale(${v.zoom})` }}>
            {board.blocks.map((b) => (
              <div key={b.id} ref={(el) => { blockRefs.current[b.id] = el }} data-block={b.id} data-type={b.type}
                className={b.type === 'title' ? 'nb-block ink' : 'nb-block'} data-selected={selected === b.id || undefined} data-editing={editing === b.id || undefined}
                style={{ left: b.x, top: b.y, width: b.w }}
                onDoubleClick={() => { if (editing !== b.id) setEditing(b.id) }}>
                {editing === b.id ? (
                  <BlockEdit block={b} kind={TYPE_LABEL[b.type]} onCancel={() => setEditing(null)} onDone={(change) => { patch(b.id, change); setEditing(null) }} />
                ) : <BlockView block={b} />}
                {selected === b.id && editing !== b.id ? (
                  <>
                    <div className="nb-ops ink" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
                      <span>{TYPE_LABEL[b.type]}</span>
                      <button type="button" className="term__word" onClick={() => setEditing(b.id)}>编辑</button>
                      <button type="button" className="term__word" aria-label="删除这一块" onClick={() => remove(b.id)}>删除</button>
                    </div>
                    <span className="nb-block__resize" data-resize aria-hidden="true" />
                  </>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      )}

      <footer className="status-line ink">
        <span className="status-line__path">{canvas
          ? `拖动空白处移动 · ${modKeyLabel()} + 滚轮缩放 · 双击一块开始编辑 · ${formatShortcut('Z')} 撤销`
          : '预览和导出都按这里的顺序 · 双击一块开始编辑'}</span>
        {backup.error ? <span className="status-line__state" data-state="failed" role="alert">{backup.error}</span> : null}
        {canvas ? (
          <span className="nb-zoom">
            <button type="button" className="term__word" onClick={() => zoomCenter(1 / 1.2)} aria-label="缩小">-</button>
            <button type="button" className="term__word nb-zoom__value" onClick={fit} title={`适应宽度，回到顶部（${formatShortcut('0')}）`}>{Math.round(v.zoom * 100)}%</button>
            <button type="button" className="term__word" onClick={() => zoomCenter(1.2)} aria-label="放大">+</button>
          </span>
        ) : <span>{tocItems.filter((b) => b.type === 'section').length} 节{pictures ? ` ${pictures} 图` : ''}</span>}
        <span className="status-line__state nb-bar__save" data-state={savedMark} role="status">{savedLabel}</span>
      </footer>

      {/* What the printer (and "Save as PDF") gets: the blocks in reading order, as a document. */}
      <article className="nb-print" aria-hidden="true">
        {docBlocks.map((b) => <div key={b.id} className="nb-print__block" data-type={b.type}><BlockView block={b} /></div>)}
      </article>
    </div>
  )
}
