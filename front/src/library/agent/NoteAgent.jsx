import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bot, X } from 'lucide-react'
import { apiUrl, fetchSource, getLinkJob } from '../../api/client'
import { listNoteMistakes } from '../knowledge/recall'
import { available, reviews, runTool, tools, updateReview, videoText } from './tools.mjs'
import { applyChange, current } from './transactions.mjs'
import './agent.css'

async function chooseTool(instruction, api, file, video, signal) {
  const response = await fetch(apiUrl('/api/learning/note-agent'), {
    method: 'POST', signal, credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...(api.hosted && !api.local ? { 'X-Study-Scope': api.scope } : {}) },
    body: JSON.stringify({ instruction, has_note: !!file, has_video: !!video?.jobId }),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) {
    const detail = result?.detail
    throw new Error((typeof detail === 'string' ? detail : detail?.message) || '助手暂不可用，请直接选择工具。')
  }
  return result
}

async function getVideo(jobId, signal) {
  const [job, source] = await Promise.all([getLinkJob(jobId, { signal }), fetchSource(jobId, { signal })])
  return { job, source }
}

function Preview({ result, pending, onRun, onDiscard, onSource }) {
  const [skip, setSkip] = useState([])
  if (result.kind === 'sources') {
    return <section><strong>{result.title}</strong>
      {!result.items.length && <p role="status">没有匹配结果。</p>}
      {result.items.map((item, i) => <div className="na-source" key={i}>
        <div><strong>{item.label}</strong><small>{item.excerpt}</small></div>
        <button type="button" className="term__word" disabled={pending} onClick={() => onSource(item)}>
          {item.practice ? '去出题' : item.retry ? '再练' : item.days != null ? '安排 ' + item.days + ' 天后复习' :
            item.ref.mapOffset != null ? '在导图中定位' : '查看原文'}
        </button>
      </div>)}
    </section>
  }
  const edit = result.kind === 'edit'
  const chosen = edit ? result : { ...result, rows: result.rows.filter(row => !skip.includes(row)) }
  return <section>
    {edit ? <>
      <strong>修改预览 · {result.path} · 第 {result.line} 行</strong>
      {result.before && <pre className="na-before">− {result.before}</pre>}
      {result.after && <pre className="na-after">+ {result.after}</pre>}
    </> : <>
      <strong>移动预览 · 已选 {chosen.rows.length} 篇</strong>
      {result.rows.map(row => <label key={row.documentId} className="term__check">
        <input type="checkbox" disabled={pending} checked={!skip.includes(row)}
          onChange={e => setSkip(e.target.checked ? skip.filter(x => x !== row) : [...skip, row])}/>
        <span>{row.path} → {row.to}</span>
      </label>)}
    </>}
    <div className="na-actions">
      <button type="button" className="term__word" disabled={pending} onClick={onDiscard}>取消</button>
      <button type="button" className="term__run" disabled={pending || (!edit && !chosen.rows.length)}
        onClick={() => onRun(chosen)}><span>{edit ? '确认保存' : '确认移动'}</span></button>
    </div>
  </section>
}

function Panel({ api, file, video, disabled, onClose, onOpen, onPractice, onRetry, onChanged, undo, setUndo }) {
  const dialog = useRef()
  const active = useRef()
  const [name, setName] = useState('ai')
  const [inputs, setInputs] = useState({})
  const [result, setResult] = useState(null)
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [scheduled, setScheduled] = useState([])
  useEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => {
      active.current?.abort()
      node.close()
    }
  }, [])
  useEffect(() => {
    try { setScheduled(reviews(api, file)) } catch { setScheduled([]) }
  }, [api, file])
  const run = async (work, writing = false) => {
    if (active.current || disabled) return
    const ctl = new AbortController()
    active.current = ctl
    setPending(writing ? 'writing' : 'reading')
    setStatus('')
    setError('')
    try { await work(ctl.signal) }
    catch (err) { if (!ctl.signal.aborted) setError(err.message || '操作失败，请重试。') }
    finally {
      if (active.current === ctl) {
        active.current = null
        setPending('')
      }
    }
  }
  const submit = e => {
    e.preventDefault()
    run(async signal => {
      setResult(null)
      const call = name === 'ai' ? await chooseTool(inputs.instruction, api, file, video, signal)
        : { name, args: inputs }
      const preview = await runTool(call, { api, file, video, mistakes: listNoteMistakes, signal,
        getVideo: id => getVideo(id, signal) })
      if (!signal.aborted) setResult(preview)
    })
  }
  const commit = (plan, reverting = false) => run(async signal => {
    if (plan.moment && (plan.moment.jobId !== video?.jobId ||
        plan.citation !== await videoText(plan.moment, id => getVideo(id, signal)))) {
      throw new Error('原视频已变化，请重新预览。')
    }
    signal.throwIfAborted()
    let applied
    try { applied = await applyChange(api, plan) }
    catch (err) {
      if (!signal.aborted) onChanged({ documents: [] })
      throw err
    }
    if (signal.aborted) return
    setUndo(reverting ? null : applied.inverse)
    setStatus(reverting ? '已撤销上次修改。' : plan.kind === 'edit' ? '已保存修改。' : '已移动 ' + applied.documents.length + ' 篇。')
    setResult(null)
    onChanged({ documents: applied.documents })
  }, true)
  const source = ({ ref, retry, practice, days, removeId }) => run(async signal => {
    if (days != null || removeId) {
      await updateReview(api, ref, days, removeId, signal)
      signal.throwIfAborted()
      setScheduled(reviews(api, file))
      setResult(null)
      setStatus(removeId ? '已移除复习安排。' : '已记录在本机的复习安排。')
      return
    }
    const doc = await current(api, ref)
    signal.throwIfAborted()
    if (retry) {
      const rows = await listNoteMistakes(api)
      signal.throwIfAborted()
      if (!rows.some(r => r.setId === retry.setId && r.questionId === retry.questionId &&
        r.noteSource.rootId === ref.rootId && r.noteSource.documentId === ref.documentId &&
        r.noteSource.revision === ref.revision)) throw new Error('错题关联已变化，请重新查询。')
      onRetry(retry)
    } else if (practice) onPractice(doc, ref.ranges)
    else onOpen(ref)
    onClose()
  })
  const ai = name === 'ai'
  const params = ai ? { instruction: '描述一个操作' } : tools[name][1]
  const clear = () => { setResult(null); setError(''); setStatus('') }
  const close = () => {
    if (pending === 'writing') return
    active.current?.abort()
    onClose()
  }
  return <dialog ref={dialog} className="note-agent term ink" aria-label="笔记助手" onCancel={e => { e.preventDefault(); close() }}
    onKeyDown={e => e.stopPropagation()}>
    <header className="term__head"><strong className="term__name">笔记助手</strong>
      <span className="note-agent__file">{file?.path || '打开笔记后可以用更多工具'}</span>
      <button type="button" className="icon-btn" aria-label="关闭助手" disabled={pending === 'writing'} onClick={close}><X size={16}/></button>
    </header>
    <form className="term__form" onSubmit={submit}>
      <select aria-label="助手工具" value={name} disabled={!!pending} onChange={e => {
        clear()
        setName(e.target.value)
        setInputs(Object.fromEntries(Object.keys(tools[e.target.value]?.[1] || {}).map(key => [key, ''])))
      }}>
        <option value="ai">AI 选择工具</option>
        {Object.entries(tools).filter(([key]) => available(key, file, video))
          .map(([key, [label]]) => <option key={key} value={key}>{label}</option>)}
      </select>
      {Object.entries(params).map(([key, label]) => {
        const Tag = ['instruction', 'text', 'before', 'after'].includes(key) ? 'textarea' : 'input'
        return <Tag key={key} value={inputs[key] ?? ''} disabled={!!pending} aria-label={label}
          placeholder={ai ? '例如，搜索“候鸟”，或把“观察日记”改成“野外笔记”' : label}
          maxLength={Tag === 'textarea' ? 1200 : 256} required={!(key === 'after' || (key === 'heading' && name !== 'locate_heading'))}
          onChange={e => { clear(); setInputs({ ...inputs, [key]: e.target.value }) }}/>
      })}
      <div className="na-actions">
        <small>{ai ? '仅发送输入的要求给模型。写入前需确认。' : '直接调用工具，无需模型。'}</small>
        <button className="term__run" disabled={!!pending || disabled} type="submit">
          <span>{pending === 'writing' ? '保存中…' : pending ? '处理中…' : '继续'}</span>
        </button>
      </div>
    </form>
    {pending && <div className="term__bar" aria-hidden="true"><span/></div>}
    {disabled && <p className="term__problem" role="alert">笔记已变化，请关闭后重新核对。</p>}
    {error && <p className="term__problem" role="alert">{error}</p>}
    {status && <p className="note-agent__status" role="status">{status}</p>}
    {result && <Preview result={result} pending={!!pending || disabled} onRun={commit} onDiscard={clear} onSource={source}/>}
    {undo && !result && <button type="button" className="note-agent__undo term__word" disabled={!!pending || disabled} onClick={() => commit(undo, true)}>
      撤销上次{undo.kind === 'edit' ? '修改 · ' + undo.path : '移动 · ' + undo.rows.length + ' 篇'}
    </button>}
    {!!scheduled.length && <section>
      <strong>本篇复习安排 · 仅此设备和版本</strong>
      {scheduled.map(row => <div className="na-source" key={row.id}>
        <div>{new Date(row.due).toLocaleDateString()} · 第 {file.text.replace(/\r\n?/g, '\n').slice(0, row.ref.ranges[0][0]).split('\n').length} 行</div>
        <button type="button" className="term__word" disabled={!!pending || disabled} onClick={() => source(row)}>复习</button>
        <button type="button" className="term__word" disabled={!!pending || disabled} onClick={() => source({ ...row, removeId: row.id })}>移除</button>
      </div>)}
    </section>}
  </dialog>
}

export default function NoteAgent(props) {
  const [open, setOpen] = useState(false)
  const [undo, setUndo] = useState(null)
  const scope = props.api.scope || ''
  return <>
    <button type="button" className="icon-btn" aria-label="笔记助手" title="笔记助手" disabled={props.disabled}
      onClick={() => setOpen(true)}><Bot size={18}/></button>
    {open && createPortal(<Panel key={scope} {...props} undo={undo?.scope === scope ? undo.value : null}
      setUndo={value => setUndo({ scope, value })} onClose={() => setOpen(false)}/>, document.body)}
  </>
}
