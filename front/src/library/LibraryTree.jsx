import NoteBrowser from './NoteBrowser'
import { encodeFile, exportFile } from './hosted'
import React, { useEffect, useRef, useState } from 'react'
import { Ellipsis, FolderPlus, RefreshCw, X } from 'lucide-react'

const parent = path => path.split('/').slice(0, -1).join('/')
const join = (a, b) => a ? a + '/' + b : b
const prompts = { root: '新建笔记目录', directory: '新建文件夹', file: '新建笔记', move: '重命名或移动', copy: '复制文件' }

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
  const label = action.type === 'root' ? '目录名称' : '相对于「' + action.entry.root.name + '」的路径'
  return <dialog className="lib-dialog term ink" aria-label={prompts[action.type]} ref={ref} onCancel={onClose}>
    <form onSubmit={e => { e.preventDefault(); onSubmit(value.trim()) }}>
      <div className="term__head"><strong className="term__name">{prompts[action.type]}</strong>
        <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}><X size={16}/></button></div>
      <label>
        <span className="lib-dialog__label">{label}</span>
        <span className="term__line"><span className="term__mark" aria-hidden="true">&gt;</span>
          <input className="term__input" value={value} required onChange={e => setValue(e.target.value)} autoComplete="off" spellCheck={false} /></span>
      </label>
      <div className="term__foot"><button type="button" className="term__word" onClick={onClose}>取消</button>
        <button className="term__run" disabled={!value.trim()}><span>确定</span><span aria-hidden="true">↵</span></button></div>
    </form>
  </dialog>
}

export default function LibraryTree({ onFolderPractice, api, current, onOpen, onHide, onChange, safeToLeave, run, refresh, busy, favorites }) {
  const [roots, setRoots] = useState([])
  const [open, setOpen] = useState(new Set())
  const [entries, setEntries] = useState({})
  const [menu, setMenu] = useState(null)
  const [action, setAction] = useState(null)
  const upload = useRef(null)
  const destination = useRef(null)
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
  }, [api, version, refresh])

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
  }, [api, open, roots])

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
  const pick = name => run(async () => {
    if (api.hosted && !name) return setAction({ type: 'root', initial: '我的笔记' })
    const items = api.hosted ? await api.pickRoots(name) : await api.pickRoots()
    setRoots(items)
    setOpen(prev => new Set([...prev, ...items.filter(r => !roots.some(old => r.id === old.id)).map(r => r.id + '/')]))
  })

  const change = (type, entry, target) => run(async () => {
    const { root, path } = entry
    const id = root.id
    const guard = api.hosted ? [path ? entry.guard : root.guard] : []
    const affected = current?.rootId === id && (!path || current.path === path || current.path.startsWith(path + '/'))
    if (affected && (type === 'trash' || type === 'forget') && !safeToLeave()) return
    if (type === 'forget') {
      setRoots(await api.forgetRoot(id, ...guard))
      setOpen(prev => new Set([...prev].filter(k => !k.startsWith(id + '/'))))
      if (affected) onChange(null)
    } else if (type === 'trash') {
      if (!await api.trash(id, path, ...guard)) return
      if (affected) onChange(null)
    } else {
      if (type === 'file' || type === 'directory') await api.create(id, target, type)
      else if (target !== path) await api[type](id, path, target, ...guard)
      if (affected && type === 'move') onChange(target + current.path.slice(path.length))
      expand(join(id, parent(target)), true)
    }
    reload()
  })
  const importFiles = event => {
    const files = [...event.target.files]
    event.target.value = ''
    const { root, path } = destination.current
    if (!files.length) return
    run(async () => {
      const failures = []
      for (const file of files) {
        try { await api.importFile(root.id, join(path, file.name), await encodeFile(file)) }
        catch (err) { failures.push(file.name + ' · ' + err.message) }
      }
      expand(join(root.id, path), true)
      reload()
      if (failures.length) throw new Error('部分文件未导入。' + failures.slice(0, 3).join('，'))
    })
  }
  const choose = (type, entry) => {
    setMenu(null)
    if (type === 'practice') return onFolderPractice(entry)
    if (type === 'import') {
      destination.current = entry
      return upload.current.click()
    }
    if (type === 'export') return run(() => exportFile(api, entry.root.id, entry.path))
    if (api.hosted && (type === 'forget' || type === 'trash') &&
      !window.confirm('永久删除「' + (entry.path || entry.name) + '」及其中的文件和历史版本？此操作无法撤销。')) return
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
    const menuKey = api.hosted ? key + ':' + (path ? entry.guard : root.guard) : key
    const dir = kind === 'directory'
    const expanded = open.has(key)
    const rows = entries[key]
    const selected = current?.rootId === root.id && current?.path === path
    const ext = dir ? '' : name.match(/\.[^.]+$/)?.[0] || ''
    const actions = [...(dir ? ['file','directory','practice'] : []), ...(path ? ['move'] : []),
      ...(!dir ? ['copy'] : []), api.hosted ? (dir ? 'import' : 'export') : 'reveal', path ? 'trash' : 'forget']
    const labels = { ...prompts, practice: '从文件夹出题', reveal: '在系统中显示', import: '导入文件', export: '下载文件',
      trash: api.hosted ? '永久删除' : '移到回收站', forget: api.hosted ? '删除整个目录' : '移除入口，保留原文件' }
    return <li key={key}>
      <div className="lib-row" data-selected={selected || undefined} data-kind={dir ? 'directory' : editable ? 'note' : 'file'} style={{ '--depth': depth }}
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
          onClick={() => { setMenu(null); if (dir) expand(key); else if (editable) onOpen(root.id, path); else if (api.hosted) setMenu(menuKey); else choose('reveal', entry) }}>
          {dir && <i aria-hidden="true">{expanded ? '-' : '+'}</i>}
          <span>{ext ? name.slice(0, -ext.length) : name}{ext && <em>{ext}</em>}</span>
        </button>
        <button type="button" className="icon-btn" aria-label={name + ' 的操作'} aria-expanded={menu === menuKey}
          onClick={() => setMenu(menu === menuKey ? null : menuKey)} disabled={busy}><Ellipsis size={16}/></button>
      </div>
      {menu === menuKey && <div className="lib-actions" style={{ '--depth': depth }} onKeyDown={e => { if (e.key === 'Escape') setMenu(null) }}>
        {actions.map(type => <button type="button" className="term__word" key={type} onClick={() => choose(type, entry)}>{labels[type]}</button>)}
      </div>}
      {dir && expanded && <ul style={{ '--depth': depth }}>
        {!rows || rows.error || !rows.length ? <li className="lib-muted">{!rows ? '读取中…' : rows.error || '空文件夹'}</li>
          : rows.map(child => renderEntry({ ...child, root }, depth + 1))}
      </ul>}
    </li>
  }

  return <aside className="lib-tree ink" aria-label={api.hosted ? '托管文件夹' : '本地文件夹'}>
    <div className="lib-bar"><strong>笔记</strong>
      {current && <button type="button" className="lib-hide term__word" onClick={onHide}>返回笔记</button>}
      <button type="button" className="icon-btn" title="刷新目录" aria-label="刷新目录" onClick={reload}><RefreshCw size={16}/></button>
      <button type="button" className="icon-btn" title={api.hosted ? '新建目录' : '打开文件夹'} aria-label={api.hosted ? '新建目录' : '打开文件夹'} disabled={busy} onClick={() => pick()}><FolderPlus size={17}/></button>
    </div>
    {api.hosted && <input ref={upload} hidden type="file" multiple onChange={importFiles} aria-label="导入笔记和附件" />}
    <NoteBrowser api={api} roots={roots} current={current} onOpen={onOpen} favorites={favorites} busy={busy} refresh={version + refresh}>
    <ul className="lib-roots">{roots.map((root, index) => {
      const duplicate = roots.filter(r => r.name === root.name).length > 1
      return renderEntry({ root, path: '', kind: 'directory', name: root.name + (duplicate ? ' · ' + (index + 1) : '') }, 0)
    })}</ul>
    <div className="lib-add"><button type="button" className="term__word" onClick={() => pick()} disabled={busy}>{api.hosted ? '新建笔记目录' : '添加文件夹'}</button></div>
    </NoteBrowser>
    {action && <NameDialog action={action} onClose={() => setAction(null)}
      onSubmit={value => { setAction(null); if (action.type === 'root') pick(value); else change(action.type, action.entry, value) }} />}
  </aside>
}
