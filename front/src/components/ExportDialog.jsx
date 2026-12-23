import React, { useEffect, useMemo, useState } from 'react'
import BackupExport from '../storage/BackupExport'
import { useEscape } from '../lib/useEscape'
import PreviewDialog from './PreviewDialog'
import { createPortal } from 'react-dom'
import { IconClose } from './Icons'
import { exportSessionUrl, getSession } from '../api/client'
import { exportItems, withSavedIds } from '../lib/conversationTurns'
import { captureWindowOrigin, useWindowMotion } from '../lib/window-motion'
export { exportItems } from '../lib/conversationTurns'
import '../styles/export.css'

/** Pick the turns and the format, then download the Markdown bundle or open the PDF print page. */
export default function ExportDialog({ sessionId, messages, onClose, entranceOrigin = null }) {
  useEscape(onClose)
  const panelRef = useWindowMotion(entranceOrigin)
  const [saved, setSaved] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  // Re-read when an answer finishes, not on each streaming token.
  const statusKey = messages.map((m) => `${m.id}:${m.status || 'done'}`).join('|')
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    getSession(sessionId, { signal: controller.signal }).then((session) => {
      if (!controller.signal.aborted) setSaved(session.messages || [])
    }).catch((err) => {
      if (err.name !== 'AbortError') setError(err.message)
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [sessionId, statusKey, refresh])
  const items = useMemo(() => exportItems(withSavedIds(messages, saved)), [messages, saved])
  const pickable = items.filter((it) => !it.pending)
  const [selection, setSelection] = useState(null)
  const checked = selection ?? new Set(pickable.map((it) => it.key))
  const chosen = pickable.filter((it) => checked.has(it.key))
  const canExport = !loading && !exporting && !error && chosen.length > 0

  const allChecked = pickable.length > 0 && pickable.every((it) => checked.has(it.key))
  const toggleAll = () => setSelection(allChecked ? new Set() : new Set(pickable.map((it) => it.key)))
  const toggle = (item) => setSelection(() => {
    const next = new Set(checked)
    if (next.has(item.key)) next.delete(item.key)
    else next.add(item.key)
    return next
  })

  const [preview, setPreview] = useState(null)
  const exportUrl = (format) => {
    const ids = chosen.flatMap((it) => it.ids)
    return exportSessionUrl(sessionId, { format, ids })
  }

  const downloadMarkdown = async () => {
    if (!canExport) return
    setExporting(true)
    try {
      const response = await fetch(exportUrl('md'))
      if (!response.ok) throw new Error(`笔记导出失败（HTTP ${response.status}），请重新读取保存状态后再试`)
      const url = URL.createObjectURL(await response.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = 'note.zip'
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      onClose()
    } catch (err) {
      setError(err.message || '笔记导出失败，请稍后再试')
    } finally {
      setExporting(false)
    }
  }

  const openPrintPage = async () => {
    if (!canExport) return
    let popup = null
    setExporting(true)
    try {
      // Open during the click gesture so async loading cannot trigger a popup blocker.
      popup = window.open('about:blank', '_blank')
      if (!popup) throw new Error('打印页被浏览器阻止，请允许弹出窗口后重试')
      popup.opener = null
      popup.document.title = '正在准备打印页'
      popup.document.body.textContent = '正在准备笔记打印页…'
      const response = await fetch(exportUrl('pdf'))
      if (!response.ok) throw new Error(`打印页生成失败（HTTP ${response.status}），请稍后重试`)
      if (!response.headers.get('content-type')?.includes('text/html')) throw new Error('打印页格式异常，请稍后重试')
      const url = URL.createObjectURL(new Blob([await response.text()], { type: 'text/html' }))
      popup.location.replace(url)
      setTimeout(() => URL.revokeObjectURL(url), 60000)
      onClose()
    } catch (err) {
      popup?.close()
      setError(err.message || '打印页生成失败，请稍后重试')
    } finally {
      setExporting(false)
    }
  }

  return createPortal(
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panelRef} className="sheet export-dialog" role="dialog" aria-label="导出笔记">
        <header className="sheet__head">
          <h2 className="sheet__name">导出笔记</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><IconClose /></button>
        </header>
        <div className="sheet__body">
        <p className="sheet__note">
          选择要保留的问答（含回答引用的关键帧、慢放与补看画面及来源链接）。Markdown 打包为 zip（笔记 + 图片）；
          PDF 会打开一个打印页，用浏览器的「打印 → 另存为 PDF」保存。
        </p>
        {loading ? <p role="status" className="sheet__note">正在读取已保存的消息…</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        {!loading && (error || items.some((it) => it.pending)) ? (
          <button type="button" className="btn btn--ghost" onClick={() => setRefresh((n) => n + 1)}>重新读取保存状态</button>
        ) : null}
        <div className="export-dialog__list">
          <label className="export-item export-item--all">
            <input type="checkbox" disabled={loading || !pickable.length} checked={allChecked} onChange={toggleAll} />
            <span>全选（{chosen.length}/{pickable.length}）</span>
          </label>
          {items.map((it) => (
            <label key={it.key} className="export-item" data-kind={it.kind} data-pending={it.pending || undefined}>
              <input
                type="checkbox"
                disabled={loading || it.pending}
                checked={!it.pending && checked.has(it.key)}
                onChange={() => toggle(it)}
              />
              <span className="export-item__title">
                {it.kind === 'manual' ? it.title : (it.question || (it.answer?.text || '（没有文字的回答）'))}
              </span>
              <span className="export-item__meta">{it.pending ? '尚未保存' : it.kind === 'manual' ? '画面' : '问答'}</span>
            </label>
          ))}
          {!items.length ? <p className="sheet__note">这个会话还没有可以导出的内容。</p> : null}
        </div>
        </div>
        <footer className="sheet__foot export-dialog__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>取消</button>
          <button type="button" className="btn btn--ghost" disabled={!canExport}
            onClick={(event) => setPreview({ src: exportUrl('pdf'), entranceOrigin: captureWindowOrigin(event.currentTarget) })}>预览</button>
          <BackupExport url={exportUrl('md')} disabled={!canExport}>备份图文笔记</BackupExport>
          <button type="button" className="btn btn--ghost" disabled={!canExport} onClick={downloadMarkdown}>导出 Markdown</button>
          <button type="button" className="btn btn--dark" disabled={!canExport} onClick={openPrintPage}>导出 PDF（打印页）</button>
        </footer>
      </div>
      {preview ? (
        <PreviewDialog title="导出预览" src={preview.src} entranceOrigin={preview.entranceOrigin} onClose={() => setPreview(null)}>
          <button type="button" className="btn btn--ghost" onClick={() => setPreview(null)}>返回修改</button>
          <button type="button" className="btn btn--ghost" onClick={downloadMarkdown}>导出 Markdown</button>
          <button type="button" className="btn btn--dark" onClick={openPrintPage}>导出 PDF（打印页）</button>
        </PreviewDialog>
      ) : null}
    </div>,
    document.body,
  )
}
