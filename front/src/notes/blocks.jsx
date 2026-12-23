import React, { useMemo, useState } from 'react'
import MathText, { MathFormula } from '../components/MathText'
import { apiUrl } from '../api/client'
import { formatShortcut } from '../lib/platform'
import { layoutMindmap, outlineToTree, treeToOutline } from './layout'

export const clock = (s) => {
  const t = Math.max(0, Math.round(Number(s) || 0))
  const h = Math.floor(t / 3600)
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0')
  const ss = String(t % 60).padStart(2, '0')
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}
const lines = (text) => (text || '').split('\n').map((l) => l.trim()).filter(Boolean)
function Formula({ tex }) {
  return <div className="nb-formula"><MathFormula text={tex} display /></div>
}

// The mind map on its grid of dots. Its words are drawn with the map, at any scale, so they are not pixel type.
export function MindMap({ tree }) {
  const m = useMemo(() => layoutMindmap(tree), [tree])
  const pad = 2
  return (
    <div className="nb-map ink">
      <svg className="nb-mindmap" viewBox={`${-pad} ${-pad} ${m.width + pad * 2} ${m.height + pad * 2}`} role="img" aria-label={`思维导图：${tree?.label || ''}`}>
        {m.links.map(({ from, to }, i) => {
          const x1 = from.x + from.w
          const x2 = to.x
          const mid = (x1 + x2) / 2
          return <path key={i} className="nb-mm-link" data-depth={from.depth} d={`M${x1},${from.y} C${mid},${from.y} ${mid},${to.y} ${x2},${to.y}`} />
        })}
        {m.nodes.map((n, i) => (
          <foreignObject key={i} x={n.x} y={n.y - m.nodeH / 2} width={n.w} height={m.nodeH}>
            <span className="nb-mm-node" data-depth={Math.min(n.depth, 2)}>{n.label}</span>
          </foreignObject>
        ))}
      </svg>
    </div>
  )
}

// Read view of a block.
export function BlockView({ block: b }) {
  if (b.type === 'title') {
    return (
      <div className="nb-title">
        <h1><MathText text={b.text || '笔记'} /></h1>
        {b.summary ? <p><MathText text={b.summary} /></p> : null}
      </div>
    )
  }
  if (b.type === 'section') {
    return (
      <div className="nb-section">
        <header>
          <h2><MathText text={b.title} /></h2>
          {b.start != null ? <time>{clock(b.start)}–{clock(b.end)}</time> : null}
        </header>
        {b.points?.length ? <ul>{b.points.map((p, i) => <li key={i}><MathText text={p} /></li>)}</ul> : null}
        {b.formulas?.length ? <div className="nb-formulas">{b.formulas.map((f, i) => <Formula key={i} tex={f} />)}</div> : null}
        {b.examples?.length ? (
          <div className="nb-examples">
            <span>例题</span>
            <ol>{b.examples.map((e, i) => <li key={i}><MathText text={e} /></li>)}</ol>
          </div>
        ) : null}
        {b.keywords?.length ? <div className="nb-keywords">{b.keywords.map((k) => <span key={k}>{k}</span>)}</div> : null}
      </div>
    )
  }
  if (b.type === 'figure') {
    return (
      <figure className="nb-figure">
        <img src={apiUrl(b.src)} alt={b.caption || '画面'} draggable="false" />
        <figcaption><MathText text={b.caption} />{b.time != null ? <time>{clock(b.time)}</time> : null}</figcaption>
      </figure>
    )
  }
  if (b.type === 'mindmap') return <MindMap tree={b.tree} />
  return <div className="nb-text"><MathText text={b.text || ' '} /></div>
}

// Edit form of a block: a window with fields of text, one item per line. onDone(patch) commits, onCancel drops.
export function BlockEdit({ block: b, kind, onDone, onCancel }) {
  const [draft, setDraft] = useState(() => ({
    text: b.text || '', summary: b.summary || '', title: b.title || '', caption: b.caption || '',
    points: (b.points || []).join('\n'), formulas: (b.formulas || []).join('\n'), examples: (b.examples || []).join('\n'),
    outline: b.type === 'mindmap' ? treeToOutline(b.tree) : '',
  }))
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }))
  const done = () => {
    if (b.type === 'title') onDone({ text: draft.text.trim(), summary: draft.summary.trim() })
    else if (b.type === 'section') onDone({ title: draft.title.trim(), points: lines(draft.points), formulas: lines(draft.formulas), examples: lines(draft.examples) })
    else if (b.type === 'figure') onDone({ caption: draft.caption.trim() })
    else if (b.type === 'mindmap') onDone({ tree: outlineToTree(draft.outline) })
    else onDone({ text: draft.text })
  }
  const onKeyDown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); onCancel() }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); done() }
    e.stopPropagation() // typing must not reach the canvas shortcuts
  }
  const area = (key, label, least, more = {}) => (
    <label className="term__field">{label}
      <textarea rows={Math.max(least, draft[key].split('\n').length)} value={draft[key]} onChange={set(key)} {...more} />
    </label>
  )
  const line = (key, label) => <label className="term__field">{label}<input autoFocus value={draft[key]} onChange={set(key)} /></label>
  return (
    <div className="nb-edit term ink" onKeyDown={onKeyDown} onPointerDown={(e) => e.stopPropagation()}>
      <header className="term__head"><span className="term__name">编辑{kind}</span></header>
      <div className="term__form">
        {b.type === 'title' ? <>{line('text', '标题')}{area('summary', '摘要', 2)}</>
          : b.type === 'section' ? (
            <>
              {line('title', '小节标题')}
              {area('points', '要点（一行一条）', 2)}
              {area('formulas', '公式（LaTeX，一行一条）', 1, { spellCheck: false })}
              {area('examples', '例题（一行一条）', 1)}
            </>
          )
            : b.type === 'figure' ? line('caption', '图片说明')
              : b.type === 'mindmap' ? area('outline', '思维导图（每行一个节点，缩进两个空格表示下一级）', 8, { autoFocus: true })
                : area('text', '文字', 3, { autoFocus: true })}
      </div>
      <footer className="term__foot">
        <span>{formatShortcut('Enter')} 完成 · Esc 取消</span>
        <button type="button" className="term__word" onClick={onCancel}>取消</button>
        <button type="button" className="term__run" onClick={done}><span>完成</span></button>
      </footer>
    </div>
  )
}
