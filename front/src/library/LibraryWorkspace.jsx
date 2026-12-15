import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { BookOpen, BookPlus, CodeXml, GitBranch, PanelLeft, RefreshCw, Save } from 'lucide-react'
import { renderMarkdown } from '../lib/markdown'
import { resolveSource, sourceRef } from './sources.mjs'
import LibraryTree from './LibraryTree'
import ReviewVideoDialog from '../study/ReviewVideoDialog'
import OutlineView from './outline/OutlineView'
import '../styles/markdown.css'
import './library.css'

const modes = [['read', '阅读', BookOpen], ['edit', '源码', CodeXml], ['map', '思维导图', GitBranch]]
const lf = text => text.replace(/\r\n?/g, '\n')
const message = error => String(error.message || '无法操作文件').replace(/^.*?Error:\s*(?:[A-Z_]+ )?/, '')

export default function LibraryWorkspace({ active, api, target, onPractice }) {
  const [file, setFile] = useState(null)
  const [draft, setDraft] = useState('')
  const [citation, setCitation] = useState('')
  const [moment, setMoment] = useState(null)
  const [mode, setMode] = useState('read')
  const [panel, setPanel] = useState(true)
  const [error, setError] = useState('')
  const [changed, setChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const input = useRef()
  const [selection, setSelection] = useState(null)
  const pending = useRef(false)
  const markdown = /\.(?:md|markdown|mdx)$/i.test(file?.path)
  const dirty = file && draft !== lf(file.text)
  const safeToLeave = () => !dirty || window.confirm('草稿尚未保存。要放弃本次修改吗？')
  const run = async work => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try { await work() }
    catch (err) {
      if (/CONFLICT/.test(err.message)) setChanged(true)
      setError(message(err))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  const load = snapshot => {
    setFile(snapshot)
    setDraft(lf(snapshot.text))
    setChanged(false)
  }
  const open = (rootId, path, force = false) => run(async () => {
    if (!force && file?.rootId === rootId && file.path === path) return
    if (!safeToLeave()) return
    const next = await api.read(rootId, path)
    load(next)
    setMode(next.text && /\.(md|markdown|mdx)$/i.test(path) ? 'read' : 'edit')
    if (window.innerWidth < 760) setPanel(false)
  })
  const save = () => run(async () => {
    if (!dirty || changed) return
    load(await api.save(file.rootId, file.path, draft, file.revision))
  })
  const locate = (offset, selectionEnd) => {
    setMode('edit')
    setSelection({ offset, selectionEnd })
  }

  // A frame callback can run before React mounts the textarea after an IPC read.
  // Apply each new request once, against the committed value, never on keystrokes.
  useLayoutEffect(() => {
    const el = input.current
    if (!el || !selection) return
    const { offset, selectionEnd } = selection
    const end = selectionEnd ?? el.value.indexOf('\n', offset)
    el.focus()
    el.setSelectionRange(offset, end === -1 ? el.value.length : end)
    const line = el.value.slice(0, offset).split('\n').length - 1
    el.scrollTop = Math.max(0, (line - 2) * parseFloat(getComputedStyle(el).lineHeight))
  }, [selection])

  const appendCitation = () => run(async () => {
    if (!citation || !file || !markdown || changed) return
    const latest = await api.readById(file.rootId, file.documentId)
    if (latest.revision !== file.revision) return setChanged(true)
    const prefix = draft && !draft.endsWith('\n\n') ? draft + (draft.endsWith('\n') ? '\n' : '\n\n') : draft
    const text = prefix + citation + '\n'
    setDraft(text)
    setCitation('')
    locate(prefix.length, text.length)
  })

  const handled = useRef(null)
  useEffect(() => {
    if (!active) { setMoment(null); return }
    if ((!target?.noteRef && !target?.citation) || busy || handled.current === target.nonce) return
    handled.current = target.nonce
    setCitation(target.citation || '')
    if (target.citation) {
      // Never load another file over a live draft, even if the suggested note differs.
      setPanel(!file || window.innerWidth >= 760)
      if (!target.noteRef || dirty || changed) return
    }
    run(async () => {
      const ref = target.noteRef
      const doc = await api.readById(ref.rootId, ref.documentId)
      const result = resolveSource(ref, [doc])
      if (result.status === 'changed') throw new Error('笔记已有新版本，旧题所用段落可能已变化。请从文件树打开新版核对。')
      if (result.status !== 'exact') throw new Error('找不到对应版本，已保留当前笔记。')
      if (target.citation) {
        load(doc)
        setMode('read')
        if (window.innerWidth < 760) setPanel(false)
        return
      }
      const text = lf(doc.text)
      const [start, end] = ref.ranges?.[0] || []
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > text.length) {
        throw new Error('原文范围已失效，已保留当前笔记。')
      }
      if (!safeToLeave()) return
      load(doc)
      locate(start, end)
      if (window.innerWidth < 760) setPanel(false)
    })
  }, [target, active, busy])

  const practice = sections => {
    const el = input.current
    const text = sections ? sections.map(node => node.text).join('\n\n')
      : el && el.selectionStart !== el.selectionEnd ? draft.slice(el.selectionStart, el.selectionEnd) : draft
    if (dirty || changed) return setError('请先保存修改或重新读入文件，再按当前版本出题。')
    if (!text.trim()) return setError('请先选择有内容的章节。')
    if (sections?.length > 128) return setError('每次最多选择 128 个章节，请分批出题。')
    if (text.length > 36000) return setError('资料超过 36,000 字，请在源码或导图中选取部分内容。')
    const ranges = sections ? sections.map(({ offset, end }) => [offset, end])
      : el && el.selectionStart !== el.selectionEnd ? [[el.selectionStart, el.selectionEnd]] : [[0, draft.length]]
    run(async () => {
      const latest = await api.readById(file.rootId, file.documentId)
      if (latest.revision !== file.revision) {
        setChanged(true)
        return
      }
      onPractice({ name: file.path.split('/').pop(), text, source: { ...sourceRef(file), ranges } })
    })
  }

  useEffect(() => {
    if (!dirty) return
    const warn = e => { e.preventDefault(); e.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  useEffect(() => {
    if (!active) return
    let live = true
    const check = async () => {
      if (pending.current) return
      setRefresh(n => n + 1)
      if (!file) return
      try {
        const latest = await api.read(file.rootId, file.path)
        if (live && !pending.current) setChanged(latest.revision !== file.revision)
      } catch (err) {
        if (live && !pending.current) setError(message(err))
      }
    }
    check()
    window.addEventListener('focus', check)
    return () => { live = false; window.removeEventListener('focus', check) }
  }, [active, file, api])

  return <section aria-label="本地笔记" className="lib-workspace" hidden={!active} data-panel={panel}
    onKeyDown={e => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save() }
    }}>
    <LibraryTree api={api} current={file} onHide={() => setPanel(false)} safeToLeave={safeToLeave} onOpen={open}
      onChange={path => {
        if (path) setFile(old => ({ ...old, path }))
        else { setFile(null); setDraft(''); setChanged(false) }
      }} run={run} refresh={refresh} busy={busy} />
    <div className="lib-main">
      <div className="lib-bar">
        <button className="lib-icon" title="文件夹" aria-label="切换文件夹" onClick={() => setPanel(!panel)}><PanelLeft size={17}/></button>
        <span className="lib-path" title={file?.path}>{file?.path || '本地笔记'}{dirty && ' • 未保存'}</span>
        {file && <>
          {markdown && <div className="lib-modes">{modes.map(([id, label, Icon]) =>
            <button key={id} title={label} aria-label={label} aria-pressed={mode === id} onClick={() => setMode(id)}>
              <Icon size={15}/><span>{label}</span>
            </button>)}</div>}
          <button className="lib-icon" title="重新读入" aria-label="重新读入" disabled={busy} onClick={() => open(file.rootId, file.path, true)}><RefreshCw size={16}/></button>
          <button className="lib-icon" aria-label="保存文件" title="保存文件" disabled={busy || !dirty || changed} onClick={save}><Save size={17}/></button>
          <button className="lib-primary" title="按选区或整篇笔记出题" disabled={busy} onClick={() => practice()}><BookPlus size={16}/>{mode === 'map' ? '整篇出题' : '出题'}</button>
        </>}
      </div>
      {changed && <div className="lib-notice" role="alert">磁盘上的版本已变化。请先复制要保留的草稿，再重新读入。</div>}
      {error && <div className="lib-notice" role="alert">{error}<button onClick={() => setError('')}>关闭</button></div>}
      {citation && <section className="lib-citation" aria-label="视频引用预览">
        <div className="lib-citation__head">
          <strong>视频引用预览</strong>
          <button type="button" onClick={() => setCitation('')}>取消</button>
          <button type="button" className="lib-primary" disabled={!markdown || busy || changed} onClick={appendCitation}>追加到草稿</button>
        </div>
        <div>{renderMarkdown(citation, { onVideo: setMoment })}</div>
        <p>{markdown ? '将追加到「' + file.path + '」末尾，保存后写入原文件。' : '请从文件夹中选择一篇 Markdown 笔记。'}</p>
      </section>}
      {moment && active && <ReviewVideoDialog moment={moment} onClose={() => setMoment(null)} />}
      {!file ? <div className="lib-empty"><BookOpen size={34} strokeWidth={1.4}/>
        <h2>打开一篇笔记</h2><p>从左侧选择文档，或添加电脑上的文件夹。<br/>文件保留在原处，保存会更新原文件。</p>
      </div> : mode === 'map' && markdown ?
        <OutlineView key={file.documentId} text={draft} revision={file.revision} onChange={busy ? undefined : setDraft} onLocate={locate} onPractice={practice} />
        : mode === 'read' && markdown ? <div className="lib-reader"><article>{renderMarkdown(draft, { onVideo: setMoment })}</article></div>
        : <textarea className="lib-source" aria-label="笔记源码" ref={input} spellCheck={false}
          value={draft} readOnly={busy} onChange={e => setDraft(e.target.value)} />}
    </div>
  </section>
}
