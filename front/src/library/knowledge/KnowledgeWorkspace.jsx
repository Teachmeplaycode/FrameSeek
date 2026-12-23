import React, { useEffect, useMemo, useState } from 'react'
import {
  BookOpen, FileText, FolderPlus, Library, Link2, ListChecks, Network, Pencil,
  PlayCircle, Plus, RefreshCw, Trash2, Unlink,
} from 'lucide-react'
import { fmtClock } from '../../lib/format'
import ReviewVideoDialog from '../../study/ReviewVideoDialog'
import StudyModeSwitch from '../../study/StudyModeSwitch'
import LiquidIndicator from '../../components/LiquidIndicator'
import { buildGraph, neighbors } from './graph.mjs'
import { catalogKey, loadNotes, readCatalog, saveCatalog, videoKey } from './index.mjs'
import { readRecall } from './recall'
import CourseDialog from './CourseDialog'
import './knowledge.css'

const initial = { roots: [], banks: [], documents: [], courses: [] }
const percent = value => Math.round(value * 100) + '%'

function Concept({ graph, node, onSelect, onLink, onUnlink, onOpenNote, onOpenBank, onPlay }) {
  const relations = neighbors(graph, node)
  return <article className="kw-detail" aria-label="概念详情">
    <div className="kw-row">
      <small>{node.origin}</small>
      {graph.nodes.size > 1 && <button onClick={onLink}><Link2 size={15} />关联概念</button>}
    </div>
    <h2>{node.title}</h2>
    <div className="kw-row">
      <span>{node.quizOnly ? '最近答题均分' : '掌握度'}</span>
      {node.mastery == null ? <small>暂无练习记录</small> :
        <><progress max="1" value={node.mastery} />{percent(node.mastery)}</>}
    </div>
    {relations.length > 0 && <>
      <h3>知识关系</h3>
      {relations.map(({ type, node: next, edge }, i) => <div key={i} className="kw-item">
        <small>{type}</small>
        <button onClick={() => onSelect(next.id)}>{next.title}</button>
        <small>{edge.origin}</small>
        {edge.manual && <button title="移除手动关联" onClick={() => onUnlink(edge.manual)}><Unlink size={15}/></button>}
      </div>)}
    </>}
    {(node.sources.length > 0 || node.videos.length > 0) && <h3>来源</h3>}
    {node.sources.map(({ path, excerpt, ref }, i) => <button className="kw-source" key={i} onClick={() => onOpenNote(ref)}>
      <small><FileText size={14} />{path}</small><span>{excerpt}</span>
    </button>)}
    {node.videos.map(m => <button key={videoKey(m)} onClick={() => onPlay(m)}><PlayCircle size={16}/>回看 {fmtClock(m.time)}</button>)}
    {node.questions.length > 0 && <>
      <h3>关联练习</h3>
      {node.questions.map(q => <div className="kw-item" key={JSON.stringify([q.setId, q.id])}>
        <span>{q.bank} · 第 {q.number} 题{q.unavailable && <small> · 原文已变更或未加入课程</small>}</span>
        <button onClick={() => onOpenBank(q.setId, q.id, false)}>原题</button>
        {q.hasMistake && <button onClick={() => onOpenBank(q.setId, q.id, true)}>错题</button>}
      </div>)}
    </>}
  </article>
}

function References({ data, course, sessions, onRemove, onPlay }) {
  const rows = [
    ...data.documents.map((doc, i) => ({
      type: 'documents', i, icon: FileText, title: doc ? (data.roots.findIndex(r => r.id === doc.rootId) + 1) + '. ' +
        data.roots.find(r => r.id === doc.rootId)?.name + ' / ' + doc.path : '笔记已移除或未授权',
    })),
    ...course.videos.map((m, i) => ({
      type: 'videos', i, icon: PlayCircle, play: () => onPlay(m),
      title: (sessions.find(s => s.id === m.jobId)?.title || '视频片段') + ' · ' + fmtClock(m.time),
    })),
    ...course.banks.map((b, i) => ({
      type: 'banks', i, icon: BookOpen, title: data.banks.find(set => set.id === b.id)?.title || '题库不可用',
    })),
  ]
  return <section className="kw-detail" aria-label="课程资料">
    <h2>课程资料</h2>
    <p>移除引用会保留原件。笔记中已有的链接和练习出处会随原文显示。</p>
    {rows.map(({ type, i, icon: Icon, title, play }) =>
      <div className="kw-item" key={type + i}><Icon size={16} />
        {play ? <button onClick={play}>{title}</button> : <span>{title}</span>}
        <button title="移除引用" aria-label={'移除引用 ' + title} onClick={() => onRemove(type, i)}><Unlink size={15} /></button>
      </div>)}
  </section>
}

export default function KnowledgeWorkspace({ api, sessions = [], onOpenNote, onOpenBank, onPractice, onNavigateStudy, tools = null }) {
  const [data, setData] = useState(initial)
  const [courseId, setCourseId] = useState('')
  const [nodeId, setNodeId] = useState('')
  const [query, setQuery] = useState('')
  const [action, setAction] = useState('')
  const [selectionKey, setSelectionKey] = useState('')
  const [moment, setMoment] = useState(null)
  const [materials, setMaterials] = useState(false)
  const [version, setVersion] = useState(0)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [undo, setUndo] = useState(null)
  const course = data.course
  const refresh = () => setVersion(v => v + 1)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setBusy(true)
    setError('')
    async function load() {
      const roots = await api.listRoots()
      signal.throwIfAborted()
      const catalog = readCatalog(api)
      const selected = catalog.courses.find(c => c.id === courseId) || catalog.courses[0]
      const [documents, banks] = await Promise.all([
        loadNotes(api, selected?.documents || [], roots, signal),
        readRecall(api).catch(() => null),
      ])
      if (signal.aborted) return
      if (!banks) setError('题库暂时不可用，已保留全部关联。')
      setData({ ...catalog, roots, documents, banks: banks || [], course: selected })
    }
    load().catch(() => {
      if (signal.aborted) return
      setData(initial)
      setError('知识库暂时不可用，请核对账号和存储权限后刷新。')
    }).finally(() => { if (!signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [api, courseId, version])

  useEffect(() => {
    const update = () => { setUndo(null); setAction(''); refresh() }
    const storage = event => { if (!event.key || event.key === catalogKey(api)) update() }
    window.addEventListener('storage', storage)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('storage', storage)
      window.removeEventListener('focus', refresh)
    }
  }, [api])

  const graph = useMemo(() => course && buildGraph(course, data.documents, data.banks, sessions, data.roots), [course, data, sessions])
  const nodes = graph ? [...graph.nodes.values()].filter(n => (n.title + ' ' + n.origin).toLowerCase().includes(query.trim().toLowerCase())) : []
  const node = nodes.find(n => n.id === nodeId) || nodes[0]
  // Focus refreshes can replace the selected node or the documents behind
  // checked indices. Keep the dialog only if its original choices still match.
  const choices = kind => JSON.stringify([course?.id, kind === 'link'
    ? [node?.id, graph && [...graph.nodes.keys()]]
    : data.documents.map(doc => doc && [doc.rootId, doc.documentId, doc.revision])])
  const openSelection = kind => {
    setSelectionKey(choices(kind))
    setAction(kind)
  }
  const stale = (action === 'link' || action === 'practice') && selectionKey !== choices(action)
  useEffect(() => {
    if (stale) {
      setAction('')
      setError(previous => previous || '课程资料已变化，请重新选择。')
    }
  }, [stale])
  const changeCourse = id => {
    setQuery('')
    setNodeId('')
    setMaterials(false)
    setCourseId(id)
  }
  const save = (next, reversible = false) => {
    if (action === 'link' && busy) throw new Error('正在核对课程来源，请稍后再试。')
    const courses = !next ? data.courses.filter(c => c.id !== course.id) : next.id !== course?.id
      ? [...data.courses, next] : data.courses.map(c => c.id === next.id ? next : c)
    const saved = saveCatalog(api, data, courses)
    setUndo(!next || reversible ? { courses: data.courses, selected: course.id, saved } : null)
    if (next?.id !== course?.id) changeCourse(next?.id || '')
    if (action === 'add') { setMaterials(false); setQuery('') }
    setAction('')
    refresh()
  }
  const attempt = fn => {
    try { fn() } catch (err) { setError(err.message || '保存失败，请重试。') }
  }
  const remove = (type, index) => attempt(() => save({ ...course, [type]: course[type].filter((_, i) => i !== index) }, true))
  const active = data.raw !== undefined && !busy
  return <section className="kw" aria-label="课程知识库">
    <header className="kw-bar">
      <h1>个人知识库</h1>
      <StudyModeSwitch active="knowledge" onChange={onNavigateStudy} />
      <button onClick={() => onOpenBank()} title="打开原有题库图谱和记忆曲线"><Network size={16} />题库图谱</button>
      <button title="刷新知识库" aria-label="刷新知识库" disabled={busy} onClick={refresh}><RefreshCw size={16} /></button>
      {tools}
    </header>
    <div className="kw-toolbar">
      {course && <>
        <select aria-label="切换课程" value={course.id} onChange={e => { setUndo(null); changeCourse(e.target.value) }}>
          {data.courses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <button title="重命名课程" disabled={!active} onClick={() => setAction('rename')}><Pencil size={15} /></button>
        <button title="删除课程" disabled={!active} onClick={() => setAction('remove')}><Trash2 size={15} /></button>
      </>}
      <button disabled={!active} onClick={() => setAction('create')}><Plus size={16} />新建课程</button>
      <button disabled={!active} onClick={() => setAction('folder')}><FolderPlus size={16} />从目录建立</button>
      {course && <>
        <button disabled={!active} onClick={() => setAction('add')}><Plus size={16} />添加资料</button>
        {onPractice && <button className="kw-primary" disabled={!active || !data.documents.some(Boolean)} onClick={() => openSelection('practice')}>
          <ListChecks size={16} />用笔记出题
        </button>}
      </>}
    </div>
    {error && <p className="kw-message" role="alert">{error}</p>}
    {undo && <div className="kw-message" role="status">已移除，原件保留。
      <button disabled={busy} onClick={() => attempt(() => {
        saveCatalog(api, undo.saved, undo.courses)
        changeCourse(undo.selected)
        setUndo(null)
        refresh()
      })}>撤销</button>
    </div>}
    {busy ? <p className="kw-message" role="status">正在核对课程来源…</p> : !course ?
      <div className="kw-empty"><Library size={34} /><h2>把相关资料放在一起</h2>
        <p>新建一门课程，或从已有目录开始。同一篇笔记可以加入多门课程。</p>
        <small>课程关联保存在当前设备，随当前账号或本地工作空间隔离。</small>
      </div> :
      <div className="kw-main">
        <aside>
          <div className="kw-switch">
            <LiquidIndicator
              activeKey={materials ? 'materials' : 'concepts'}
              selector='[aria-pressed="true"]'
              axis="horizontal"
              blur={4.5}
              radius="var(--radius-md)"
              className="kw-switch__liquid"
            />
            <button aria-pressed={!materials} onClick={() => setMaterials(false)}>概念 {graph.nodes.size}</button>
            <button aria-pressed={materials} onClick={() => setMaterials(true)}>资料 {course.documents.length + course.videos.length + course.banks.length}</button>
          </div>
          <input type="search" placeholder="搜索概念或来源" aria-label="搜索概念或来源" value={query}
            onChange={e => { setMaterials(false); setQuery(e.target.value) }} />
          <div className="kw-list">
            {nodes.map(n => <button key={n.id} aria-pressed={!materials && node === n} onClick={() => { setMaterials(false); setNodeId(n.id) }}>
              <span>{n.title}<small>{n.origin}</small></span>
              {n.mastery != null && <small>{percent(n.mastery)}</small>}
            </button>)}
          </div>
        </aside>
        <div className="kw-content">
          {data.documents.includes(null) && <button onClick={() => setMaterials(true)}>部分笔记已移除或未授权，查看资料</button>}
          {!!graph.stale.length && <div className="kw-message">有 {graph.stale.length} 条手动关联的来源已变化，未自动重连。
            <button onClick={() => attempt(() => save({ ...course, links: course.links.filter(l => !graph.stale.includes(l)) }, true))}>清理失效关联</button>
          </div>}
          {materials ? <References data={data} course={course} sessions={sessions} onRemove={remove} onPlay={setMoment} /> :
            node ? <Concept graph={graph} node={node} onSelect={id => { setNodeId(id); setQuery('') }} onLink={() => openSelection('link')}
              onUnlink={edge => remove('links', course.links.indexOf(edge))} onOpenNote={onOpenNote} onOpenBank={onOpenBank} onPlay={setMoment} /> :
              <div className="kw-empty"><h2>{query ? '没有找到匹配的概念' : '还没有概念'}</h2>
                <p>{query ? '换个关键词试试。' : '添加笔记、视频或题库，按来源查看概念和练习。'}</p>
              </div>}
        </div>
      </div>}
    {action && !stale && <CourseDialog action={action} course={course} api={api} roots={data.roots} banks={data.banks} sessions={sessions}
      documents={data.documents} graph={graph} node={node} onSave={save} onClose={() => setAction('')}
      onPractice={async (picked, title, signal) => {
        const current = await loadNotes(api, picked, await api.listRoots(), signal)
        if (current.some((doc, i) => doc?.revision !== picked[i].revision)) throw new Error('笔记已变化，请刷新后重新选择。')
        await onPractice(current, title, signal)
      }} />}
    {moment && <ReviewVideoDialog moment={moment} onClose={() => setMoment(null)} />}
  </section>
}
