import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import { prefersReducedMotion } from '../lib/motion'
import { clock, host } from '../lib/steps'
import { actionState } from '../lib/executionRecord'
import { apiUrl } from '../api/client'
import { IconChevron, IconExpand } from './Icons'
import FrameLightbox from './FrameLightbox'
import { captureWindowOrigin } from '../lib/window-motion'

// Visual detail of one step, animated on first open: probability meters fill, result rows arrive in
// order and get their verdict, a page scan sweeps window by window. Never print raw tool I/O.

const VERDICT = {
  reliable: { label: '可靠', tone: 'ok' },
  unreliable: { label: '存疑', tone: 'warn' },
  irrelevant: { label: '无关', tone: 'off' },
}

function useEntrance(ref, deps) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || prefersReducedMotion()) return undefined
    const ctx = gsap.context(() => {
      const tl = gsap.timeline()
      tl.from(el.querySelectorAll('[data-row]'), { opacity: 0, y: 6, duration: 0.24, ease: 'power2.out', stagger: 0.05 })
      el.querySelectorAll('[data-fill]').forEach((bar) => {
        tl.fromTo(bar, { scaleX: 0 }, { scaleX: 1, duration: 0.6, ease: 'power2.out' }, 0.12)
      })
      tl.from(el.querySelectorAll('[data-stamp]'), { opacity: 0, scale: 1.4, duration: 0.2, ease: 'back.out(1.4)', stagger: 0.05 }, 0.3)
      tl.to(el.querySelectorAll('[data-drop]'), { opacity: 0.45, duration: 0.3, ease: 'power2.inOut', stagger: 0.05 }, 0.5)
      tl.fromTo(el.querySelectorAll('[data-strike]'), { scaleX: 0 }, { scaleX: 1, duration: 0.3, ease: 'power2.inOut', stagger: 0.05 }, 0.5)
      const segs = el.querySelectorAll('[data-seg]')
      if (segs.length) tl.fromTo(segs, { opacity: 0.15 }, { opacity: 1, duration: 0.2, ease: 'power2.out', stagger: 0.18 }, 0.1)
    }, el)
    return () => ctx.revert()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}

const INTENT_NAMES = { tutorial: '教程操作', content: '视频内容', science: '科普核查', verify: '核实说法', fraud: '风险问题', chat: '与视频无关' }

function Meter({ p, threshold = 0.5, label }) {
  return (
    <div className="viz-meter" data-row>
      <div className="viz-meter__track">
        <span className="viz-meter__fill" data-fill style={{ width: `${Math.round(p * 100)}%` }} />
        <span className="viz-meter__threshold" style={{ left: `${threshold * 100}%` }} title={`阈值 ${threshold}`} />
      </div>
      <span className="viz-meter__value mono-sm">{label} {p.toFixed(2)}</span>
    </div>
  )
}

function Results({ results }) {
  return (
    <ol className="viz-results">
      {results.map((r, i) => {
        const v = VERDICT[r.verdict]
        const dropped = r.verdict === 'irrelevant'
        return (
          <li key={`${r.url}-${i}`} className="viz-result" data-row {...(dropped ? { 'data-drop': '' } : {})}>
            <span className="viz-result__main">
              <a href={r.url} target="_blank" rel="noreferrer" className="viz-result__title">
                {r.title}
                {dropped ? <i className="viz-result__strike" data-strike /> : null}
              </a>
              <span className="viz-result__host mono-sm">{r.host || host(r.url)}</span>
            </span>
            {r.p ? (
              <span className="viz-result__split" title={Object.entries(r.p).map(([k, x]) => `${VERDICT[k]?.label || k} ${x.toFixed(2)}`).join(' · ')}>
                {['reliable', 'unreliable', 'irrelevant'].map((k) => (
                  <i key={k} className={`viz-split viz-split--${VERDICT[k].tone}`} data-fill style={{ width: `${(r.p[k] || 0) * 100}%` }} />
                ))}
              </span>
            ) : null}
            {v ? <span className={`viz-stamp viz-stamp--${v.tone}`} data-stamp>{v.label}</span> : null}
          </li>
        )
      })}
    </ol>
  )
}

function PageScan({ d }) {
  const blocked = d.blocked
  const windows = Math.max(1, d.windows || 1)
  return (
    <div className="viz-page" data-row>
      <a href={d.url} target="_blank" rel="noreferrer" className="viz-page__title">{d.title || d.url}</a>
      <span className="viz-page__host mono-sm">{d.host} · 第 {d.from + 1}–{d.to} 字 / 共 {d.total} 字</span>
      <div className="viz-scan">
        <span className="viz-scan__label mono-sm">注入扫描</span>
        <span className="viz-scan__segs">
          {Array.from({ length: windows }, (_, i) => (
            <i key={i} className={`viz-scan__seg ${blocked && i === windows - 1 ? 'is-hit' : ''}`} data-seg />
          ))}
        </span>
        <span className={`viz-stamp viz-stamp--${blocked ? 'warn' : d.risk == null ? 'off' : 'ok'}`} data-stamp>
          {blocked ? `已拦截 ${d.risk.toFixed(2)}` : d.risk == null ? '未检查' : `安全 ${d.risk.toFixed(2)}`}
        </span>
      </div>
    </div>
  )
}

function Papers({ papers }) {
  return (
    <ol className="viz-papers">
      {papers.map((p, i) => (
        <li key={`${p.url}-${i}`} className="viz-paper" data-row>
          <a href={p.url} target="_blank" rel="noreferrer" className="viz-paper__title">{p.title}</a>
          <span className="viz-paper__meta mono-sm">
            {[(p.authors || []).join('、'), p.year, p.venue].filter(Boolean).join(' · ')}
          </span>
          {p.citations != null ? <span className="viz-paper__cites mono-sm" data-stamp>被引 {p.citations}</span> : null}
        </li>
      ))}
    </ol>
  )
}

function Hits({ hits, onSeek }) {
  return (
    <ol className="viz-hits">
      {hits.map((h, i) => (
        <li key={i} data-row>
          <button type="button" className="ts-chip" onClick={() => onSeek?.(h.t)}>{clock(h.t)}</button>
          <span>{h.source === 'screen' ? <span className="viz-stamp viz-stamp--off viz-hits__source">字幕</span> : null}{h.text}</span>
        </li>
      ))}
    </ol>
  )
}

const fine = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}`
const SPEEDS = [0.25, 0.5, 1]

// Slow-motion replay: the frames of a few seconds played back slower than real time, or stepped
// through one by one; the strip below jumps to any frame, and the time button seeks the video there.
// Clicking the picture or a thumbnail enlarges it in the middle of the screen.
// autoPlay: start playing at once (a replay framed by hand asked to be played); the frames are all
// fetched up front, and playing only moves on to a frame that has arrived, so the picture never blanks.
export function Replay({ d, onSeek, autoPlay = false }) {
  const frames = d.frames || []
  const times = d.times || []
  const [at, setAt] = useState(0)
  const [playing, setPlaying] = useState(autoPlay)
  const [speed, setSpeed] = useState(0.25)
  const [zoom, setZoom] = useState(null)
  const [loaded, setLoaded] = useState(() => new Set())
  const stripRef = useRef(null)
  useEffect(() => {
    let live = true
    const images = frames.map((src, i) => {
      const img = new Image()
      img.onload = img.onerror = () => { if (live) setLoaded((had) => new Set(had).add(i)) }
      img.src = apiUrl(src)
      return img
    })
    return () => { live = false; images.forEach((img) => { img.onload = img.onerror = null }) }
  }, [frames.join('|')]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!playing || frames.length < 2) return undefined
    const t = setInterval(() => setAt((i) => (loaded.has((i + 1) % frames.length) ? (i + 1) % frames.length : i)), 1000 / (d.fps * speed))
    return () => clearInterval(t)
  }, [playing, speed, d.fps, frames.length, loaded])
  // Keep the current thumbnail in view while stepping or playing (scroll the strip only, not the page).
  useEffect(() => {
    const strip = stripRef.current
    const el = strip?.children[at]
    if (!el) return
    const left = el.offsetLeft - strip.offsetLeft
    if (left < strip.scrollLeft) strip.scrollLeft = left
    else if (left + el.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left + el.offsetWidth - strip.clientWidth
  }, [at])
  const step = (k) => { setPlaying(false); setAt((i) => (i + k + frames.length) % frames.length) }
  const open = (i, control) => {
    const entranceOrigin = captureWindowOrigin(control)
    setPlaying(false)
    setAt(i)
    setZoom({ entranceOrigin })
  }
  if (!frames.length) return null
  return (
    <div className="viz-replay" data-row>
      <button type="button" className="viz-replay__stage" onClick={(event) => open(at, event.currentTarget)} title="放大查看" aria-label={`放大查看 ${fine(times[at] ?? 0)}`}>
        <img src={apiUrl(frames[at])} alt={`复看画面 ${fine(times[at] ?? 0)}`} />
        <span className="viz-replay__stamp mono-sm">{fine(times[at] ?? 0)} · {at + 1}/{frames.length}</span>
        <span className="viz-replay__zoom" aria-hidden="true"><IconExpand size={14} /></span>
      </button>
      <div className="viz-replay__controls">
        <button type="button" className="icon-btn viz-replay__prev" aria-label="上一帧" onClick={() => step(-1)}><IconChevron size={12} /></button>
        <button type="button" className="btn btn--ghost" onClick={() => setPlaying((v) => !v)}>{playing ? '暂停' : '慢放'}</button>
        <button type="button" className="icon-btn" aria-label="下一帧" onClick={() => step(1)}><IconChevron size={12} /></button>
        <span className="viz-replay__speeds">
          {SPEEDS.map((s) => (
            <button key={s} type="button" className="chip-btn" data-on={speed === s || undefined} onClick={() => setSpeed(s)}>{s === 1 ? '原速' : `${s}×`}</button>
          ))}
        </span>
        <button type="button" className="ts-chip" onClick={() => onSeek?.(times[at] ?? 0)} title="在原视频里跳到这一帧">{fine(times[at] ?? 0)}</button>
      </div>
      <ol ref={stripRef} className="viz-replay__strip">
        {frames.map((src, i) => (
          <li key={src}>
            <button type="button" data-on={i === at || undefined} onClick={(event) => open(i, event.currentTarget)} aria-label={`放大第 ${i + 1} 帧 ${fine(times[i] ?? 0)}`}>
              <img src={apiUrl(src)} alt="" loading="lazy" />
            </button>
          </li>
        ))}
      </ol>
      {zoom ? (
        <FrameLightbox
          entranceOrigin={zoom.entranceOrigin}
          items={frames.map((src, i) => ({ src: apiUrl(src), time: times[i] ?? 0, tag: '慢放', kind: 'replay' }))}
          at={at} onAt={setAt} onClose={() => setZoom(null)} onSeek={onSeek}
        />
      ) : null}
      <p className="mono-sm muted">每秒 {d.fps} 帧 · 共 {frames.length} 帧{d.clipped ? ' · 只复看了前 10 秒' : ''}</p>
    </div>
  )
}

const BARS = '▁▂▃▄▅▆▇█'

// measure_motion: what the instruments read off a dense decode, and the two pictures they drew.
function Motion({ d, onSeek }) {
  return (
    <div className="viz-motion">
      <p data-row><span className="mono-sm muted">镜头</span> {d.camera}</p>
      {d.camera_calibration ? <p className="mono-sm muted" data-row>运镜校准：{d.camera_calibration}</p> : null}
      {(d.camera_detail || []).map((line) => <p key={line} className="mono-sm muted" data-row>{line}</p>)}
      <p data-row>
        <span className="mono-sm muted">运动强度</span>{' '}
        <span className="viz-motion__bars mono-sm" aria-label="运动强度随时间变化">{(d.energy || []).map((v) => BARS[Math.min(7, Math.floor(v * 7.999))]).join('')}</span>
        {d.period ? <span className="mono-sm muted"> · 周期约 {d.period} 秒</span> : null}
      </p>
      {d.count_calibration ? <p className="mono-sm" data-row>校准次数估计：{d.count_calibration}</p> : null}
      {d.peaks?.length ? (
        <div className="viz-times" data-row>
          <span className="mono-sm muted">峰值：</span>
          {d.peaks.slice(0, 12).map((t) => <button key={t} type="button" className="ts-chip" onClick={() => onSeek?.(t)}>{fine(t)}</button>)}
        </div>
      ) : null}
      <p className="mono-sm muted" data-row>{d.region}</p>
      <div className="viz-motion__images" data-row>
        {(d.images || []).map((src, i) => (
          <figure key={src}>
            <img src={apiUrl(src)} alt={i === 0 ? '运动热力图' : '运动轨迹叠影'} loading="lazy" />
            <figcaption className="mono-sm muted">{i === 0 ? '热力图：红黄 = 动得多' : '轨迹叠影：拖影 = 移动路径'}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  )
}

function Comments({ d }) {
  return (
    <div className="viz-comments">
      {d.note ? <p className="mono-sm muted" data-row>{d.note}</p> : null}
      <ol className="viz-comments__list">
        {d.comments.map((c, i) => (
          <li key={i} data-row>
            <div className="viz-comment">
              <span className="viz-comment__author">{c.pinned ? <span className="viz-stamp viz-stamp--off">置顶</span> : null}{c.author}</span>
              <span className="viz-comment__meta mono-sm">赞 {c.likes}{c.replies ? ` · 回复 ${c.replies}` : ''}</span>
            </div>
            <p className="viz-comment__text">{c.text}</p>
            {c.sub?.length ? (
              <ul className="viz-comment__sub">
                {c.sub.map((r, j) => <li key={j}><span className="viz-comment__author">{r.author}</span> {r.text}</li>)}
              </ul>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  )
}

// Danmaku density over the whole video: one ink, peaks in the active accent; hover names the bin, click seeks.
function Density({ d, onSeek }) {
  const [hover, setHover] = useState(null)
  const max = Math.max(1, ...d.bins)
  const peakBins = new Set((d.peaks || []).map((p) => Math.min(d.bins.length - 1, Math.floor((p.t + 0.001) / d.bin))))
  return (
    <div className="viz-density" data-row>
      <div className="viz-density__plot" onMouseLeave={() => setHover(null)}>
        {d.bins.map((n, i) => (
          <button
            key={i} type="button" className="viz-density__hit"
            aria-label={`${clock(i * d.bin)}–${clock((i + 1) * d.bin)}，${n} 条弹幕`}
            onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onClick={() => onSeek?.(i * d.bin)}
          >
            <span className={`viz-density__bar ${peakBins.has(i) ? 'is-peak' : ''}`} style={{ height: `${n ? Math.max(4, (n / max) * 100) : 0}%` }} />
          </button>
        ))}
      </div>
      <div className="viz-density__axis mono-sm">
        <span>00:00</span>
        <span className={hover != null ? 'is-hover' : undefined}>
          {hover != null ? `${clock(hover * d.bin)}–${clock((hover + 1) * d.bin)} · ${d.bins[hover]} 条 · 点击跳转` : `弹幕密度 · 共 ${d.total} 条`}
        </span>
        <span>{clock(d.bins.length * d.bin)}</span>
      </div>
    </div>
  )
}

const DANMAKU_ROWS = 12

function Danmaku({ d, onSeek }) {
  const [all, setAll] = useState(false)
  const rows = all ? d.hits : d.hits.slice(0, DANMAKU_ROWS)
  return (
    <div className="viz-danmaku">
      {d.bins?.length ? <Density d={d} onSeek={onSeek} /> : null}
      {d.pool ? <p className="mono-sm muted" data-row>{d.pool}</p> : null}
      {d.peaks?.length ? (
        <div className="viz-times" data-row>
          <span className="mono-sm muted">最密集：</span>
          {d.peaks.map((p) => (
            <button key={p.t} type="button" className="ts-chip" onClick={() => onSeek?.(p.t)}>{clock(p.t)} · {p.count}</button>
          ))}
        </div>
      ) : null}
      <ol className="viz-hits">
        {rows.map((h, i) => (
          <li key={i} data-row>
            <button type="button" className="ts-chip" onClick={() => onSeek?.(h.t)}>{clock(h.t)}</button>
            <span>{h.text}{h.n > 1 ? <span className="mono-sm muted"> ×{h.n}</span> : null}</span>
          </li>
        ))}
      </ol>
      {d.hits.length > DANMAKU_ROWS ? (
        <button type="button" className="viz-more mono-sm" onClick={() => setAll((v) => !v)}>
          {all ? '收起' : `显示全部 ${d.hits.length} 条`}
        </button>
      ) : null}
    </div>
  )
}

function Browse({ d }) {
  return (
    <div className="viz-browse">
      <ol className="viz-browse__actions">
        {(d.actions || []).map((a, i) => <li key={i} data-row><span>{({
          open: '打开网页', read: '阅读页面', click: '点击页面元素', scroll: '滚动页面', back: '返回上一页', type: '填写网页', done: '结束浏览',
        })[a.action] || '浏览页面'}</span></li>)}
      </ol>
      {d.pages?.length ? (
        <ul className="viz-browse__pages">
          {d.pages.map((p, i) => (
            <li key={i} data-row><a href={p.url} target="_blank" rel="noreferrer">{p.title || p.url}</a> <span className="mono-sm muted">{host(p.url)}</span></li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

// A closer look (补看 / 顺序观看 / 定格 / 局部放大): the frames read on demand, each one enlargeable.
export function ViewFrames({ d, onSeek, tag = '补看', layout = 'strip' }) {
  const [zoom, setZoom] = useState(null)
  const secs = d.secs?.length ? d.secs : (d.timestamp != null ? [d.timestamp] : [])
  const items = d.frames.map((src, i) => ({ src: apiUrl(src), time: secs[i] ?? d.start ?? 0, tag, kind: 'view' }))
  const article = layout === 'article'
  return (
    <div className="viz-view" data-row>
      <ol className={article ? 'viz-view__figures' : 'viz-replay__strip viz-view__strip'}>
        {items.map(({ src, time }, i) => {
          const timestamp = fine(time)
          const preview = (
            <button type="button" className={article ? 'viz-replay__stage' : undefined} aria-label={`放大 ${timestamp}`}
              onClick={(event) => setZoom({ at: i, entranceOrigin: captureWindowOrigin(event.currentTarget) })}>
              <img src={src} alt="" loading="lazy" />
              {article ? (
                <span className="viz-replay__zoom" aria-hidden="true"><IconExpand size={16} /></span>
              ) : <span className="mono-sm">{timestamp}</span>}
            </button>
          )
          return (
            <li key={src}>
              {article ? (
                <figure className="viz-view__figure">
                  {preview}
                  <figcaption className="mono-sm muted">{timestamp}</figcaption>
                </figure>
              ) : preview}
            </li>
          )
        })}
      </ol>
      {zoom ? (
        <FrameLightbox
          entranceOrigin={zoom.entranceOrigin}
          items={items}
          at={zoom.at} onAt={(at) => setZoom((current) => ({ ...current, at }))} onClose={() => setZoom(null)} onSeek={onSeek}
        />
      ) : null}
    </div>
  )
}

function ScoutCandidates({ d, onSeek }) {
  const candidates = d.candidates || []
  if (!candidates.length) return <p className="mono-sm muted" data-row>未检索到匹配的时间锚点（消耗 0 帧）</p>
  return (
    <div className="viz-scout">
      <ol className="viz-hits">
        {candidates.map((c, i) => (
          <li key={i} data-row>
            <button type="button" className="ts-chip" onClick={() => onSeek?.(c.start)}>
              {c.end && c.end > c.start ? `${clock(c.start)}–${clock(c.end)}` : clock(c.start)}
            </button>
            <div className="viz-scout__body">
              <div className="viz-scout__meta mono-sm muted">
                {c.score != null ? <span>相关度 {c.score}</span> : null}
                {c.chapter ? <span> · 章节：{c.chapter}</span> : null}
                {c.near_cuts ? <span> · 邻近切镜 {c.near_cuts} 处</span> : null}
                {c.label ? <span>{c.label}</span> : null}
              </div>
              {(c.snippets || []).map((s, j) => <p key={j} className="viz-scout__snippet">{s}</p>)}
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}

function PlayerInspect({ d, tag, onSeek }) {
  return (
    <div className="viz-player-inspect">
      {Array.isArray(d.bbox) && d.bbox.length === 4 ? (
        <p className="mono-sm muted" data-row>裁剪框：[{d.bbox.map((v) => Number(v).toFixed(2)).join(', ')}]</p>
      ) : null}
      {d.frames?.length ? <ViewFrames d={d} onSeek={onSeek} tag={tag} /> : null}
      {d.ocr_lines?.length ? (
        <ul className="viz-ocr-list mono-sm">
          {d.ocr_lines.slice(0, 10).map((line, i) => <li key={i} data-row>{line}</li>)}
        </ul>
      ) : null}
    </div>
  )
}

function ObservedAction({ call }) {
  const age = Number.isFinite(call.started) && Number.isFinite(call.ended) ? call.ended - call.started : null
  return (
    <div className="mono-sm muted" data-row>
      {actionState(call)}{age != null && age >= 0 && ` · ${age.toFixed(2)} 秒`}
      {Number.isInteger(call.resultCount) && ` · ${call.resultCount} 项`}
      {call.data?.checked && ` · 已查 ${call.data.checked.length} 帧`}
    </div>
  )
}

export default function StepDetail({ call, onSeek }) {
  const ref = useRef(null)
  const d = call.data || {}
  const rewind = call.tool === 'player.rewind_slowmo'
  const stillFrames = call.tool === 'frames.view' || (rewind && !d.fps)
  useEntrance(ref, [call.status])
  let body
  if (call.tool === 'decision.intent' && d.probabilities && Object.keys(d.probabilities).length) {
    // Each kind's probability from the decision model; only a sure pick (≥ 0.6) changes how it answers.
    body = (
      <div className="viz-intents">
        {Object.entries(d.probabilities).sort((a, b) => b[1] - a[1]).map(([kind, p]) => (
          <Meter key={kind} p={p} threshold={0.6} label={INTENT_NAMES[kind] || kind} />
        ))}
        <p className="mono-sm muted">{d.sure ? '有把握：按这一类回答' : '把握不足：照常回答'}</p>
      </div>
    )
  } else if (call.tool === 'decision.research_intent' && Number.isFinite(d.p) && typeof d.needed === 'boolean') {
    body = <Meter p={d.p} label={d.needed ? '需要查资料' : '不需要查资料'} />
  } else if (call.tool === 'web.search' && d.results) {
    body = <Results results={d.results} />
  } else if (call.tool === 'web.fetch' && d.url) {
    body = <PageScan d={d} />
  } else if ((call.tool === 'frames.motion' || call.tool === 'perception.calibrate') && d.camera) {
    body = <Motion d={d} onSeek={onSeek} />
  } else if (call.tool === 'perception.calibrate' && d.ocr_lines?.length) {
    body = <PlayerInspect d={d} tag="OCR校准" onSeek={onSeek} />
  } else if ((call.tool === 'frames.replay' || (rewind && d.fps)) && d.frames?.length) {
    body = <Replay d={d} onSeek={onSeek} />
  } else if (call.tool === 'timeline.scout' && d.candidates) {
    body = <ScoutCandidates d={d} onSeek={onSeek} />
  } else if (call.tool === 'player.pause_at' && (d.frames?.length || d.ocr_lines?.length)) {
    body = <PlayerInspect d={d} tag="暂停定格" onSeek={onSeek} />
  } else if (call.tool === 'player.crop_zoom' && d.frames?.length) {
    body = <PlayerInspect d={d} tag="局部放大" onSeek={onSeek} />
  } else if ((call.tool === 'player.step_forward' || call.tool === 'player.fast_forward') && (d.frames?.length || d.committed_observation || d.reason)) {
    body = <PlayerInspect d={d} tag={call.tool === 'player.fast_forward' ? '快进落地' : '顺序观看'} onSeek={onSeek} />
  } else if (call.tool === 'audience.comments' && d.comments) {
    body = <Comments d={d} />
  } else if (call.tool === 'audience.danmaku' && d.hits) {
    body = <Danmaku d={d} onSeek={onSeek} />
  } else if (call.tool === 'browser.use' && d.task) {
    body = <Browse d={d} />
  } else if (call.tool === 'papers.search' && d.papers) {
    body = <Papers papers={d.papers} />
  } else if (call.tool === 'transcript.search' && d.hits) {
    body = <Hits hits={d.hits} onSeek={onSeek} />
  } else if (stillFrames && d.frames?.length) {
    body = <ViewFrames d={d} onSeek={onSeek} />
  } else if (stillFrames && d.times) {
    body = (
      <div className="viz-times" data-row>
        {d.fallback ? <span className="mono-sm muted">原视频已不可读，用的是已有关键帧：</span> : null}
        {d.times.map((t) => <button key={t} type="button" className="ts-chip" onClick={() => onSeek?.(t.split(':').reduce((a, n) => a * 60 + Number(n), 0))}>{t}</button>)}
      </div>
    )
  } else {
    body = <ObservedAction call={call} />
  }
  return <div ref={ref} className="step-detail">{body}</div>
}
