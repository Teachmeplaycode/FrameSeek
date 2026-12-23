import React, { useEffect, useState } from 'react'
import { MaterialDialog } from './MaterialPreview'
import { saveVideoNoteToLibrary } from './hosted'

/**
 * Pick a destination root, optional subfolder, and filename before saving a video note into 本地笔记 / 网页笔记.
 */
export default function SaveToLibraryDialog({ library, jobId, defaultTitle = '视频笔记', onSaved, onClose }) {
  const [roots, setRoots] = useState([])
  const [rootId, setRootId] = useState('')
  const [folders, setFolders] = useState([])
  const [folder, setFolder] = useState('')
  const [filename, setFilename] = useState(defaultTitle || '视频笔记')
  const [newRootName, setNewRootName] = useState('')
  const [creatingRoot, setCreatingRoot] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const label = library?.hosted && !library?.local ? '网页笔记' : '本地笔记'

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    library.listRoots()
      .then((list) => {
        if (!active) return
        const items = Array.isArray(list) ? list : []
        setRoots(items)
        if (items.length) setRootId(items[0].id)
      })
      .catch((err) => { if (active) setError(err?.message || '无法读取笔记目录') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [library])

  useEffect(() => {
    if (!rootId) { setFolders([]); return }
    let active = true
    library.list(rootId, '')
      .then((entries) => {
        if (!active) return
        const dirs = (Array.isArray(entries) ? entries : [])
          .filter((e) => e.kind === 'directory' && e.name !== 'images')
          .map((e) => e.path)
        setFolders(dirs)
      })
      .catch(() => { if (active) setFolders([]) })
    return () => { active = false }
  }, [library, rootId])

  const addRoot = async () => {
    setError('')
    try {
      setBusy(true)
      let items
      if (library.hosted) {
        const name = newRootName.trim() || '我的笔记'
        items = await library.pickRoots(name)
        setNewRootName('')
        setCreatingRoot(false)
      } else {
        items = await library.pickRoots()
      }
      if (Array.isArray(items) && items.length) {
        const all = await library.listRoots().catch(() => items)
        setRoots(all)
        setRootId(items[items.length - 1].id || all[all.length - 1]?.id || '')
      }
    } catch (err) {
      setError(err?.message || '新建目录失败')
    } finally {
      setBusy(false)
    }
  }

  const submit = async (event) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      let chosenRoot = rootId
      if (!chosenRoot && library.hosted) {
        const created = await library.pickRoots(newRootName.trim() || '我的笔记')
        chosenRoot = created?.[0]?.id || ''
      }
      if (!chosenRoot) throw new Error('请先选择或添加一个笔记目录。')
      const saved = await saveVideoNoteToLibrary(library, jobId, {
        rootId: chosenRoot,
        folder: folder.trim(),
        filename: filename.trim() || defaultTitle,
      })
      onSaved?.(saved)
    } catch (err) {
      setError(err?.message || `加入${label}失败，请稍后重试。`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <MaterialDialog title={`加入到${label}`} onCancel={onClose}>
      <form onSubmit={submit} style={{ display: 'grid', gap: 14, padding: '14px 20px 6px' }}>
        <div style={{ display: 'grid', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <label htmlFor="save-lib-root" style={{ fontSize: 13, fontWeight: 500 }}>笔记目录</label>
            {library.hosted ? (
              <button type="button" className="link-btn" disabled={busy} onClick={() => setCreatingRoot((v) => !v)}>
                {creatingRoot ? '取消新建' : '+ 新建目录'}
              </button>
            ) : (
              <button type="button" className="link-btn" disabled={busy} onClick={addRoot}>+ 添加文件夹</button>
            )}
          </div>
          {loading ? (
            <p className="caption muted" style={{ margin: 0 }}>正在读取目录…</p>
          ) : roots.length ? (
            <select
              id="save-lib-root"
              value={rootId}
              onChange={(e) => { setRootId(e.target.value); setFolder('') }}
              disabled={busy}
              style={{ height: 36, padding: '0 10px', borderRadius: 8, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--text-primary)', font: 'inherit' }}
            >
              {roots.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          ) : (
            <p className="caption muted" style={{ margin: 0 }}>
              {library.hosted ? '还没有笔记目录，直接点击下方保存会自动创建「我的笔记」，也可以先新建目录。' : '还没有添加本地文件夹，请先点右上角「添加文件夹」。'}
            </p>
          )}
          {creatingRoot && library.hosted ? (
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <input
                type="text"
                value={newRootName}
                onChange={(e) => setNewRootName(e.target.value)}
                placeholder="输入新目录名，如：操作系统"
                maxLength={40}
                style={{ flex: 1, height: 34, padding: '0 10px', borderRadius: 8, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--text-primary)', font: 'inherit' }}
              />
              <button type="button" className="btn btn--ghost" disabled={busy} onClick={addRoot}>创建</button>
            </div>
          ) : null}
        </div>

        <div style={{ display: 'grid', gap: 6 }}>
          <label htmlFor="save-lib-folder" style={{ fontSize: 13, fontWeight: 500 }}>子文件夹（可选）</label>
          <input
            id="save-lib-folder"
            type="text"
            list="save-lib-folders"
            value={folder}
            onChange={(e) => setFolder(e.target.value)}
            placeholder="留空保存在根目录，或输入子目录名如：期末复习"
            disabled={busy}
            style={{ height: 36, padding: '0 10px', borderRadius: 8, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--text-primary)', font: 'inherit' }}
          />
          <datalist id="save-lib-folders">
            {folders.map((f) => <option key={f} value={f} />)}
          </datalist>
        </div>

        <div style={{ display: 'grid', gap: 6 }}>
          <label htmlFor="save-lib-name" style={{ fontSize: 13, fontWeight: 500 }}>笔记文件名</label>
          <input
            id="save-lib-name"
            type="text"
            value={filename}
            onChange={(e) => setFilename(e.target.value)}
            placeholder="视频笔记"
            disabled={busy}
            style={{ height: 36, padding: '0 10px', borderRadius: 8, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--text-primary)', font: 'inherit' }}
          />
          <span className="caption muted">将同时保存 Markdown 正文与全部配图，可在左侧「笔记」中继续编辑或出题。</span>
        </div>

        {error ? <p className="material-error" role="alert" style={{ margin: 0 }}>{error}</p> : null}

        <footer className="term__foot" style={{ margin: '4px -20px -6px', padding: '0 20px', justifyContent: 'flex-end', gap: 10 }}>
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="term__run" disabled={busy || (!roots.length && !library.hosted)}>
            <span>{busy ? '正在保存…' : `保存到${label}`}</span>
          </button>
        </footer>
      </form>
    </MaterialDialog>
  )
}
