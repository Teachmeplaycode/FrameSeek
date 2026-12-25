import React, { useRef, useState } from 'react'
import { fmtTime } from '../lib/format'

const clamp = (v, min = 0, max = 1) => Math.min(max, Math.max(min, v))
const asPercent = value => value * 100 + '%'

const between = ([x, y], [x2, y2]) => [
  Math.min(x, x2), Math.min(y, y2), Math.max(x, x2), Math.max(y, y2),
]

// The image sets the bounds. Neither the surrounding mat nor its letterboxing counts.
function point(event) {
  const rect = event.currentTarget.getBoundingClientRect()
  return [clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height)]
}

export function Outline({ box }) {
  if (!box) return null
  const [x, y, r, b] = box
  return <span className="object-outline" style={{
    left: asPercent(x), top: asPercent(y), width: asPercent(r - x), height: asPercent(b - y),
  }} />
}

export function Detail({ src, box, label }) {
  const [aspect, setAspect] = useState(1)
  const [x, y, r, b] = box
  return <figure className="object-detail">
    <div>
      <span style={{ '--detail-aspect': aspect * (r - x) / (b - y) }}>
        <img src={src} alt="" draggable={false} onLoad={e => setAspect(e.target.naturalWidth / e.target.naturalHeight)}
          style={{ width: asPercent(1 / (r - x)), transform: 'translate(-' + asPercent(x) + ', -' + asPercent(y) + ')' }} />
      </span>
    </div>
    <figcaption>{label}</figcaption>
  </figure>
}

export default function ObjectFrame({ frame, box, onChange, onFailure, onLoad }) {
  const [anchor, setAnchor] = useState(null)
  const [draft, setDraft] = useState(null)
  const [aspect, setAspect] = useState(0)
  const press = useRef(null)
  const ready = onChange && aspect
  const reset = () => {
    press.current = null
    setDraft(null)
    setAnchor(null)
  }

  const start = event => {
    if (!ready || !event.isPrimary || event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    press.current = { id: event.pointerId, origin: anchor ?? point(event), x: event.clientX, y: event.clientY }
    onChange(null)
  }
  const drag = event => {
    if (press.current?.id === event.pointerId) setDraft(between(press.current.origin, point(event)))
  }
  const finish = event => {
    const down = press.current
    if (down?.id !== event.pointerId || !ready) return
    const last = point(event)
    reset()
    if (!anchor && Math.hypot(event.clientX - down.x, event.clientY - down.y) < 4) {
      setAnchor(last)
      return
    }
    const next = between(down.origin, last)
    if (next[2] > next[0] && next[3] > next[1]) onChange(next)
  }
  const key = event => {
    // Keyboard moves work in normalized coordinates even while the JPEG loads.
    if (!onChange) return
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
    if (!direction && event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    reset()
    if (!box || !direction) return onChange([.4, .4, .6, .6])
    const [x, y, right, bottom] = box
    const dx = direction[0] * .01
    const dy = direction[1] * .01
    if (event.shiftKey) {
      onChange([x, y, clamp(right + dx, Math.min(1, x + .01)), clamp(bottom + dy, Math.min(1, y + .01))])
    } else {
      const mx = clamp(dx, -x, 1 - right)
      const my = clamp(dy, -y, 1 - bottom)
      onChange([clamp(x + mx), clamp(y + my), clamp(right + mx), clamp(bottom + my)])
    }
  }

  return <div className="object-mat">
    <div className="object-frame" style={{ '--frame-aspect': aspect || 16 / 9 }}
      role={onChange ? 'button' : undefined} tabIndex={onChange ? 0 : undefined}
      aria-label={onChange ? '框选物品，按回车生成选框，方向键移动，按住 Shift 加方向键调整大小' : undefined}
      onKeyDown={key} onPointerDown={start} onPointerMove={drag} onPointerUp={finish} onPointerCancel={reset}
      onLostPointerCapture={() => { if (press.current) reset() }}>
      <img alt={frame.time == null ? '用于复查的截图' : '采样画面 ' + fmtTime(frame.time)} src={frame.src} draggable={false}
        onError={onFailure} onLoad={event => {
          const { naturalWidth: w, naturalHeight: h } = event.target
          setAspect(w / h)
          onLoad?.(w, h)
        }} />
      <Outline box={draft || box} />
      {anchor && <span className="object-frame__anchor" style={{ left: asPercent(anchor[0]), top: asPercent(anchor[1]) }} />}
    </div>
    {anchor && <span className="object-mat__hint" role="status">再点一下对角</span>}
  </div>
}
