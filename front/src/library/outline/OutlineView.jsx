import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight, BookOpen, ChevronDown, ChevronRight, FileText, GitBranch,
  GripVertical, ListTree, Pencil, Undo2, Video, X,
} from 'lucide-react'
import { applyEdit, parseOutline, previewEdit, selectedSections } from './outline.js'
import MediaDialog from './MediaDialog'
import './outline.css'

const toggle = (list, item) => list.includes(item) ? list.filter(n => n !== item) : [...list, item]
const unchanged = (edit, text, revision) => edit.text === text && Object.is(edit.revision, revision)

function EditDialog({ draft, stale, onCancel, onApply }) {
  const modal = useRef(null)
  const [edit, setEdit] = useState(draft)
  const { nodes } = useMemo(() => parseOutline(draft.text), [draft.text])
  const source = nodes.find(n => n.offset === draft.offset)
  const rename = 'title' in draft
  const options = nodes.filter(n => n.offset < source.offset || n.offset >= source.end)
  useEffect(() => {
    const dialog = modal.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  let plan, error
  try {
    plan = previewEdit(draft.text, draft.revision, edit)
  } catch (e) {
    error = e.message
  }
  return (
    <dialog ref={modal} className="outline-edit" aria-label="章节修改预览" onCancel={onCancel}>
      <div className="outline-row">
        <strong>{rename ? '修改标题' : '移动章节'}</strong>
        <button type="button" aria-label="关闭" onClick={onCancel}><X size={16} /></button>
      </div>
      <p>第 {source.line} 行 · {source.title || '无标题'}</p>
      {rename ? (
        <input aria-label="新标题" autoFocus value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} />
      ) : (
        <div className="outline-row">
          <select aria-label="目标章节" value={edit.target ?? ''} onChange={e => setEdit({ ...edit, target: Number(e.target.value) })}>
            <option value="" disabled>选择章节</option>
            {options.map(n => <option key={n.offset} value={n.offset}>{n.line} · {n.title || '无标题'}</option>)}
          </select>
          <select aria-label="移动位置" value={edit.placement} onChange={e => setEdit({ ...edit, placement: e.target.value })}>
            <option value="inside">成为子章节</option>
            <option value="before">移到它之前</option>
            <option value="after">移到它之后</option>
          </select>
        </div>
      )}
      {stale || error ? (
        <p role="status">{stale ? '笔记已变化，请取消后重新选择章节。' : error}</p>
      ) : (
        <div className="outline-compare">
          <div><strong>当前</strong><pre>{plan.before}</pre></div>
          <ArrowRight size={16} />
          <div><strong>修改后</strong><pre>{plan.after}</pre></div>
        </div>
      )}
      <div className="outline-row outline-actions">
        <button type="button" onClick={onCancel}>取消</button>
        <button type="button" className="outline-apply" disabled={stale || !plan} onClick={() => onApply(plan)}>应用到草稿</button>
      </div>
    </dialog>
  )
}

export default function OutlineView({ text, revision, onChange, onLocate, onPractice, api, file, sessions, video, onVideo, mapTarget }) {
  const { roots, nodes } = useMemo(() => parseOutline(text), [text])
  const [folded, setFolded] = useState([])
  const [selected, setSelected] = useState([])
  const [media, setMedia] = useState(null)
  const [draft, setDraft] = useState(null)
  const [undo, setUndo] = useState(null)
  const [over, setOver] = useState(null)
  const drag = useRef(null)
  const editable = typeof onChange === 'function'

  useEffect(() => {
    setSelected([])
    setFolded([])
    setOver(null)
    drag.current = null
    setUndo(last => last && unchanged(last, text, revision) ? last : null)
  }, [text, revision])

  useEffect(() => {
    if (mapTarget?.revision === revision && nodes.some(n => n.offset === mapTarget.offset)) {
      setSelected([mapTarget.offset])
      document.querySelector('.library-outline [data-offset="' + mapTarget.offset + '"]')?.scrollIntoView({ block: 'center' })
    }
  }, [mapTarget, revision])

  function apply(plan) {
    if (!unchanged(plan, text, revision)) return
    const nextText = applyEdit(plan, text, revision)
    setUndo({ text: nextText, revision, nextText: text })
    setDraft(null)
    onChange(nextText)
  }

  function drop(event, target) {
    event.preventDefault()
    const source = drag.current
    if (source && unchanged(source, text, revision)) {
      setDraft({ ...source, placement: 'inside', target })
    }
    drag.current = null
    setOver(null)
  }

  function branch(node) {
    const { offset, title, children, line } = node
    const open = !folded.includes(offset)
    const label = title || '无标题'
    return (
      <li key={offset}>
        <div className="outline-node" data-offset={offset} data-over={over === offset} data-selected={selected.includes(offset)}
          onDragOver={e => { if (drag.current) { e.preventDefault(); setOver(offset) } }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(null) }}
          onDrop={e => drop(e, offset)}>
          {!!children.length && (
            <button type="button" aria-expanded={open} aria-label={open ? '折叠 ' + label : '展开 ' + label}
              onClick={() => setFolded(toggle(folded, offset))}>
              {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            </button>
          )}
          {(onPractice || api) && (
            <input type="checkbox" aria-label={'选择第 ' + line + ' 行 ' + label} checked={selected.includes(offset)}
              onChange={() => setSelected(toggle(selected, offset))} />
          )}
          <button type="button" className="outline-title" title={'定位到第 ' + line + ' 行'}
            onClick={() => onLocate(offset)}>{label}</button>
          {editable && (
            <>
              <button type="button" title="修改标题" aria-label={'修改标题 ' + label}
                onClick={() => setDraft({ offset, title, text, revision })}><Pencil size={14} /></button>
              <button type="button" className="outline-handle" draggable title="拖到目标章节，或点击选择位置" aria-label={'移动章节 ' + label}
                onClick={() => setDraft({ offset, text, revision, placement: 'inside' })}
                onDragStart={e => {
                  drag.current = { offset, text, revision }
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', label)
                }}
                onDragEnd={() => { drag.current = null; setOver(null) }}>
                <GripVertical size={16} />
              </button>
            </>
          )}
        </div>
        {open && !!children.length && <ul>{children.map(branch)}</ul>}
      </li>
    )
  }

  if (!nodes.length && !draft) return (
    <div className="library-outline outline-empty">
      <ListTree size={28} />
      <strong>还没有章节</strong>
      <span>在正文中添加 # 标题和 ## 小节，即可生成导图。</span>
      <button type="button" onClick={() => onLocate(0)}><FileText size={15} /> 编辑正文</button>
    </div>
  )

  return (
    <section className="library-outline" aria-label="章节导图">
      <div className="outline-toolbar">
        <span><GitBranch size={16} />{nodes.length} 个章节</span>
        <button type="button" onClick={() => setFolded(folded.length ? [] : nodes.filter(n => n.children.length).map(n => n.offset))}>
          {folded.length ? '全部展开' : '全部折叠'}
        </button>
        {!!selected.length && (
          <>
            <button type="button" onClick={() => setSelected([])}>清除选择 ({selected.length})</button>
            {api && <button type="button" disabled={!editable} onClick={() => setMedia({ text, revision, sections: selectedSections(text, selected) })}><Video size={15} /> 关联视频</button>}
            {onPractice && <button type="button" onClick={() => onPractice(selectedSections(text, selected))}><BookOpen size={15} /> 出题</button>}
          </>
        )}
        {undo && unchanged(undo, text, revision) && editable && (
          <button type="button" onClick={() => { onChange(applyEdit(undo, text, revision)); setUndo(null) }}>
            <Undo2 size={15} /> 撤销
          </button>
        )}
      </div>
      <div className="outline-scroll">
        <div className="outline-branches">
          <span className="outline-root"><FileText size={16} /> 本篇笔记</span>
          <ul>{roots.map(branch)}</ul>
        </div>
      </div>
      {media && <MediaDialog draft={media} api={api} file={file} video={video} sessions={sessions} onVideo={onVideo}
        onCancel={() => setMedia(null)} onApply={nextText => {
          if (!editable || !unchanged(media, text, revision)) throw new Error('笔记已变化，请重新选择章节。')
          setUndo({ text: nextText, revision, nextText: text })
          setMedia(null)
          onChange(nextText)
        }} />}
      {draft && <EditDialog draft={draft} stale={!editable || !unchanged(draft, text, revision)}
        onCancel={() => setDraft(null)} onApply={apply} />}
    </section>
  )
}
