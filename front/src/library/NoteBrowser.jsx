import React, { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import LiquidIndicator from '../components/LiquidIndicator'
import { noteLinks } from './editor/markdown.mjs'
import { noteTarget, tagsIn } from './paths.mjs'

const views = [['files', '文件夹', '文件'], ['search', '全文搜索', '搜索'], ['favorites', '我的收藏', '收藏'], ['links', '反向链接', '引用']]

const same = (a, b) => a?.rootId === b?.rootId && a?.documentId === b?.documentId
const rootLabel = (roots, id) => {
  const root = roots.find(item => item.id === id)
  if (!root) return '目录已移除'
  return roots.some(r => r.name === root.name && r !== root)
    ? root.name + ' · ' + (roots.indexOf(root) + 1) : root.name
}

// Persist opaque identities only. Re-resolve every favorite against the
// current grants, so a renamed document follows its ID, never its filename.
export function useFavorites(api, file) {
  const key = 'frameseek.library.stars.' + (api.scope || 'desktop')
  const [stars, setStars] = useState(() => {
    try {
      const ids = JSON.parse(localStorage.getItem(key))
      if (Array.isArray(ids)) return ids.filter(s => typeof s?.rootId === 'string' && typeof s?.documentId === 'string').slice(0, 80)
    } catch { /* storage unavailable */ }
    return []
  })
  const selected = stars.some(s => same(s, file))
  const toggle = (item = file) => {
    const next = stars.some(s => same(s, item)) ? stars.filter(s => !same(s, item))
      : [{ rootId: item.rootId, documentId: item.documentId }, ...stars].slice(0, 80)
    setStars(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* session only */ }
  }
  return { stars, selected, toggle }
}

async function backlinks(api, file, canceled) {
  const term = file.path.split('/').pop().replace(/\.(md|mdx|markdown)$/i, '')
  const hits = await api.search(term)
  const refs = []
  for (const hit of hits) {
    if (canceled()) return []
    if (hit.rootId !== file.rootId || hit.path === file.path || !/\.(md|mdx|markdown)$/i.test(hit.path)) continue
    try {
      const doc = await api.read(hit.rootId, hit.path)
      const link = noteLinks(doc.text).find(l => !l.embed && noteTarget(doc.path, l.target, l.wiki)?.path === file.path)
      if (link) refs.push({ ...hit, excerpt: doc.text.slice(Math.max(0, link.start - 25), link.end + 42) })
    } catch { /* deleted between search and read */ }
  }
  return refs
}

export default function NoteBrowser({ api, roots, current, onOpen, favorites, busy, refresh, children }) {
  const [view, setView] = useState('files')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [status, setStatus] = useState('')
  const input = useRef(null)
  const tags = useMemo(() => tagsIn(current?.text || ''), [current])
  const { stars, toggle } = favorites
  useEffect(() => {
    if (view === 'search') input.current?.focus()
  }, [view])
  const term = view === 'search' ? query.trim() : ''
  useEffect(() => {
    let canceled = false
    setResults([])
    setStatus('')
    if (view === 'files' || (view === 'search' && !term)) return
    if (view === 'links' && !current) return setStatus('打开笔记后可以查看引用它的文档。')
    setStatus('正在查找…')
    const fetch = async () => {
      if (view === 'links') return backlinks(api, current, () => canceled)
      if (view === 'search') return api.search(term)
      const list = []
      for (const star of stars) {
        if (canceled) return []
        try {
          const { path } = await api.readById(star.rootId, star.documentId)
          list.push({ ...star, path })
        } catch { list.push({ ...star, missing: true }) }
      }
      return list
    }
    const timer = setTimeout(() => {
      fetch().then(items => {
        if (canceled) return
        setResults(items)
        setStatus(items.length ? '' : view === 'favorites' ? '点击笔记标题旁的星标收藏。'
          : view === 'links' ? '当前目录树中暂未找到引用。' : '没有找到匹配的笔记。')
      }).catch(() => { if (!canceled) setStatus('暂时无法读取，请刷新目录后再试。') })
    }, view === 'search' ? 350 : 0)
    return () => { canceled = true; clearTimeout(timer) }
  }, [api, term, view, stars, current, refresh, roots])

  return <>
    <div className="lib-views">
      <LiquidIndicator activeKey={view} selector='[aria-pressed="true"]' axis="horizontal"/>
      {views.map(([name, title, label]) => <button type="button" key={name} title={title} aria-label={title} aria-pressed={view === name} onClick={() => setView(name)}>{label}</button>)}
    </div>
    {view === 'files' ? children : <>
      {view === 'search' && <label className="term__line"><span className="term__mark" aria-hidden="true">&gt;</span>
        <input ref={input} className="term__input" type="search" value={query} onChange={e => setQuery(e.target.value)}
          maxLength={180} aria-label="搜索笔记正文和文件名" placeholder="搜正文、文件名或 #标签" /></label>}
      {tags.length > 0 && view === 'search' && <div className="term__out term__offer">{tags.map(tag =>
        <button type="button" className="term__word" key={tag} onClick={() => setQuery('#' + tag)}>#{tag}</button>)}</div>}
      <div className="lib-results">
        <p role="status">{status || (view === 'search' && !term ? '输入正文、文件名或标签。' : results.length ? results.length + ' 篇' : '')}</p>
        {results.map(item => <div className="lib-result" key={JSON.stringify([item.rootId, item.path, item.documentId])}>
          <button type="button" disabled={item.missing || busy}
            onClick={() => onOpen(item.rootId, item.path, false, view === 'favorites' ? item.documentId : null)}>
            <span>{item.path || '笔记不可用'}</span>
            <small>{rootLabel(roots, item.rootId)}</small>
            {item.excerpt && <small>{item.excerpt}</small>}
          </button>
          {view === 'favorites' && <button type="button" className="icon-btn" title="移除收藏" aria-label="移除收藏" onClick={() => toggle(item)}><X size={14}/></button>}
        </div>)}
        {view !== 'favorites' && <p className="term__help">按需检索，最多显示 100 项。{!api.hosted && '大型目录或离线文件可能未覆盖。'}</p>}
      </div>
    </>}
  </>
}
