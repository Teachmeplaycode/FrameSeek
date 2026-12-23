import React from 'react'

const ROW = 38, GAP = 64, MOST = 9
// A concept's id ends with its place in the note or bank it comes from (graph.mjs); the rest is the same for
// everything out of that note.
const group = (id) => JSON.stringify(JSON.parse(id).slice(0, -1))

// Where a concept stands: its own note from top to bottom in the middle, what it builds on to the left,
// what follows and what is related to the right. Only links that exist are drawn.
export default function ConceptMap({ graph, node, relations, onSelect, onLink }) {
  const all = [...graph.nodes.values()].filter((n) => group(n.id) === group(node.id))
  const start = Math.max(0, Math.min(all.indexOf(node) - Math.floor(MOST / 2), all.length - MOST))
  const own = all.slice(start, start + MOST)
  const side = (test) => [...new Map(relations.filter((r) => test(r.type) && !own.includes(r.node)).map((r) => [r.node.id, r])).values()].slice(0, MOST)
  const before = side((type) => type === '前置'), after = side((type) => type !== '前置')
  const rows = Math.max(own.length, before.length, after.length)
  const y = (count, i) => ((rows - count) / 2 + i + 0.5) * ROW
  const at = y(own.length, own.indexOf(node))
  const wires = (list, right) => (
    <svg className="kw-map__wires" width={GAP} height={rows * ROW} aria-hidden="true">
      {list.map(({ node: n }, i) => {
        const [y1, y2] = right ? [at, y(list.length, i)] : [y(list.length, i), at]
        return <g key={n.id}><path d={`M0 ${y1}C${GAP / 2} ${y1} ${GAP / 2} ${y2} ${GAP} ${y2}`} /><circle cx={right ? 0 : GAP} cy={at} r="4" /><circle cx={right ? GAP : 0} cy={y(list.length, i)} r="3" /></g>
      })}
    </svg>
  )
  const entry = (n, type) => (
    <button type="button" key={n.id} aria-pressed={n === node} aria-label={type ? `${type}：${n.title}` : `本篇：${n.title}`} title={n.origin} onClick={() => onSelect(n.id)}>
      <span>{n.title}</span>{type ? <i>{type}</i> : null}
    </button>
  )
  return (
    <section className="kw-map term ink" aria-label="概念关系图">
      <div className="term__head"><span className="term__name">本篇 {all.length} 个概念 · {relations.length} 条关联</span>{onLink ? <button type="button" className="term__word" onClick={onLink}>关联概念</button> : null}</div>
      <div className="kw-map__stage" data-before={before.length > 0 || undefined} data-after={after.length > 0 || undefined} style={{ '--row': `${ROW}px` }}>
        {before.length ? <><div className="kw-map__column">{before.map((r) => entry(r.node, r.type))}</div>{wires(before, false)}</> : null}
        <div className="kw-map__column kw-map__column--own">{own.map((n) => entry(n))}</div>
        {after.length ? <>{wires(after, true)}<div className="kw-map__column">{after.map((r) => entry(r.node, r.type))}</div></> : null}
      </div>
      {all.length > own.length ? <p className="term__note">本篇共 {all.length} 个概念，这里列出相邻的 {own.length} 个。</p> : null}
    </section>
  )
}
