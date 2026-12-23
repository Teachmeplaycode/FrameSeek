import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { apiUrl, findObject } from '../api/client'
import { storageClient } from '../storage/sync.mjs'
import { fmtBytes, fmtTime } from '../lib/format'
import { IconArrowLeft, IconArrowRight, IconClose } from './Icons'
import ObjectFrame, { Detail, Outline } from './ObjectFrame'
import '../styles/object-finder.css'

const periods = [['all', '全片'], ['earlier', '往前找'], ['later', '往后找']]
const cloudLabels = {
  saved: '已保存到私有 OBS，RDS 已登记索引。',
  reused: '已按 RDS 清单从私有 OBS 读回并校验索引。',
  cached: '已核对 RDS 清单，复用站点缓存，无需再次下载。',
  pending: '仅保存了站点副本，云端写入未完成。下次勾选时会重试。',
  unavailable: '云端索引暂不可用，本次使用会话画面查找。',
  full: '备份空间已满，本次未保存云端索引。',
}
const sourceLabels = { built: '本次生成', session: '复用会话索引', copy: '站点副本', obs: '私有 OBS' }

function Stats({ stats }) {
  return <>
    {cloudLabels[stats.cloud] && <p className="term__help">{cloudLabels[stats.cloud]}</p>}
    <details className="object-stats">
      <summary>筛查 {stats.scanned} 帧 · 复核 {stats.refined} 帧 · {stats.elapsed_ms} ms</summary>
      <p className="term__help">{sourceLabels[stats.source]}，共 {stats.indexed} 帧（{fmtBytes(stats.bytes)}）。跳过参考帧前后 {stats.excluded_seconds} 秒
        {stats.skipped > 0 ? '和 ' + stats.skipped + ' 个缺失画面' : ''}。耗时为服务端处理时间。</p>
    </details>
  </>
}

function CandidateList({ matches, active, frames, onChoose }) {
  return <div className="object-matches" role="group" aria-label="相似候选">
    {matches.map((match, i) => {
      const frame = frames.find(f => f.index === match.index)
      if (!frame) return null
      const label = i === 0 ? '最相似' : match.different_position ? '另一位置' : '候选'
      return <button key={match.index} type="button" aria-pressed={active === frame.index}
        aria-label={label + ' ' + fmtTime(frame.time)} onClick={() => onChoose(frame)}>
        <span><img src={frame.src} alt="" draggable={false} /><Outline box={match.box} /></span>
        <time>{fmtTime(frame.time)}</time>
        <small>{i === 0 || match.different_position ? label : ''}</small>
      </button>
    })}
  </div>
}

function boxProblem(box, size) {
  if (!box) return ''
  const w = box[2] - box[0]
  const h = box[3] - box[1]
  if (w * h > .5) return '选区超过画面一半，请贴近物品重画。'
  if (Math.round(w * size[0]) < 10 || Math.round(h * size[1]) < 10) return '选区太小，请把物品边缘也框进来。'
  return ''
}

export default function ObjectFinder({ jobId, frames, time, scope, original, onClose, onView, onAttach }) {
  const dialog = useRef(null)
  const request = useRef(null)
  const ready = frames.filter(f => f.src && (!f.status || f.status === 'ok')).sort((a, b) => a.time - b.time)
  const [reference, setReference] = useState(() => ready.reduce((best, f) => (
    !best || Math.abs(f.time - time) < Math.abs(best.time - time) ? f : best
  ), null))
  const [box, setBox] = useState(null)
  const [size, setSize] = useState([0, 0])
  const [period, setPeriod] = useState('all')
  const [available, setAvailable] = useState(false)
  const [cloud, setCloud] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [viewing, setViewing] = useState(null)
  const [error, setError] = useState('')
  const [failed, setFailed] = useState(false)
  const frame = viewing ?? reference
  const at = ready.findIndex(f => f.index === frame?.index)
  const active = result?.matches.find(m => m.index === frame?.index)
  const invalid = boxProblem(box, size)
  const reviewing = Boolean(viewing)

  useEffect(() => {
    const element = dialog.current
    element.showModal()
    return () => { request.current?.abort(); element.close() }
  }, [])
  useEffect(() => {
    if (!scope) return
    const controller = new AbortController()
    storageClient(apiUrl, scope, controller.signal).status().then(status => {
      setAvailable(status.provider === 'huawei_obs' && status.catalog === 'postgres' && status.mode === 'obs')
    }).catch(() => {}) // Site-only search remains available without a sync service.
    return () => controller.abort()
  }, [scope])

  const reset = () => {
    setResult(null)
    setViewing(null)
    setError('')
    setFailed(false)
  }
  const choose = next => {
    setFailed(false)
    if (reviewing) setViewing(next)
    else {
      reset()
      setBox(null)
      setReference(next)
    }
  }
  const search = async () => {
    if (!box || busy || invalid || failed) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const data = await findObject(jobId, { frame: reference.index, box, period, cloud: available && cloud }, scope, controller.signal)
      if (controller.signal.aborted) return
      const top = ready.find(f => f.index === data?.matches?.[0]?.index)
      if (!data?.stats || !Array.isArray(data.matches) || (data.matches.length && !top)) {
        throw new Error('画面列表已变化，请刷新后重新查找。')
      }
      setResult(data)
      setViewing(top || null)
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message || '查找失败，请重试。')
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  const leave = action => { onClose(); action() }

  return createPortal(
    <dialog className="sheet object-finder term ink" ref={dialog} aria-labelledby="object-finder-title"
      onCancel={e => { e.preventDefault(); onClose() }} onKeyDown={e => e.stopPropagation()}>
      <header className="term__head">
        <h2 id="object-finder-title" className="term__name">框选寻物</h2>
        <button type="button" aria-label="关闭寻物" className="icon-btn" onClick={onClose}><IconClose /></button>
      </header>
      {frame && at >= 0 ? <>
        <div className="object-finder__body">
          <section className="object-view">
            <ObjectFrame key={frame.index + '-' + reviewing} box={reviewing ? active?.box : box} frame={frame}
              onFailure={() => setFailed(true)} onLoad={(w, h) => setSize([w, h])}
              onChange={reviewing || busy ? null : next => { reset(); setBox(next) }} />
            <div className="object-view__rail">
              <button type="button" className="icon-btn" disabled={busy || at === 0} onClick={() => choose(ready[at - 1])}
                aria-label="上一采样帧"><IconArrowLeft size={17} /></button>
              <input type="range" className="term__range" aria-label="切换采样画面" min="0" max={ready.length - 1} value={at}
                style={{ '--fill': (at / Math.max(1, ready.length - 1)) * 100 + '%' }}
                aria-valuetext={fmtTime(frame.time)} disabled={busy} onChange={e => choose(ready[e.target.valueAsNumber])} />
              <button type="button" className="icon-btn" disabled={busy || at === ready.length - 1} onClick={() => choose(ready[at + 1])}
                aria-label="下一采样帧"><IconArrowRight size={17} /></button>
            </div>
            <p className="object-view__title">
              <span>{reviewing ? active ? '相似画面' : '相邻采样画面' : '参考画面'} <time>{fmtTime(frame.time)}</time></span>
              <span>第 {at + 1} / {ready.length} 帧</span>
            </p>
            {failed ? <p role="alert">画面读取失败，请换一帧或刷新后重试。</p> : null}
            {reviewing ? <CandidateList matches={result.matches} frames={ready} active={frame.index} onChoose={choose} /> : null}
          </section>
          <section className="object-finder__side" aria-busy={busy}>
            <div>
              <div className="object-finder__row">
                <strong>{reviewing ? '找到 ' + result.matches.length + ' 个候选' : '要找什么物品？'}</strong>
                {box && !reviewing ? <button type="button" className="term__word" disabled={busy} onClick={() => { reset(); setBox(null) }}>重画</button> : null}
              </div>
              <p className="term__help">{reviewing ? '这些画面外观相似。拖动滑条查看前后，确认是否为同一件物品。' : '在画面上拖动，或依次点两个对角。尽量贴近物品，少框背景。'}</p>
              {box && !invalid && <div className="object-details">
                <Detail src={reference.src} box={box} label={'选区 ' + fmtTime(reference.time)} />
                {active && <Detail src={frame.src} box={active.box} label={'候选 ' + fmtTime(frame.time)} />}
              </div>}
            </div>
            {reviewing ? null : <div className="object-period" role="group" aria-label="查找范围">
              {periods.map(([value, label]) => <button type="button" key={value} disabled={busy}
                aria-pressed={period === value} onClick={() => { reset(); setPeriod(value) }}>{label}</button>)}
            </div>}
            {available && !reviewing && <div>
              <label className="term__check"><input type="checkbox" checked={cloud} disabled={busy}
                onChange={e => { setCloud(e.target.checked); reset() }} />在华为云保存并复用索引</label>
              {cloud && <p className="term__help">私有 OBS 保存全片采样缩略图，RDS 保存清单。不另存原片和选框。删除视频后仍保留，可在「备份与迁移」中移除。</p>}
            </div>}
            {result && !reviewing ? <p role="status">未找到足够相似的画面。可以换个角度，或把范围改为全片。</p> : null}
            {result && <div><Stats stats={result.stats} /></div>}
          </section>
        </div>
        {busy ? <div className="term__bar" aria-hidden="true"><span /></div> : null}
        <footer className="term__foot">
          {reviewing ? <>
            <button type="button" className="term__word" onClick={reset}>返回选框</button>
            <button type="button" className="term__word object-finder__attach" disabled={failed}
              onClick={() => leave(() => onAttach(frame))}>附加到提问</button>
            <button type="button" className="term__run" disabled={failed}
              onClick={() => leave(() => onView(frame.time))}>{original ? '回看原片' : '定位到时间轴'}<span aria-hidden="true">→</span></button>
          </> : <>
            {invalid || error ? <p role="alert">{invalid || error}</p> : <p>仅查找已采样画面，会跳过参考帧及附近时刻。</p>}
            <button type="button" className="term__run" onClick={search} disabled={busy || !box || Boolean(invalid) || failed}>
              {busy ? '正在查找…' : '查找相似画面'}<span aria-hidden="true">↵</span>
            </button>
          </>}
        </footer>
      </> : <p role="alert">参考帧已失效，请重新打开视频。</p>}
    </dialog>, document.body,
  )
}
