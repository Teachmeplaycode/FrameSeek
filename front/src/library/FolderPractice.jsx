import React, { useEffect, useRef, useState } from 'react'
import { MaterialDialog } from './MaterialPreview'
import { directoryFiles, collectMaterials } from './materials.mjs'

export default function FolderPractice({ entry, api, onPractice, onClose }) {
  const { root, path, name } = entry
  const [paths, setPaths] = useState(null)
  const [picked, setPicked] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(null)
  useEffect(() => {
    const controller = pending.current = new AbortController()
    const { signal } = controller
    directoryFiles(api, root.id, path, signal).then(files => { if (!signal.aborted) setPaths(files) })
      .catch(err => { if (!signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [root.id, path, api])
  const cancel = () => {
    pending.current?.abort()
    onClose()
  }
  const confirm = async () => {
    const { signal } = pending.current
    setBusy(true)
    setError('')
    try {
      const docs = []
      let length = 0
      for (const relative of picked) {
        const file = await api.read(root.id, relative)
        signal.throwIfAborted()
        length += Array.from(file.text).length
        if (length > (api.hosted ? 16000 : 36000)) throw new Error('资料过长，请分批选择文件。')
        docs.push(file)
      }
      const note = await collectMaterials(api, docs, { name, signal })
      signal.throwIfAborted()
      onClose()
      onPractice(note)
    } catch (err) {
      if (!signal.aborted) { setError(err.message); setBusy(false) }
    }
  }
  return <MaterialDialog title="选择出题文件" onCancel={cancel}>
    <p>{root.name}{path && ' / ' + path} · 只读取勾选的文本和引用的插图、源码</p>
    {paths?.length > 0 && <button type="button" className="term__word" disabled={busy} onClick={() => setPicked(paths.filter(p => /\.(?:md|mdx|markdown)$/i.test(p)))}>
      全选 Markdown
    </button>}
    <div className="material-list">
      {paths?.length === 0 && <p>这个文件夹中没有可出题的文本。</p>}
      {paths?.map(file => <label key={file} className="term__check"><input type="checkbox" checked={picked.includes(file)} disabled={busy}
        onChange={e => setPicked(e.target.checked ? [...picked, file] : picked.filter(p => p !== file))}/>{file}</label>)}
    </div>
    {error && <p className="material-error" role="alert">{error}</p>}
    <footer className="term__foot"><span>已选 {picked.length} 篇 · 每次最多 128 篇</span>
      <button type="button" disabled={!picked.length || picked.length > 128 || busy} className="term__run"
        onClick={confirm}><span>{busy ? '正在核对…' : '用所选文件出题'}</span></button></footer>
  </MaterialDialog>
}
