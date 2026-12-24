import React, { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import LiquidIndicator from '../../components/LiquidIndicator'
import { getLinkJob } from '../../api/client'
import { reviewPlayback } from '../../study/reviewVideo'
import { enumerateNotes, resolvePaths } from './index.mjs'

const labels = {
  create: '新建课程', folder: '从目录建立', rename: '重命名课程', add: '添加资料',
  remove: '删除课程', link: '关联概念', practice: '用笔记出题',
}
const target = (items, value, checked) => checked ? [...items, value] : items.filter(id => id !== value)

function FolderPicker({ api, roots, folder, selection, onChange }) {
  const { rootId, path, paths } = selection
  const [entries, setEntries] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setEntries(null)
    setError('')
    if (rootId) api.list(rootId, path).then(rows => {
      if (active) setEntries(rows.filter(f => f.kind === 'directory' || f.editable))
    }).catch(() => { if (active) setError('无法读取目录，请检查权限。') })
    return () => { active = false }
  }, [api, rootId, path])
  if (!roots.length) return <p>请先在「笔记」中添加一个目录。</p>
  const navigate = path => onChange({ rootId, path, paths: [] })
  return <>
    <label className="term__field">笔记目录
      <select value={rootId} onChange={e => onChange({ rootId: e.target.value, path: '', paths: [] })}>
        {roots.map((r, i) => <option key={r.id} value={r.id}>{i + 1}. {r.name}</option>)}
      </select>
    </label>
    {path && <button type="button" className="term__word kw-up" onClick={() => navigate(path.split('/').slice(0, -1).join('/'))}>.. / {path}</button>}
    <div className="kw-pick">
      {error || (!entries ? '正在读取…' : entries.length ? entries.map(f => f.kind === 'directory'
        ? <button key={f.path} type="button" className="term__choice" onClick={() => navigate(f.path)}>{f.name}</button>
        : folder ? <p key={f.path}>{f.name}</p>
        : <label key={f.path} className="term__check"><input type="checkbox" checked={paths.includes(f.path)}
          onChange={e => onChange({ rootId, path, paths: target(paths, f.path, e.target.checked) })} />{f.name}</label>)
        : '当前目录没有笔记。')}
    </div>
    {folder && <small>一次加入当前目录和子目录内的文本文件。之后新增的笔记可以再添加。</small>}
  </>
}

export default function CourseDialog({ action, course, api, roots, banks, sessions, documents, graph, node, onSave, onClose, onPractice }) {
  const dialog = useRef(null)
  const pending = useRef(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [name, setName] = useState(action === 'rename' ? course.name : '')
  const [kind, setKind] = useState(action === 'folder' ? '目录' : '文档')
  const [selection, setSelection] = useState({ rootId: roots[0]?.id || '', path: '', paths: [] })
  const [picked, setPicked] = useState([])
  const videos = sessions.filter(s => s.kind !== 'images' && /^[\w-]{1,96}$/.test(s.id))
  const [jobId, setJob] = useState(videos[0]?.id || '')
  const [time, setTime] = useState('0')
  useEffect(() => {
    const el = dialog.current
    el.showModal()
    return () => { pending.current?.abort(); el.close() }
  }, [])

  const cancel = () => {
    pending.current?.abort()
    onClose()
  }
  const submit = async e => {
    e.preventDefault()
    const { signal } = pending.current = new AbortController()
    const form = new FormData(e.currentTarget)
    setError('')
    setBusy(true)
    try {
      let next = course
      if (['create', 'folder'].includes(action)) next = {
        id: crypto.randomUUID(), name, documents: [], banks: [], links: [], videos: [],
      }
      if (action === 'rename') next = { ...course, name }
      if (action === 'remove') next = null
      if (action === 'link') {
        const edge = { from: node.id, to: form.get('to'), kind: form.get('kind') }
        next = { ...course, links: [...course.links, edge] }
      }
      if (action === 'add' || action === 'folder') {
        if (kind === '题库') {
          if (!picked.length) throw new Error('请选择题库。')
          next = { ...next, banks: [...next.banks, ...picked.map(id => ({ id }))] }
        } else if (kind === '视频') {
          if (!jobId) throw new Error('请先在对话中添加视频。')
          const moment = { jobId, time: Number(time) }
          const job = await getLinkJob(jobId, { signal })
          if (!reviewPlayback(moment, job)) throw new Error('原视频不可用或时间超出视频长度。')
          next = { ...next, videos: [...next.videos, moment] }
        } else {
          const { rootId, path } = selection
          if (!rootId) throw new Error('请选择笔记目录。')
          const paths = kind === '目录' ? await enumerateNotes(api, rootId, path, signal) : selection.paths
          if (!paths.length) throw new Error('请至少选择一篇笔记。')
          const refs = await resolvePaths(api, rootId, paths, signal)
          next = { ...next, documents: [...next.documents, ...refs] }
        }
      }
      signal.throwIfAborted()
      if (action === 'practice') {
        if (!picked.length) throw new Error('请选择用于出题的笔记。')
        await onPractice(picked.map(i => documents[i]), course.name, signal)
        if (!signal.aborted) onClose()
      } else onSave(next)
    } catch (err) {
      if (!signal.aborted) setError(err.message || '操作失败，请重试。')
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }
  const folder = kind === '目录'
  const list = action === 'practice' ? documents.flatMap((doc, i) => doc ? [{
    id: i, title: (roots.findIndex(r => r.id === doc.rootId) + 1) + '. ' + roots.find(r => r.id === doc.rootId)?.name + ' / ' + doc.path,
  }] : [])
    : banks.filter(b => !course?.banks.some(item => item.id === b.id))
  return <dialog ref={dialog} className="kw-dialog term ink" aria-label={labels[action]} onCancel={cancel}>
    <form onSubmit={submit}>
      <header className="term__head"><strong className="term__name">{labels[action]}</strong><button type="button" className="icon-btn" aria-label="关闭" onClick={cancel}><X size={16}/></button></header>
      <fieldset className="term__form" disabled={busy}>
        {['create', 'rename', 'folder'].includes(action) && <label className="term__field">课程名称
          <input autoFocus required maxLength={80} value={name} onChange={e => setName(e.target.value)} />
        </label>}
        {action === 'remove' && <p>确认删除「{course.name}」和课程内的关联？所有原件、题库和学习记录都会保留。</p>}
        {action === 'link' && <>
          <label className="term__field">「{node.title}」的关系<select name="kind">
            <option value="prerequisite">前置知识</option><option value="related">双向关联</option>
          </select></label>
          <label className="term__field">目标概念<select name="to" required>
            {[...graph.nodes.values()].filter(n => n.id !== node.id).map(n =>
              <option key={n.id} value={n.id}>{n.title} · {n.origin}</option>)}
          </select></label>
        </>}
        {action === 'add' && <div className="kw-switch"><LiquidIndicator activeKey={kind} selector='[aria-pressed="true"]' axis="horizontal" />{['文档', '目录', '视频', '题库'].map(k =>
          <button key={k} type="button" aria-pressed={kind === k} onClick={() => { setError(''); setKind(k) }}>{k}</button>)}</div>}
        {(action === 'folder' || action === 'add' && (kind === '文档' || folder)) &&
          <FolderPicker api={api} roots={roots} folder={folder} selection={selection} onChange={setSelection} />}
        {kind === '视频' && (videos.length ? <>
          <label className="term__field">视频<select value={jobId} onChange={e => setJob(e.target.value)}>
            {videos.map(v => <option key={v.id} value={v.id}>{v.title}</option>)}
          </select></label>
          <label className="term__field">定位时间（秒）<input type="number" required min="0" step="0.001" value={time} onChange={e => setTime(e.target.value)} /></label>
        </> : <p>请先在对话中添加视频。</p>)}
        {(kind === '题库' || action === 'practice') && <div className="kw-pick">
          {list.length ? list.map(({ id, title }) => <label key={id} className="term__check">
            <input type="checkbox" checked={picked.includes(id)} onChange={e => setPicked(target(picked, id, e.target.checked))} />{title}
          </label>) : <p>暂无可添加的资料。</p>}
        </div>}
        {action === 'practice' && <small>仅使用所选笔记的已保存版本，发送前可以在练习页核对。</small>}
      </fieldset>
      {error && <p className="term__problem" role="alert">{error}</p>}
      <footer className="term__foot"><button type="button" className="term__word" onClick={cancel}>取消</button>
        <button className="term__run" disabled={busy}><span>{busy ? '处理中…' : action === 'remove' ? '确认删除' : action === 'practice' ? '前往练习' : '确定'}</span></button>
      </footer>
    </form>
  </dialog>
}
