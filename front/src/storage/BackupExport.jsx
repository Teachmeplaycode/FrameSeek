import React, { Suspense, useState } from 'react'
import { lazyPart } from '../components/lazyPart'
import { getHealth } from '../api/client'

const SyncDialog = lazyPart(() => import('./SyncDialog'))

// The standalone video-note editor has no App context. Resolve the current
// account first and keep its scope fixed for this export and all later sends.
// The page shows `dialog` itself, so the control that opens it may live in a menu.
export function useBackupExport({ url, name = '笔记.zip', beforeRead }) {
  const [backup, setBackup] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function open() {
    setBusy(true)
    setError('')
    try {
      if (beforeRead && !await beforeRead()) return
      const health = await getHealth()
      if (health.public && (!health.library_enabled || !health.study_scope)) throw new Error('请先登录正式账号。')
      const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' })
      if (!response.ok) throw new Error('无法读取已导出的笔记。')
      const blob = await response.blob()
      if (blob.size > 32 * 1024 ** 2) throw new Error('这份笔记已超过 32 MiB，请先导出到设备。')
      setBackup({ initial: new File([blob], name, { type: blob.type }), publicDemo: health.public, scope: health.study_scope })
    } catch (err) { setError(err.message || '笔记导出失败，请稍后重试。') }
    finally { setBusy(false) }
  }
  const dialog = backup && <Suspense fallback={null}><SyncDialog {...backup} onClose={() => setBackup(null)}/></Suspense>
  return { open, busy, error, dialog }
}

export default function BackupExport({ disabled, children, ...source }) {
  const { open, busy, error, dialog } = useBackupExport(source)
  return <>
    <button type="button" className="btn btn--ghost" onClick={open} disabled={disabled || busy}>{children}</button>
    {error && <span role="alert" className="field-error backup-error">{error}</span>}
    {dialog}
  </>
}
