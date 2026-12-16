import React, { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, File, FileText, Folder, FolderOpen, FolderPlus, Plus, RefreshCw } from 'lucide-react'

const parent = path => path.split('/').slice(0, -1).join('/')
const join = (a, b) => a ? a + '/' + b : b
const prompts = { directory: '新建文件夹', file: '新建笔记', move: '重命名或移动', copy: '复制文件' }

function NameDialog({ action, onClose, onSubmit }) {
  const ref = useRef(null)
  const [value, setValue] = useState(action.initial)
  useEffect(() => {
    const modal = ref.current
    modal.showModal()
    const input = ref.current.querySelector('input')
    input.focus()
    const name = value.lastIndexOf('/') + 1
    input.setSelectionRange(name, value.lastIndexOf('.') > name ? value.lastIndexOf('.') : value.length)
    return () => modal.close()
  }, [])
  return <dialog className="lib-dialog" aria-label={prompts[action.type]} ref={ref} onCancel={onClose}>
    <form onSubmit={e => { e.preventDefault(); onSubmit(value.trim()) }}>
      <strong>{prompts[action.type]}</strong>
      <label>相对于「{action.entry.root.name}」的路径
        <input value={value} required onChange={e => setValue(e.target.value)} autoComplete="off" spellCheck={false} />
      </label>
      <div><button type="button" onClick={onClose}>取消</button>
        <button className="lib-primary" disabled={!value.trim()}>确定</button></div>
    </form>
  </dialog>
}

export default function LibraryTree({ api, current, onOpen, onHide, onChange, safeToLeave, run, refresh, busy }) {
  const [roots, setRoots] = useState([])
  const [open, setOpen] = useState(new Set())
  const [entries, setEntries] = useState({})
  const [menu, setMenu] = useState(null)
  const [action, setAction] = useState(null)
  const [filter, setFilter] = useState('')
  const [version, setVersion] = useState(0)
  const drag = useRef(null)
  const reload = () => { setMenu(null); setVersion(n => n + 1) }

  useEffect(() => {
    let active = true
    api.listRoots().then(items => {
      if (!active) return
      setRoots(items)
      const first = items[0]
      if (first) setOpen(prev => prev.size ? prev : new Set([first.id + '/']))
    }).catch(error => { if (active) run(() => { throw error }) })
    return () => { active = false }
  }, [api, version])

  useEffect(() => {
    let active = true
    for (const key of open) {
      const [id, ...parts] = key.split('/')
      if (!roots.some(root => root.id === id)) continue
      api.list(id, parts.join('/')).then(items => {
        if (active) setEntries(prev => ({ ...prev, [key]: items }))
      }).catch(error => {
        if (active) setEntries(prev => ({ ...prev, [key]: { error: /OFFLINE/.test(error.message) ? '目录已断开，请重新连接后刷新' : '无法读取，请刷新目录' } }))
      })
    }
    return () => { active = false }
  }, [api, open, roots, version, refresh])

  const expand = (key, force = false) => setOpen(prev => {
    const next = new Set(prev)
    if (next.has(key) && !force) next.delete(key)
    else {
      const [root, ...parts] = key.split('/')
      next.add(root + '/')
      for (let i = 1; i <= parts.length; i++) next.add(root + '/' + parts.slice(0, i).join('/'))
    }
    return next
  })
  const pick = () => run(async () => {
    const items = await api.pickRoots()
    setRoots(items)
    setOpen(prev => new Set([...prev, ...items.filter(r => !roots.some(old => r.id === old.id)).map(r => r.id + '/')]))
  })

  const change = (type, entry, target) => run(async () => {
    const { root, path } = entry
    const id = root.id
    const affected = current?.rootId === id && (!path || current.path === path || current.path.startsWith(path + '/'))
    if (affected && (type === 'trash' || type === 'forget') && !safeToLeave()) return
    if (type === 'forget') {
      setRoots(await api.forgetRoot(id))
      setOpen(prev => new Set([...prev].filter(k => !k.startsWith(id + '/'))))
      if (affected) onChange(null)
    } else if (type === 'trash') {
      if (!await api.trash(id, path)) return
      if (affected) onChange(null)
    } else {
      if (type === 'file' || type === 'directory') await api.create(id, target, type)
      else if (target !== path) await api[type](id, path, target)
      if (affected && type === 'move') onChange(target + current.path.slice(path.length))
      expand(join(id, parent(target)), true)
    }
    reload()
  })
  const choose = (type, entry) => {
    setMenu(null)
    if (type === 'reveal') return run(() => api.reveal(entry.root.id, entry.path))
    if (type === 'forget' || type === 'trash') return change(type, entry)
    const initial = type === 'file' ? join(entry.path, '未命名.md')
      : type === 'directory' ? join(entry.path, '新建文件夹')
        : type === 'copy' ? entry.path.replace(/(\.[^./]+)?$/, ' 副本$1') : entry.path
    setAction({ type, entry, initial })
  }
  function renderEntry(entry, depth) {
    const { root, path, name, kind, editable } = entry
    const key = root.id + '/' + path
    const dir = kind === 'directory'
    const expanded = open.has(key)
    const rows = entries[key]
    const selected = current?.rootId === root.id && current?.path === path
    if (!dir && filter && !name.toLowerCase().includes(filter.toLowerCase())) return null
    const Icon = dir ? (expanded ? FolderOpen : Folder) : editable ? FileText : File
    const actions = [...(dir ? ['file','directory'] : []), ...(path ? ['move'] : []),
      ...(!dir ? ['copy'] : []), 'reveal', path ? 'trash' : 'forget']
    const labels = { ...prompts, reveal: '在系统中显示', trash: '移到回收站', forget: '移除入口，保留原文件' }
    return <li key={key}>
      <div className="lib-row" data-selected={selected || undefined} style={{ paddingLeft: 6 + 14 * depth }}
        draggable={Boolean(path) && !busy}
        onDragStart={e => { drag.current = entry; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', name) }}
        onDragEnd={() => { drag.current = null }}
        onDragOver={e => { if (dir && drag.current?.root.id === root.id) e.preventDefault() }}
        onDrop={e => {
          e.preventDefault()
          const source = drag.current
          if (!dir || source?.root.id !== root.id || source.path === path || path.startsWith(source.path + '/')) return
          const target = join(path, source.name)
          if (source.path !== target) change('move', source, target)
        }}>
        <button className="lib-target" title={path || name} disabled={busy} aria-expanded={dir ? expanded : undefined}
          onClick={() => { setMenu(null); if (dir) expand(key); else if (editable) onOpen(root.id, path); else choose('reveal', entry) }}>
          {dir ? (expanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>) : <i/>}
          <Icon size={16}/><span>{name}</span>
        </button>
        <button className="lib-icon" aria-label={name + ' 的操作'} aria-expanded={menu === key}
          onClick={() => setMenu(menu === key ? null : key)} disabled={busy}><Ellipsis size={16}/></button>
      </div>
      {menu === key && <div className="lib-actions" onKeyDown={e => { if (e.key === 'Escape') setMenu(null) }}>
        {actions.map(type => <button key={type} onClick={() => choose(type, entry)}>{labels[type]}</button>)}
      </div>}
      {dir && expanded && <ul>
        {!rows || rows.error || !rows.length ? <li className="lib-muted">{!rows ? '读取中…' : rows.error || '空文件夹'}</li>
          : rows.map(child => renderEntry({ ...child, root }, depth + 1))}
      </ul>}
    </li>
  }

  return <aside className="lib-tree" aria-label="本地文件夹">
    <div className="lib-bar"><strong>笔记</strong>
      {current && <button className="lib-hide" onClick={onHide}>返回笔记</button>}
      <button className="lib-icon" title="刷新目录" aria-label="刷新目录" onClick={reload}><RefreshCw size={15}/></button>
      <button className="lib-icon" title="打开文件夹" aria-label="打开文件夹" disabled={busy} onClick={pick}><FolderPlus size={17}/></button>
    </div>
    {roots.length > 0 && <input type="search" placeholder="筛选已展开的文件" value={filter} onChange={e => setFilter(e.target.value)}/>}
    <ul className="lib-roots">{roots.map((root, index) => {
      const duplicate = roots.filter(r => r.name === root.name).length > 1
      return renderEntry({ root, path: '', kind: 'directory', name: root.name + (duplicate ? ' · ' + (index + 1) : '') }, 0)
    })}</ul>
    <button className="lib-add" onClick={pick} disabled={busy}><Plus size={16}/>添加文件夹</button>
    {action && <NameDialog action={action} onClose={() => setAction(null)}
      onSubmit={value => { setAction(null); change(action.type, action.entry, value) }} />}
  </aside>
}
