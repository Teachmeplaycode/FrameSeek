import React, { useEffect, useRef, useState } from 'react'
import { apiUrl } from '../api/client'
import { MaterialDialog } from '../library/MaterialPreview'
import { checkFile, storageClient } from './sync.mjs'
import './sync.css'

const sizeLabel = size => size < 1024 ** 2 ? Math.ceil(size / 1024) + ' KiB' : (size / 1024 ** 2).toFixed(1) + ' MiB'
const isBank = file => /\.frameseek\.json$/i.test(file?.name)
const reason = {
  incomplete: '云存储配置不完整。',
  invalid: '云存储配置无效。',
  unavailable: '云存储暂不可用。',
  disabled: '云存储未启用。',
  unsupported: '当前配置的云存储提供方暂不支持。',
}
function save(file) {
  const link = document.createElement('a')
  link.download = file.name
  link.href = URL.createObjectURL(file)
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

// An explicit file only. Opening the dialog never uploads, signs or overwrites anything.
export default function SyncDialog({ initial, scope, publicDemo, onImport, onSignIn, onClose }) {
  const [file, setFile] = useState(initial || null)
  const [state, setState] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [share, setShare] = useState('')
  const [token, setToken] = useState('')
  const [seconds, setSeconds] = useState(600)
  const [download, setDownload] = useState(null)
  const current = useRef(null)
  const needsAccount = Boolean(publicDemo && !scope)
  const cloudLabel = state?.provider_label || '云端存储'
  const run = async work => {
    if (current.current) return
    setError('')
    setNotice('')
    setShare('')
    setBusy(true)
    const request = current.current = new AbortController()
    try {
      if (publicDemo && !scope) throw new Error('请先登录正式账号再备份。')
      await work(storageClient(apiUrl, scope, request.signal), request.signal)
    } catch (err) {
      if (!request.signal.aborted) setError(err.message || '操作未完成。')
    } finally {
      if (request === current.current) { setBusy(false); current.current = null }
    }
  }
  const reload = () => run(async client => setState(await client.list()))
  useEffect(() => {
    if (!needsAccount) reload()
    return () => { current.current?.abort(); current.current = null }
  }, [needsAccount])
  const upload = () => run(async client => {
    const result = await client.upload(file, state.mode)
    setFile(null)
    setState(prev => ({ ...prev, ...result, items: [result.item, ...prev.items] }))
    const targetLabel = result.provider_label || cloudLabel
    setNotice(result.item.mode === 'obs' ? `已备份到${targetLabel}，校验通过。` :
      (reason[result.reason] || '') + (publicDemo ? '已保留站点副本。' : '已保留本机副本。'))
  })
  const receive = item => run(async (client, signal) => {
    setDownload(null)
    const result = await client.download(item)
    if (signal.aborted) return
    setToken('')
    setDownload(result.file)
    setNotice((result.mode === 'local' ? '已从本地副本读取。' : '') + '文件校验通过。')
  })
  const remove = item => {
    if (!window.confirm('删除「' + item.name + '」的备份' + (item.mode === 'obs' ? '和云端副本' : '') + '？原文件和题库将保留。')) return
    run(async client => {
      await client.remove(item.id)
      setState(prev => ({ ...prev, items: prev.items.filter(i => i.id !== item.id) }))
      setNotice('已移除备份。')
    })
  }
  return <MaterialDialog title="备份与迁移" onCancel={onClose}>
    {needsAccount ? <>
      <p>网页端云端备份按正式账号严格隔离保存。请先登录或注册正式账号后再上传、拉取或管理个人备份。</p>
      {onSignIn && <footer className="term__foot"><button type="button" className="term__run" onClick={onSignIn}><span>登录 / 注册正式账号</span></button></footer>}
    </> : <>
    <p>{state ? state.mode === 'obs' ? `已启用${cloudLabel}${publicDemo ? '（由站点统一托管，按账号隔离）' : '（由本机自行配置）'}。确认后会上传所选文件，并保留本地副本。`
      : (reason[state.reason] || '') + (publicDemo ? '备份仅保存在当前账号的站点空间。' : '本地端存储由你自行管理，备份仅保存在本机。') : '正在读取备份位置…'}</p>
    {error && <p className="material-error" role="alert">{error}</p>}
    {notice && <p className="sync-notice" role="status">{notice}</p>}
    <fieldset className="sync-panel" disabled={busy}>
      {download && <section className="sync-file">
        <strong>{download.name}</strong>
        <div className="sync-words">
          <button type="button" className="term__word" onClick={() => save(download)}>下载副本</button>
          {onImport && isBank(download) && <button type="button" className="term__word" onClick={() => onImport(download)}>预览导入题库</button>}
          <button type="button" className="term__word" onClick={() => setDownload(null)}>收起</button>
        </div>
      </section>}
      {file ? <section className="sync-file">
        <strong>{file.name}<small>{sizeLabel(file.size)}</small></strong>
        <p className="term__help">{isBank(file) ? '请使用帧寻导出的题库和题图。导出包不含笔记定位、历史作答或原始文档。'
          : /\.md$/i.test(file.name) ? '只备份这篇 Markdown 正文，保留原有链接。引用的本地附件不会自动上传。'
            : '只备份这个文件。请确认内容适合保存到目标位置。'}</p>
        <div className="sync-words">
          <button type="button" className="term__word" onClick={() => setFile(null)}>移除文件</button>
          <button type="button" className="term__word" onClick={() => save(file)}>另存到设备</button>
          <button type="button" className="term__run" disabled={!state} onClick={upload}><span>{state?.mode === 'obs' ? `确认上传到${cloudLabel}` : '确认备份'}</span></button>
        </div>
      </section> : <label className="term__choice sync-pick"><span>选择导出的题库、笔记、PDF 或图片</span><small>最多 32 MiB</small>
        <input aria-label="选择备份文件" type="file" accept=".frameseek.json,.md,.zip,.pdf,.png,.jpg,.jpeg,.webp" onChange={event => {
          const picked = event.target.files[0]
          event.target.value = ''
          if (!picked) return
          try { checkFile(picked.name, picked.size); setFile(picked); setError(''); setNotice('') }
          catch (err) { setError(err.message) }
        }}/>
      </label>}
      <section className="sync-items">
        <header><strong>我的备份</strong><button type="button" className="term__word" onClick={reload}>刷新列表</button></header>
        {state?.items?.length === 0 && <p>还没有备份。</p>}
        {state?.items?.length > 0 && <ul>{state.items.map(item => <li key={item.id}>
          <span>{item.name}<small>{item.mode === 'obs' ? cloudLabel : publicDemo ? '站点' : '本机'} · {sizeLabel(item.size)} · {new Date(item.created).toLocaleString()}</small></span>
          <div className="sync-words">
            <button type="button" className="term__word" onClick={() => receive(item)}>拉取</button>
            {item.mode === 'obs' && <button type="button" className="term__word" onClick={() => run(async client => {
              const result = await client.share(item.id, seconds)
              if (result.local_only) {
                setShare(result.token)
                setNotice('本机地址无法外发。请在连接同一云端存储的设备上使用限时领取码。')
              } else {
                if (!result.url.startsWith('/api/storage/shared#')) throw new Error('分享地址无效。')
                setShare(new URL(apiUrl(result.url), window.location.href).href)
              }
            })}>限时分享</button>}
            <button type="button" className="term__word" aria-label={'删除备份 ' + item.name} onClick={() => remove(item)}>删除</button>
          </div>
        </li>)}</ul>}
      </section>
      {share && <section className="sync-line">
        <label className="term__field">持有者在有效期内可下载，请仅发给可信对象
          <input aria-label="限时分享内容" readOnly value={share} onFocus={e => e.target.select()}/>
        </label>
        <button type="button" className="term__word" onClick={() => navigator.clipboard.writeText(share).then(() => setNotice('已复制。')).catch(() => setError('请选中内容手动复制。'))}>复制</button>
      </section>}
      <div className="sync-pair">
        <label className="term__field">分享有效期
          <select aria-label="分享有效期" value={seconds} onChange={e => setSeconds(Number(e.target.value))}>
            <option value={600}>10 分钟</option><option value={3600}>1 小时</option><option value={86400}>1 天</option>
          </select>
        </label>
        <div className="sync-line">
          <label className="term__field">领取别人分享的文件
            <input type="password" autoComplete="off" aria-label="领取码" placeholder="粘贴领取码或限时链接"
              value={token} onChange={e => setToken(e.target.value)}/>
          </label>
          <button type="button" className="term__word" disabled={!token.trim()} onClick={() => receive({ token: token.trim().split('#').pop() })}>领取文件</button>
        </div>
      </div>
    </fieldset>
    </>}
  </MaterialDialog>
}
