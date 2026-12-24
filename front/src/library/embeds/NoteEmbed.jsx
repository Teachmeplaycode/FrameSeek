import React, { useEffect, useRef, useState } from 'react'
import { GripHorizontal, Trash2 } from 'lucide-react'
import { answerQuiz, fence, newCard, parseCanvas, parseQuiz, quizKey } from './blocks.mjs'
import './embeds.css'

function Quiz({ quiz, api, document, offset, saved, onEdit }) {
  const [history, setHistory] = useState([])
  const [choice, setChoice] = useState(null)
  const [result, setResult] = useState(null)
  const [writing, setWriting] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(quiz)
  const [group] = useState(() => crypto.randomUUID())
  const key = saved && api && quizKey(api, document, offset)
  useEffect(() => {
    if (!key) return
    try {
      const records = JSON.parse(localStorage.getItem(key) || '[]')
      setHistory(records)
      const last = records.at(-1)
      if (last) {
        setChoice(last.choice)
        setResult(last)
      }
    } catch { setError('无法读取本机练习记录。') }
  }, [key])
  const submit = async () => {
    setError('')
    setWriting(true)
    try {
      const records = await answerQuiz(api, document, offset, quiz, choice)
      setHistory(records)
      setResult(records.at(-1))
    } catch (err) { setError(err.message || '无法记录本次作答。') }
    finally { setWriting(false) }
  }
  const updateOption = (i, value) => setDraft({ ...draft, options: draft.options.map((o, j) => i === j ? value : o) })
  if (editing && onEdit) return <section className="note-embed term ink" aria-label="编辑随堂练习">
    <div className="term__head"><strong className="term__name">编辑随堂练习</strong></div>
    <div className="term__form">
    <textarea aria-label="题干" maxLength={3000} value={draft.question}
      onChange={e => setDraft({ ...draft, question: e.target.value })}/>
    <small>选中正确选项</small>
    {draft.options.map((o, i) => <label key={i} className="ne-option">
      <input type="radio" name={group} aria-label={'正确答案 ' + (i + 1)} checked={draft.answer === i}
        onChange={() => setDraft({ ...draft, answer: i })}/>
      <input type="text" aria-label={'选项 ' + (i + 1)} maxLength={1200} value={o}
        onChange={e => updateOption(i, e.target.value)}/>
      <button type="button" aria-label={'删除选项 ' + (i + 1)} disabled={draft.options.length <= 2}
        onClick={() => setDraft({ ...draft, options: draft.options.filter((_, j) => i !== j),
          answer: draft.answer <= i ? Math.min(draft.answer, draft.options.length - 2) : draft.answer - 1 })}>
        <Trash2 size={14}/>
      </button>
    </label>)}
    <button type="button" className="term__word" disabled={draft.options.length >= 8}
      onClick={() => setDraft({ ...draft, options: [...draft.options, ''] })}>新增选项</button>
    <textarea aria-label="解析" maxLength={4000} value={draft.explanation || ''}
      onChange={e => setDraft({ ...draft, explanation: e.target.value })}/>
    </div>
    <div className="term__foot">
      <button type="button" className="term__word" onClick={() => { setDraft(quiz); setEditing(false) }}>取消</button>
      <button type="button" className="term__run" disabled={!parseQuiz(JSON.stringify(draft))}
        onClick={() => { onEdit(draft); setEditing(false) }}><span>应用到草稿</span></button>
    </div>
  </section>
  return <section className="note-embed term ink" aria-label="随堂练习">
    <div className="term__head">
      <strong className="term__name">随堂练习</strong>
      {onEdit && <button type="button" className="term__word" disabled={writing} onClick={() => setEditing(true)}>编辑题目</button>}
    </div>
    <p className="ne-question">{quiz.question}</p>
    <div className="ne-options">{quiz.options.map((o, i) => <label key={i} className="ne-choice"
      data-state={!result ? undefined : i === quiz.answer ? 'right' : i === result.choice ? 'wrong' : 'other'}>
      <input type="radio" name={group} checked={choice === i} disabled={!key || writing || !!result}
        onChange={() => setChoice(i)}/><i aria-hidden="true">{String.fromCharCode(65 + i)}</i><span>{o}</span>
    </label>)}</div>
    {result && <div className="ne-result" role="status" data-correct={result.correct || undefined}>
      <strong>{result.correct ? '回答正确' : '答错了，正确答案是 ' + quiz.options[quiz.answer]}</strong>
      <p>{quiz.explanation}</p>
    </div>}
    {error && <p className="term__problem" role="alert">{error}</p>}
    <div className="term__foot">
      <span>{key ? '本机本版本 · 已答 ' + history.length + ' 次' : '保存笔记后可以作答'}</span>
      {result ? <button type="button" className="term__word ne-again" onClick={() => { setResult(null); setChoice(null) }}>再答一次</button>
        : <button type="button" className="term__run" disabled={!key || writing || choice == null} onClick={submit}><span>提交答案</span></button>}
    </div>
  </section>
}

// A line runs from the edge of one card to the edge of the other, not from middle to middle.
function border(a, b) {
  const mid = n => [n.x + n.width / 2, n.y + n.height / 2]
  const [ax, ay] = mid(a), [bx, by] = mid(b)
  const cut = (n, x, y, dx, dy) => {
    const t = Math.min(dx ? n.width / 2 / Math.abs(dx) : Infinity, dy ? n.height / 2 / Math.abs(dy) : Infinity, .5)
    return [x + dx * t, y + dy * t]
  }
  return [...cut(a, ax, ay, bx - ax, by - ay), ...cut(b, bx, by, ax - bx, ay - by)]
}

function Canvas({ data, onEdit }) {
  const drag = useRef()
  const [moving, setMoving] = useState(null)
  const [undo, setUndo] = useState(null)
  const [link, setLink] = useState(null)
  const { nodes, edges } = data
  const left = Math.min(0, ...nodes.map(n => n.x)) - 16
  const top = Math.min(0, ...nodes.map(n => n.y)) - 16
  const width = Math.max(460, ...nodes.map(n => n.x + n.width - left + 16))
  const height = Math.max(190, ...nodes.map(n => n.y + n.height - top + 16))
  const edit = patch => {
    if (!onEdit) return
    const next = { ...data, ...patch }
    setUndo({ before: data, after: JSON.stringify(next) })
    onEdit(next)
  }
  const update = (id, patch) => edit({ nodes: nodes.map(n => n.id === id ? { ...n, ...patch } : n) })
  const display = nodes.map(n => moving?.id === n.id ? { ...n, ...moving } : n)
  const move = e => {
    const d = drag.current
    if (!d || d.pointer !== e.pointerId) return
    setMoving({ id: d.node.id, x: Math.max(left, Math.round(d.node.x + e.clientX - d.x)),
      y: Math.max(top, Math.round(d.node.y + e.clientY - d.y)) })
  }
  return <section className="note-embed term ink" aria-label="画布">
    <div className="term__head"><strong className="term__name">{link ? '选择另一张卡片连线' : '画布'}</strong>
      <span className="ne-tools">{onEdit ? <>
        {link && <button type="button" className="term__word" onClick={() => setLink(null)}>取消连线</button>}
        <button type="button" className="term__word" aria-label="撤销画布修改" disabled={!undo || JSON.stringify(data) !== undo.after}
          onClick={() => { onEdit(undo.before); setUndo(null); setLink(null) }}>撤销</button>
        <button type="button" className="term__word" aria-label="卡片" disabled={nodes.length >= 100} onClick={() => edit({ nodes: [...nodes, newCard(nodes.length)] })}>+ 卡片</button>
      </> : <>{nodes.length} 张卡片</>}</span>
    </div>
    <div className="ne-scroll">
      <div className="ne-board" style={{ width, height }}>
        <svg width={width} height={height} aria-label="连线">
          {edges.map(e => {
            const [x1, y1, x2, y2] = border(display.find(n => n.id === e.fromNode), display.find(n => n.id === e.toNode)).map((v, i) => v - (i % 2 ? top : left))
            return <g key={e.id}>
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor" strokeWidth="1.5"/>
              <circle cx={x1} cy={y1} r="3.5"/><circle cx={x2} cy={y2} r="3.5"/>
              {e.label && <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 7} textAnchor="middle" fill="currentColor">{e.label}</text>}
            </g>
          })}
        </svg>
        {display.map((node, i) => <div className="ne-card" key={node.id}
          style={{ left: node.x - left, top: node.y - top, width: node.width, height: node.height }}>
          {onEdit && <div className="ne-row">
            <button type="button" aria-label={'移动卡片 ' + (i + 1)} className="ne-drag" title="拖动或按方向键移动"
              onPointerDown={e => {
                e.currentTarget.setPointerCapture(e.pointerId)
                drag.current = { node, pointer: e.pointerId, x: e.clientX, y: e.clientY }
              }} onPointerMove={move} onPointerCancel={() => { drag.current = null; setMoving(null) }}
              onPointerUp={e => {
                if (drag.current?.pointer !== e.pointerId) return
                if (moving) update(node.id, moving)
                setMoving(null)
                drag.current = null
              }}
              onKeyDown={e => {
                const delta = { ArrowUp: [0, -10], ArrowDown: [0, 10], ArrowLeft: [-10, 0], ArrowRight: [10, 0] }[e.key]
                if (!delta) return
                e.preventDefault()
                e.stopPropagation()
                update(node.id, { x: node.x + delta[0], y: node.y + delta[1] })
              }}><GripHorizontal size={16}/></button>
            <button type="button" disabled={node.id === link || nodes.length < 2 || edges.length >= 300}
              onClick={() => {
                if (!link || !nodes.some(n => n.id === link)) return setLink(node.id)
                const existing = edges.find(e => e.fromNode === link && e.toNode === node.id)
                edit({ edges: existing ? edges.filter(e => e !== existing)
                  : [...edges, { id: crypto.randomUUID(), fromNode: link, toNode: node.id }] })
                setLink(null)
              }}>{link && edges.some(e => e.fromNode === link && e.toNode === node.id) ? '断开' : '连线'}</button>
            <button type="button" aria-label={'移除卡片 ' + (i + 1)} onClick={() => {
              setLink(null)
              edit({ nodes: nodes.filter(n => n.id !== node.id), edges: edges.filter(e => e.fromNode !== node.id && e.toNode !== node.id) })
            }}><Trash2 size={14}/></button>
          </div>}
          <textarea aria-label={'卡片 ' + (i + 1)} readOnly={!onEdit} value={node.text} maxLength={10000}
            onChange={e => update(node.id, { text: e.target.value })}/>
        </div>)}
      </div>
    </div>
  </section>
}

export default function NoteEmbed({ kind, code, offset, api, document, saved, onReplace, standalone }) {
  const value = kind === 'canvas' ? (standalone && !code.trim() ? { nodes: [], edges: [] } : parseCanvas(code)) : parseQuiz(code)
  if (!value) return <>
    <small>{kind === 'canvas' ? '暂不支持此画布，请检查文本卡片和连线格式。' : '练习格式有误，请在源码中核对。'}</small>
    <pre className="md-pre ink">{code}</pre>
  </>
  const onEdit = onReplace && (data => onReplace(standalone ? JSON.stringify(data, null, 2) : fence(kind, data)))
  return kind === 'canvas' ? <Canvas data={value} onEdit={onEdit}/>
    : <Quiz key={JSON.stringify([document.revision, offset, saved, code])} quiz={value}
      {...{ api, document, offset, saved, onEdit }}/>
}
