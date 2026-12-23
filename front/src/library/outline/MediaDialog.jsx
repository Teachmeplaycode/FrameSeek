import React, { useEffect, useRef, useState } from 'react'
import { MaterialDialog } from '../MaterialPreview'
import { getLinkJob } from '../../api/client'
import { noteMoment, playbackCitation, reviewPlayback } from '../../study/reviewVideo'
import { noteLinks, mediaSpec } from '../editor/markdown.mjs'
import { resolveNotePath } from '../paths.mjs'
import NoteContent from '../editor/NoteContent'
import { parseOutline } from './outline'

export default function MediaDialog({ draft, api, file, sessions = [], video, onApply, onCancel, onVideo }) {
  const sources = sessions.filter(s => s.kind !== 'images' && /^[\w-]{1,96}$/.test(s.id))
  if (video?.jobId && !sources.some(s => s.id === video.jobId)) sources.unshift({ id: video.jobId, title: video.title || '当前视频' })
  const [job, setJob] = useState(sources[0]?.id || '')
  const [path, setPath] = useState('')
  const [start, setStart] = useState('0')
  const [end, setEnd] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef()
  useEffect(() => () => pending.current?.abort(), [])
  const ranges = draft.sections
  const nodes = parseOutline(draft.text).nodes.filter(n => ranges.some(s => s.offset === n.offset))
  const existing = noteLinks(draft.text).filter(link => ranges.some(s => link.start >= s.offset && link.end <= s.end) &&
    (noteMoment(link.target) || mediaSpec(resolveNotePath(file.path, link.target), link.target)?.kind === 'video'))
  const apply = async () => {
    const controller = pending.current = new AbortController()
    setBusy(true)
    setError('')
    try {
      const time = Number(start)
      if (!start.trim() || !(time >= 0 && time < 10000000)) throw new Error('请填写有效的开始时间。')
      let link
      if (job) {
        const data = await getLinkJob(job, { signal: controller.signal })
        if (!reviewPlayback({ jobId: job, time }, data)) throw new Error('视频已不可用或时间超出时长。')
        link = playbackCitation(job, time, data.video.title)
      } else {
        const relative = resolveNotePath(file.path, path)
        if (!relative || !/\.(mp4|webm)$/i.test(relative) || /[#?]/.test(path) ||
          (end && !(Number(end) > time && Number(end) < 10000000))) throw new Error('请检查相对路径和结束时间。')
        const asset = await api.readAsset(file.rootId, relative)
        if (!asset.mime?.startsWith('video/')) throw new Error('请选择视频附件。')
        const target = path.trim().split('/').map(p => encodeURIComponent(p).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/')
        link = '![视频片段](' + target + '#t=' + time + (end ? ',' + Number(end) : '') + ')'
      }
      const latest = await api.readById(file.rootId, file.documentId)
      if (latest.revision !== draft.revision || latest.path !== file.path) throw new Error('笔记已变化，请重新读入后再关联。')
      if (controller.signal.aborted) return
      let text = draft.text
      for (const { headingEnd } of nodes.reverse()) {
        text = text.slice(0, headingEnd) + '\n\n' + link + '\n' + text.slice(headingEnd)
      }
      onApply(text)
    } catch (e) {
      if (!controller.signal.aborted) setError(e.message)
    } finally { setBusy(false) }
  }
  return <MaterialDialog title="关联视频" onCancel={onCancel}>
    <p>追加到 {nodes.map(n => '第 ' + n.line + ' 行「' + n.title + '」').join('、')} 的标题下方，保存笔记后生效。</p>
    <div className="material-list">
      {existing.map(link => {
        const moment = noteMoment(link.target)
        return moment
          ? <button type="button" className="term__choice" key={link.start} onClick={() => { onCancel(); onVideo(moment) }}>回看已关联视频 · {moment.time} 秒</button>
          : <NoteContent key={link.start} block={{ text: draft.text.slice(link.start, link.end) }} document={file} readAsset={api.readAsset}/>
      })}
      <label className="term__field">视频来源<select value={job} onChange={e => setJob(e.target.value)}>
        {sources.map(s => <option key={s.id} value={s.id}>{s.title || s.id}</option>)}
        <option value="">目录内的附件</option>
      </select></label>
      {!job && <label className="term__field">相对路径<input value={path} onChange={e => setPath(e.target.value)} placeholder="视频/示例.mp4"/></label>}
      <label className="term__field">开始秒数<input type="number" min="0" step="0.1" value={start} onChange={e => setStart(e.target.value)}/></label>
      {!job && <label className="term__field">结束秒数<input type="number" min="0" step="0.1" value={end} onChange={e => setEnd(e.target.value)} placeholder="可选"/></label>}
    </div>
    {error && <p className="material-error" role="alert">{error}</p>}
    <footer className="term__foot"><span>从 {start || 0} 秒开始{!job && end && '，到 ' + end + ' 秒结束'}</span>
      <button type="button" className="term__run" disabled={busy || !(path || job)} onClick={apply}><span>应用到草稿</span></button></footer>
  </MaterialDialog>
}
