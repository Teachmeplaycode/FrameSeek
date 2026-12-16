import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, ListTree, PencilLine } from 'lucide-react'
import { noteBlocks } from './markdown.mjs'
import NoteContent from './NoteContent'
import NoteEmbed from '../embeds/NoteEmbed'
import './editor.css'

// Keep positions in this window only. Identical filenames in different roots
// must never share state. The source and reader have different scroll scales.
const positions = new Map()
function useScrollMemory(ref, key) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.scrollTop = positions.get(key) ?? 0
    return () => {
      positions.delete(key)
      positions.set(key, el.scrollTop)
      if (positions.size > 100) positions.delete(positions.keys().next().value)
    }
  }, [key, ref])
}

function Contents({ headings, reader }) {
  const menu = useRef()
  if (!headings.length) return null
  return <details ref={menu} className="note-toc"
    onKeyDown={event => { if (event.key === 'Escape') menu.current.open = false }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) menu.current.open = false }}>
    <summary aria-label="章节目录" title="章节目录"><ListTree size={17}/></summary>
    <nav aria-label="章节目录">{headings.map(({ title, level, offset }) =>
      <button type="button" key={offset} style={{ '--level': level }} onClick={() => {
        const node = reader.current.querySelector('[data-heading="' + offset + '"]')
        node?.scrollIntoView({ block: 'start' })
        menu.current.open = false
      }}>{title || '未命名章节'}</button>)}</nav>
  </details>
}

function Reader({ value, onChange, inputRef, live, readOnly, identity, ...props }) {
  const reader = useRef()
  useScrollMemory(reader, identity + '/read')
  // Freeze just the block boundaries while typing. React keeps the native
  // textarea mounted even when a blank line or a fence changes the parse.
  const [active, setActive] = useState(null)
  const source = active?.original ?? value
  const layout = useMemo(() => noteBlocks(source), [source])
  const { blocks, headings } = layout
  const finish = () => setActive(null)
  const edit = (block, index) => {
    if (!live || readOnly) return
    const delta = active && index > active.index ? value.length - active.original.length : 0
    const start = block.start + delta
    const end = block.end + delta
    const next = active ? noteBlocks(value) : layout
    const target = next.blocks.findIndex(item => item.start <= start && item.end >= end)
    if (target !== -1 || !next.blocks.length) {
      setActive({ index: Math.max(0, target), original: value })
    } else finish()
  }
  const current = active && blocks[active.index]
  const start = current?.start ?? 0
  const end = active && current ? value.length - (active.original.length - current.end) : value.length
  const part = value.slice(start, end)
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!active || !el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [active, inputRef])
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!active || !el) return
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 'px'
  }, [active, inputRef, part])
  const saved = value === props.document.text.replace(/\r\n?/g, '\n')
  if (/\.canvas$/i.test(props.document.path)) {
    return <div className="note-preview"><div ref={reader} className="lib-reader">
      <NoteEmbed kind="canvas" standalone code={value} {...props} onReplace={!readOnly && onChange}/>
    </div></div>
  }
  return <div className="note-preview">
    <Contents headings={headings} reader={reader}/>
    <div ref={reader} className="lib-reader">
      <article>
        {live && !blocks.length && !active && <button type="button" className="note-empty"
          disabled={readOnly} onClick={() => edit({ start: 0, end: value.length }, 0)}>开始写笔记</button>}
        {(active && !blocks.length ? [{ start: 0 }] : blocks).map((block, i) => {
          const editing = active?.index === i
          // Boundaries in the frozen layout refer to the pre-edit draft.
          const shift = active && i > active.index ? value.length - source.length : 0
          return <div className="note-paragraph" key={block.start} data-heading={block.heading?.offset}
            data-source-start={editing ? undefined : block.start + shift}
            data-source-end={editing ? undefined : block.end + shift}
            role={block.heading && !editing ? 'heading' : undefined}
            aria-level={!editing ? block.heading?.level : undefined} data-level={block.heading?.level}
            data-editable={live && !readOnly && !editing || undefined}
            onClick={event => {
              if (editing || event.target.closest('a, button, .note-media, .note-embed') || !window.getSelection()?.isCollapsed) return
              edit(block, i)
            }}>
            {editing ? <div className="note-current">
              <textarea ref={inputRef} className="lib-source" aria-label="笔记源码" spellCheck={false}
                readOnly={readOnly} data-offset={start} value={part}
                onChange={event => onChange(value.slice(0, start) + event.target.value + value.slice(end))}
                onKeyDown={event => {
                  if (!event.nativeEvent.isComposing && (event.key === 'Escape' ||
                    (event.key === 'Enter' && (event.ctrlKey || event.metaKey)))) {
                    event.preventDefault()
                    finish()
                  }
                }}/>
              <button type="button" aria-label="完成本段" title="完成本段" onClick={finish}><Check size={16}/></button>
              {part.trim() && <div className="note-inline-preview" aria-label="本段预览">
                {noteBlocks(part).blocks.map(item => <div key={item.start}
                  data-source-start={start + item.start} data-source-end={start + item.end}>
                  <NoteContent block={item} {...props} onExcerpt={null}/>
                </div>)}
              </div>}
            </div> : <>
              {live && !readOnly && <button type="button" className="note-activate" aria-label={'编辑第 ' + (i + 1) + ' 段'}
                title="编辑此段" onClick={() => edit(block, i)}><PencilLine size={15}/></button>}
              <NoteContent block={block} {...props} saved={saved}
                onExcerpt={!active && props.onExcerpt}
                onReplace={!active && !readOnly && (next => {
                  if (block.text === value.slice(block.start, block.end)) {
                    onChange(value.slice(0, block.start) + next + value.slice(block.end))
                  }
                })}/>
            </>}
          </div>
        })}
      </article>
    </div>
  </div>
}

export default function NoteEditor({ document, mode, value, onChange, onSave, inputRef, readOnly, ...callbacks }) {
  const local = useRef()
  const input = inputRef || local
  const identity = JSON.stringify([document.rootId, document.documentId])
  const source = mode === 'edit' || mode === 'split'
  useScrollMemory(input, identity + (source ? '/source' : '/inactive'))
  return <div className="note-editor" data-mode={mode} onKeyDown={event => {
    if (onSave && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.stopPropagation()
      event.preventDefault()
      if (!readOnly && !event.nativeEvent.isComposing) onSave()
    }
  }}>
    {source && <textarea key={identity} className="lib-source" aria-label="笔记源码" spellCheck={false}
      value={value} ref={input} readOnly={readOnly} onChange={event => onChange(event.target.value)}/>}
    {mode !== 'edit' && <Reader key={identity + mode} identity={identity} inputRef={input}
      live={mode === 'live'} readOnly={readOnly} document={document} value={value} onChange={onChange} {...callbacks}/>}
  </div>
}
