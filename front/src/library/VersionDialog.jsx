import React, { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'

export default function VersionDialog({ api, file, initial, onClose, onRestore }) {
  const dialog = useRef()
  const [versions, setVersions] = useState([])
  const [selected, setSelected] = useState(initial?.revision || file.revision)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState(null)
  const { rootId, documentId } = file
  const text = useRef()
  useEffect(() => {
    const modal = dialog.current
    modal.showModal()
    return () => modal.close()
  }, [])
  useEffect(() => {
    let valid = true
    api.history(rootId, documentId).then(items => { if (valid) setVersions(items) })
      .catch(() => { if (valid) setError('无法加载版本列表，请稍后重试。') })
    return () => { valid = false }
  }, [api, rootId, documentId])
  useEffect(() => {
    let valid = true
    setPreview(null)
    setError('')
    api.readById(rootId, documentId, selected).then(doc => {
      if (valid && doc.revision === selected) setPreview(doc.text.replace(/\r\n?/g, '\n'))
    }).catch(() => { if (valid) setError('无法读取此版本。') })
    return () => { valid = false }
  }, [api, rootId, documentId, selected])
  useEffect(() => {
    const el = text.current
    if (!el || selected !== initial?.revision || !initial.ranges?.[0]) return
    const [start, end] = initial.ranges[0]
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > preview.length) return
    el.focus()
    el.setSelectionRange(start, end)
    el.scrollTop = Math.max(0, (preview.slice(0, start).split('\n').length - 3) * parseFloat(getComputedStyle(el).lineHeight))
  }, [preview, initial, selected])

  return <dialog ref={dialog} className="lib-dialog lib-history" aria-label="版本历史" onCancel={onClose}>
    <div className="lib-bar"><strong>版本历史</strong>
      <button aria-label="关闭版本历史" onClick={onClose}><X size={16}/></button></div>
    <select aria-label="选择历史版本" value={selected} onChange={e => setSelected(e.target.value)}>
      {versions.map((version, index) => <option key={version.revision} value={version.revision}>
        {index === 0 ? '最新 · ' : ''}{version.revision === initial?.revision ? '出题版本 · ' : ''}
        {new Date(version.updatedAt).toLocaleString()} · 第 {versions.length - index} 版
      </option>)}
    </select>
    {error && <p role="alert">{error}</p>}
    {preview !== null && <textarea readOnly ref={text} aria-label="历史版本原文" value={preview} />}
    <div className="lib-bar">
      <span>只读预览。恢复到草稿后，保存时才会创建新版本。</span>
      <button className="lib-primary" disabled={preview === null || !!error} onClick={() => onRestore(preview)}>恢复到草稿</button>
    </div>
  </dialog>
}
