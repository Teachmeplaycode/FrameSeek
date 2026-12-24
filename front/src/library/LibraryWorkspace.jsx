import React, { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { PanelLeft, Star } from 'lucide-react'
import LiquidIndicator from '../components/LiquidIndicator'
import MoreMenu from '../components/MoreMenu'
import { formatShortcut } from '../lib/platform'
import { renderMarkdown } from '../lib/markdown'
import { resolveSource } from './sources.mjs'
import { collectMaterials } from './materials.mjs'
import { MaterialDialog } from './MaterialPreview'
import { embedTemplates } from './embeds/blocks.mjs'
import FolderPractice from './FolderPractice'
import NoteAgent from './agent/NoteAgent'
import NoteEditor from './editor/NoteEditor'
import { parseOutline } from './outline/outline'
import { noteTarget } from './paths.mjs'
import { useFavorites } from './NoteBrowser'
import VersionDialog from './VersionDialog'
import LibraryTree from './LibraryTree'
import ReviewVideoDialog from '../study/ReviewVideoDialog'
import OutlineView from './outline/OutlineView'
import '../styles/markdown.css'
import './library.css'

const modes = [['read', '阅读'], ['live', '即时编辑'], ['edit', '源码'], ['split', '分栏'], ['map', '思维导图']]
const lf = text => text.replace(/\r\n?/g, '\n')

function readingRange(article, range, excerpt, draft) {
  const node = range.commonAncestorContainer
  const owner = node.nodeType === Node.TEXT_NODE ? node.parentElement : node
  const block = owner?.closest?.('[data-source-start]')
  if (!block || !article.contains(block) || !excerpt.trim()) return null
  // A loaded attachment, formula or action label is not the note's source.
  const controls = block.querySelectorAll('.note-media, .note-embed, .note-missing, .katex, button, a')
  if (Array.from(controls).some(el => range.intersectsNode(el))) return null
  const offset = Number(block.dataset.sourceStart)
  const raw = draft.slice(offset, Number(block.dataset.sourceEnd))
  const visible = block.textContent
  const at = raw.indexOf(excerpt)
  if (at < 0 || at !== raw.lastIndexOf(excerpt) || !visible.includes(excerpt) ||
      visible.indexOf(excerpt) !== visible.lastIndexOf(excerpt)) return null
  // Formatting can turn two different source spans into identical visible text.
  // Never bind a selection to a match in another paragraph or to hidden markup.
  if (raw !== visible && (node.nodeType !== Node.TEXT_NODE || !raw.includes(node.data) ||
      draft.indexOf(excerpt) !== draft.lastIndexOf(excerpt))) return null
  return [offset + at, offset + at + excerpt.length]
}

const message = error => String(error.message || '无法操作文件').replace(/^(?:.*?Error:\s*)?(?:[A-Z_]+ )?/, '')

export default function LibraryWorkspace({ active, api, target, onPractice, unsavedRef, video, sessions, onOpen, onAsk, onBackup, tools = null }) {
  const [file, setFile] = useState(null)
  const [draft, setDraft] = useState('')
  const [history, setHistory] = useState(null)
  const favorites = useFavorites(api, file)
  const [folder, setFolder] = useState(null)
  const [insertRevision, setInsertRevision] = useState(0)
  const [inserting, setInserting] = useState(false)
  const [mapTarget, setMapTarget] = useState(null)
  const [frame, setFrame] = useState(null)
  const [citation, setCitation] = useState('')
  const [moment, setMoment] = useState(null)
  const [mode, setMode] = useState('read')
  const [panel, setPanel] = useState(true)
  const [error, setError] = useState('')
  const [changed, setChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const input = useRef()
  const workspace = useRef()
  const [selection, setSelection] = useState(null)
  const pending = useRef(false)
  const markdown = /\.(?:md|markdown|mdx)$/i.test(file?.path)
  const canvas = /\.canvas$/i.test(file?.path)
  const dirty = file && draft !== lf(file.text)
  const settled = useDeferredValue(draft)
  const size = useMemo(() => ({ words: settled.replace(/\s/g, '').length, sections: parseOutline(settled).nodes.length }), [settled])
  const safeToLeave = () => !dirty || window.confirm('草稿尚未保存。要放弃本次修改吗？')
  const run = async work => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try { await work() }
    catch (err) {
      if (/CONFLICT/.test(err.message)) setChanged(true)
      if (/STALE_ENTRY/.test(err.message)) setRefresh(n => n + 1)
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
  const open = (rootId, path, force = false, documentId = null) => run(async () => {
    if (!force && file?.rootId === rootId && file.path === path && (!documentId || file.documentId === documentId)) {
      if (window.innerWidth < 760) setPanel(false)
      return
    }
    if (!safeToLeave()) return
    const next = documentId ? await api.readById(rootId, documentId) : await api.read(rootId, path)
    load(next)
    setMode(next.text && /\.(md|markdown|mdx|canvas)$/i.test(path) ? 'read' : 'edit')
    if (window.innerWidth < 760) setPanel(false)
  })
  useEffect(() => {
    if (!file || !api.activateDraft) return
    let live = true
    api.activateDraft(file.rootId, file.documentId, file.revision).catch(err => {
      if (live && /CONFLICT/.test(err.message)) setChanged(true)
    })
    return () => { live = false }
  }, [file, api])

  const save = () => run(async () => {
    if (!dirty || changed) return
    load(await api.save(file.rootId, file.path, draft, file.revision))
  })
  const locate = (offset, selectionEnd) => {
    setMode('edit')
    setSelection({ offset, selectionEnd })
  }

  const follow = (raw, { wiki } = {}) => run(async () => {
    const target = noteTarget(file.path, raw, wiki)
    if (!target) throw new Error('链接不在当前笔记目录中。')
    const same = target.path === file.path
    if (!same && !safeToLeave()) return
    const next = same ? file : await api.read(file.rootId, target.path)
    const text = same ? draft : lf(next.text)
    let heading
    if (target.heading) {
      const candidates = parseOutline(text).nodes.filter(n => n.title === target.heading)
      if (candidates.length !== 1) throw new Error(candidates.length ? '有多个同名章节，请在目录中选择。' : '没有找到链接中的章节。')
      heading = candidates[0]
    }
    if (!same) load(next)
    if (heading) locate(heading.offset, heading.headingEnd)
    else setMode(/\.(?:md|markdown|mdx|canvas)$/i.test(next.path) ? 'read' : 'edit')
  })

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
    if (latest.revision !== file.revision || latest.path !== file.path) return setChanged(true)
    const prefix = draft && !draft.endsWith('\n\n') ? draft + (draft.endsWith('\n') ? '\n' : '\n\n') : draft
    let attachment = ''
    if (frame) {
      const name = 'frame-' + crypto.randomUUID() + '.jpg'
      const path = file.path.slice(0, file.path.lastIndexOf('/') + 1) + name
      await api.importFile(file.rootId, path, frame)
      attachment = '\n![视频关键帧](' + name + ')\n'
      setRefresh(n => n + 1)
      setFrame(null)
    }
    const text = prefix + citation + '\n' + attachment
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
    setFrame(target.frame || null)
    if (target.citation) {
      // Never load another file over a live draft, even if the suggested note differs.
      setPanel(!file || window.innerWidth >= 760)
      if (!target.noteRef || dirty || changed) return
    }
    run(async () => {
      const ref = target.noteRef
      if (ref.openDirect && ref.rootId && ref.path) {
        if (!safeToLeave()) return
        const doc = await api.read(ref.rootId, ref.path)
        load(doc)
        setMode('read')
        if (window.innerWidth < 760) setPanel(false)
        return
      }
      const doc = await api.readById(ref.rootId, ref.documentId)
      const result = resolveSource(ref, [doc])
      if (result.status === 'changed' && api.history && !target.citation) {
        if (!safeToLeave()) return
        load(doc)
        setMode('read')
        setPanel(window.innerWidth >= 760)
        setHistory(ref)
        return
      }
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
      if (ref.mapOffset === start && parseOutline(text).nodes.some(n => n.offset === start)) {
        if (!safeToLeave()) return
        load(doc)
        setMapTarget({ offset: start, revision: doc.revision })
        setMode('map')
        if (window.innerWidth < 760) setPanel(false)
        return
      }
      if (!text && start === 0 && end === 0 && safeToLeave()) { load(doc); locate(0, 0); return }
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
    const offset = Number(el?.dataset.offset || 0)
    const selection = !sections && window.getSelection()
    const selected = el && el.selectionStart !== el.selectionEnd
    let ranges = sections ? sections.map(({ offset, end }) => [offset, end])
      : selected ? [[offset + el.selectionStart, offset + el.selectionEnd]] : [[0, draft.length]]
    if (selection && !selection.isCollapsed && selection.rangeCount) {
      const range = selection.getRangeAt(0)
      const article = workspace.current.querySelector('.lib-reader article')
      // A rendered excerpt may not match raw Markdown (links, formulas, etc.).
      // Never silently expand it into a whole-document request.
      if (article && range.intersectsNode(article) && !el?.contains(range.startContainer)) {
        const span = readingRange(article, range, selection.toString(), draft)
        if (!span) return setError('选区含重复文字或排版标记，请在源码中选取原文，或用思维导图选择章节。')
        ranges = [span]
      }
    }
    const text = ranges.map(([start, end]) => draft.slice(start, end)).join('\n\n')
    if (dirty || changed) return setError('请先保存修改或重新读入文件，再按当前版本出题。')
    if (!text.trim()) return setError('请先选择有内容的章节。')
    if (sections?.length > 128) return setError('每次最多选择 128 个章节，请分批出题。')
    const limit = api.hosted ? 16000 : 36000
    if (text.length > limit) return setError('资料超过 ' + limit.toLocaleString() + ' 字，请在源码或导图中选取部分内容。')
    run(async () => {
      const latest = await api.readById(file.rootId, file.documentId)
      if (latest.revision !== file.revision) {
        setChanged(true)
        return
      }
      const scope = ranges.length === 1 && ranges[0][0] === 0 && ranges[0][1] === draft.length
        ? '整篇' : sections ? ranges.length + ' 个章节' : '选区'
      onPractice(await collectMaterials(api, [file], { scope, ranges }))
    })
  }

  useLayoutEffect(() => {
    if (!dirty) return
    if (unsavedRef) unsavedRef.current = true
    const warn = e => { e.preventDefault(); e.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => {
      if (unsavedRef) unsavedRef.current = false
      window.removeEventListener('beforeunload', warn)
    }
  }, [dirty, unsavedRef])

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

  return <section ref={workspace} aria-label={api.hosted && !api.local ? '网页笔记' : '本地笔记'} className="lib-workspace" hidden={!active} data-panel={panel}
    onKeyDown={e => {
      if (!history && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save() }
    }}>
    {active && folder && <FolderPractice entry={folder} api={api} onPractice={onPractice} onClose={() => setFolder(null)} />}
    {active && inserting && <MaterialDialog title="插入笔记内容" onCancel={() => setInserting(false)}>
      <div className="material-list">
        {embedTemplates.map(item => <button key={item.id} type="button" className="term__choice" onClick={() => {
          setDraft(draft + (draft ? '\n\n' : '') + item.create() + '\n')
          // Finish any active paragraph before appending a separate block.
          setInsertRevision(n => n + 1)
          setInserting(false)
          setMode('live')
          requestAnimationFrame(() => workspace.current?.querySelector('.lib-reader article')?.lastElementChild?.scrollIntoView({ block: 'nearest' }))
        }}>{item.label}</button>)}
      </div>
    </MaterialDialog>}
    <LibraryTree api={api} onFolderPractice={entry => {
      if (changed || dirty) return setError('请先保存修改或重新读入文件，再从文件夹出题。')
      setFolder(entry)
    }} favorites={favorites} current={file} onHide={() => setPanel(false)} safeToLeave={safeToLeave} onOpen={open}
      onChange={path => {
        if (path) setFile(old => ({ ...old, path }))
        else { setFile(null); setDraft(''); setChanged(false) }
      }} run={run} refresh={refresh} busy={busy} />
    <div className="lib-main">
      <div className="lib-bar">
        <button type="button" className="icon-btn" title="文件夹" aria-label="切换文件夹" onClick={() => setPanel(!panel)}><PanelLeft size={18}/></button>
        <span className="lib-path" title={file?.path}>{file ? file.path.split('/').pop() : api.hosted && !api.local ? '网页笔记' : '本地笔记'}</span>
        {(markdown || canvas) && <div className="lib-modes" role="group" aria-label="查看方式">
          <LiquidIndicator activeKey={mode} selector='[aria-pressed="true"]' axis="horizontal"/>
          {modes.filter(([id]) => markdown || id !== 'map').map(([id, label]) =>
            <button type="button" key={id} aria-pressed={mode === id} onClick={() => setMode(id)}>{label}</button>)}
        </div>}
        <NoteAgent api={api} file={file} video={video} disabled={busy || dirty || changed || !active}
          onOpen={onOpen} onRetry={onPractice}
          onPractice={(doc, ranges) => run(async () => onPractice(await collectMaterials(api, [doc], { ranges, scope: '助手选段' })))}
          onChanged={({ documents }) => {
            setRefresh(n => n + 1)
            const updated = documents.find(d => d.rootId === file?.rootId && d.documentId === file.documentId)
            if (updated && !dirty) load(updated)
          }} />
        {file && <button type="button" className="icon-btn" title="收藏笔记" aria-label="收藏笔记" aria-pressed={favorites.selected} onClick={() => favorites.toggle()}>
          <Star size={18} fill={favorites.selected ? 'currentColor' : 'none'}/></button>}
        <MoreMenu label="更多操作" className="lib-more">
          {markdown && <button type="button" role="menuitem" className="more-menu__item" disabled={busy || changed} onClick={() => setInserting(true)}>插入画布或练习</button>}
          {file && api.history && <button type="button" role="menuitem" className="more-menu__item" disabled={busy} onClick={() => setHistory({})}>版本历史</button>}
          {file && <button type="button" role="menuitem" className="more-menu__item" disabled={busy} onClick={() => open(file.rootId, file.path, true)}>重新读入</button>}
          <button type="button" role="menuitem" className="more-menu__item" disabled={busy}
            onClick={() => onBackup(markdown && !dirty && !changed
              ? new File([file.text], file.path.split('/').pop().replace(/\.(mdx|markdown)$/i, '.md'), { type: 'text/markdown' }) : null)}>备份与迁移</button>
        </MoreMenu>
        {file && !canvas && <button type="button" className="btn btn--dark lib-practice" title="按选区或整篇笔记出题" disabled={busy}
          onMouseDown={event => event.preventDefault()} onClick={() => practice()}>{mode === 'map' ? '整篇出题' : '出题'}</button>}
        {tools}
      </div>
      {changed && <div className="lib-notice" role="alert">{api.hosted ? '其他页面已更新这篇笔记。' : '磁盘上的版本已变化。'}请先复制要保留的草稿，再重新读入。</div>}
      {error && <div className="lib-notice" role="alert">{error}<button type="button" onClick={() => setError('')}>关闭</button></div>}
      {citation && <section className="lib-citation" aria-label="视频引用预览">
        <div className="lib-citation__head">
          <strong>视频引用预览</strong>
          <button type="button" className="btn btn--ghost" onClick={() => { setCitation(''); setFrame(null) }}>取消</button>
          <button type="button" className="btn btn--dark" disabled={!markdown || busy || changed} onClick={appendCitation}>{frame ? '保存图片并追加到草稿' : '追加到草稿'}</button>
        </div>
        {frame && <img alt="待保存的关键帧" src={'data:image/jpeg;base64,' + frame} style={{ maxHeight: '18vh', maxWidth: '100%' }}/>}
        {frame && <p>图片将立即保存到所选笔记的同一目录。取消正文编辑不会删除图片。</p>}
        <div>{renderMarkdown(citation, { onVideo: setMoment })}</div>
        <p>{markdown ? '将追加到「' + file.path + '」末尾，保存后写入原文件。' : '请从文件夹中选择一篇 Markdown 笔记。'}</p>
      </section>}
      {moment && active && <ReviewVideoDialog moment={moment} onClose={() => setMoment(null)}
        onAsk={at => { setMoment(null); onAsk(at) }}
        onCite={(link, image) => { setCitation(link); setFrame(image); setMoment(null) }} />}
      {!file ? <div className="lib-empty">
        <h2>打开一篇笔记</h2>{api.local
          ? <p>新建笔记目录，在目录菜单中创建笔记、导入附件，或从视频工作台直接加入本地笔记。<br/>文件保存在本机数据目录，含历史版本。</p>
          : api.hosted
            ? <p>新建笔记目录，在目录菜单中创建笔记或导入附件。<br/>文件保存在当前账号的服务器空间，含历史版本共 64 MiB。<br/>单份文本上限 4 MiB，附件上限 8 MiB。</p>
            : <p>从左侧选择文档，或添加电脑上的文件夹。<br/>文件保留在原处，保存会更新原文件。</p>}
      </div> : mode === 'map' && markdown ?
        <OutlineView key={file.documentId} text={draft} file={file} api={api} video={video} sessions={sessions}
          mapTarget={mapTarget} onVideo={setMoment} revision={file.revision} onChange={busy ? undefined : setDraft} onLocate={locate} onPractice={practice} />
        : <NoteEditor key={file.documentId + ':' + file.revision + ':' + insertRevision} document={file} value={draft} mode={markdown || canvas ? mode : 'edit'} api={api} onExcerpt={span => practice([span])}
          inputRef={input} onChange={setDraft} readOnly={busy} onSave={save}
          onVideo={setMoment} onFollowLink={follow} readAsset={api.readAsset} readDocument={api.read} />}
      {active && history && file && <VersionDialog api={api} file={file} initial={history} onClose={() => setHistory(null)}
        onRestore={value => {
          if (!safeToLeave()) return
          setDraft(value)
          setMode('edit')
          setHistory(null)
        }} />}
      {file && <footer className="status-line ink">
        <span className="status-line__path">{file.path}</span>
        {markdown && <span>{size.sections} 节</span>}
        {!canvas && <span>{size.words.toLocaleString()} 字</span>}
        <span className="status-line__state" data-state={changed ? 'failed' : dirty ? 'now' : 'done'}>{changed ? '原文件已变' : busy ? '处理中' : dirty ? '未保存' : '已保存'}</span>
        <button type="button" className="term__word" aria-label="保存文件" disabled={busy || !dirty || changed} onClick={save}>保存 <kbd>{formatShortcut('S')}</kbd></button>
      </footer>}
    </div>
  </section>
}
