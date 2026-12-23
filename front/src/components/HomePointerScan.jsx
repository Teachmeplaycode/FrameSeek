import React, { useLayoutEffect, useRef } from 'react'
import gsap from 'gsap'

const SCAN_MEDIA = '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)'
const POOL = 5
const GRID = 4
const LOCK_MS = 260
const OUT_MS = 240
const ANCHOR_GAP = 5
const TAGS = ['按钮', '菜单', '面板', '图层', '工具栏', '步骤', '字幕', '时间轴', '关键帧']

const { random } = gsap.utils
const snap = (value) => Math.round(value / GRID) * GRID
const pick = (list) => list[Math.floor(Math.random() * list.length)]
const score = () => (0.72 + Math.random() * 0.26).toFixed(2)

function overlaps(a, b, pad = 0) {
  return (
    a.left < b.left + b.width + pad
    && a.left + a.width + pad > b.left
    && a.top < b.top + b.height + pad
    && a.top + a.height + pad > b.top
  )
}

// Optical viewfinder frames pop up around the pointer with anchored telemetry leader lines
// that draw from the spawn origin once and hold still instead of chasing the cursor.
export default function HomePointerScan({ active }) {
  const layerRef = useRef(null)

  useLayoutEffect(() => {
    if (!active) return undefined
    const layer = layerRef.current
    const viewport = document.documentElement
    const media = gsap.matchMedia(layer)

    media.add(SCAN_MEDIA, () => {
      const timers = new Set()
      const later = (fn, ms) => {
        const id = window.setTimeout(() => { timers.delete(id); fn() }, ms)
        timers.add(id)
        return id
      }
      const linkGroups = layer.querySelectorAll('.home-scan__link-group')
      const boxes = Array.from(layer.querySelectorAll('.home-scan__box'), (node, index) => {
        const linkGroup = linkGroups[index]
        return {
          node,
          linkGroup,
          link: linkGroup.querySelector('.home-scan__link'),
          anchor: linkGroup.querySelector('.home-scan__anchor'),
          rect: { left: 0, top: 0, width: 0, height: 0 },
          id: node.querySelector('.home-scan__id'),
          tag: node.querySelector('.home-scan__tag'),
          hasLink: false,
          busy: false,
        }
      })
      const pointer = { x: 0, y: 0, movedAt: 0 }
      let present = false
      let spawnTimer = 0

      const setPhase = (box, phase) => {
        const targets = box.hasLink ? [box.node, box.linkGroup] : [box.node]
        for (const node of targets) {
          node.dataset.phase = ''
          void node.getBoundingClientRect()
          node.dataset.phase = phase
        }
      }

      const composerObstacle = (bounds) => {
        const el = document.querySelector('.home-composer__box')
        if (!el) return null
        const r = el.getBoundingClientRect()
        if (!r.width || !r.height) return null
        return {
          left: r.left - bounds.left,
          top: r.top - bounds.top,
          width: r.width,
          height: r.height,
        }
      }

      const findClearRect = (bounds, width, height, lockOn) => {
        const obstacle = composerObstacle(bounds)
        for (let attempt = 0; attempt < 8; attempt += 1) {
          let cx
          let cy
          if (lockOn && attempt < 2) {
            cx = pointer.x + random(-8, 8)
            cy = pointer.y + random(-8, 8)
          } else {
            const angle = random(0, Math.PI * 2)
            const reach = random(56, 220)
            cx = pointer.x + Math.cos(angle) * reach
            cy = pointer.y + Math.sin(angle) * reach * 0.72
          }
          const left = snap(gsap.utils.clamp(10, Math.max(10, bounds.width - width - 10), cx - width / 2))
          const top = snap(gsap.utils.clamp(24, Math.max(24, bounds.height - height - 10), cy - height / 2))
          const candidate = { left, top, width, height }
          if (obstacle && overlaps(candidate, obstacle, 12)) continue
          if (boxes.some((other) => other.busy && overlaps(candidate, other.rect, 20))) continue
          return candidate
        }
        return null
      }

      const anchorLink = (box, candidate, variant) => {
        const ax = pointer.x
        const ay = pointer.y
        const tx = gsap.utils.clamp(candidate.left, candidate.left + candidate.width, ax)
        const ty = gsap.utils.clamp(candidate.top, candidate.top + candidate.height, ay)
        const dx = tx - ax
        const dy = ty - ay
        const length = Math.hypot(dx, dy)
        if (length < 14) {
          box.hasLink = false
          box.linkGroup.dataset.phase = ''
          return
        }
        const ux = dx / length
        const uy = dy / length
        box.link.setAttribute('x1', (ax + ux * ANCHOR_GAP).toFixed(1))
        box.link.setAttribute('y1', (ay + uy * ANCHOR_GAP).toFixed(1))
        box.link.setAttribute('x2', tx.toFixed(1))
        box.link.setAttribute('y2', ty.toFixed(1))
        box.link.style.setProperty('--link-len', `${Math.ceil(length)}px`)
        box.anchor.setAttribute('cx', ax.toFixed(1))
        box.anchor.setAttribute('cy', ay.toFixed(1))
        box.linkGroup.dataset.variant = variant
        box.hasLink = true
      }

      const spawn = () => {
        const box = boxes.find((item) => !item.busy)
        if (!box) return
        const bounds = layer.getBoundingClientRect()
        if (!bounds.width || !bounds.height) return

        const lockOn = Math.random() < 0.25 && !boxes.some((item) => item.busy && item.node.dataset.variant === 'lock')
        const width = snap(lockOn ? random(56, 88) : random([52, 68, 84, 104, 124]))
        const height = snap(lockOn ? width * random(0.62, 0.88) : width * random([0.52, 0.66, 0.78, 0.92]))
        const candidate = findClearRect(bounds, width, height, lockOn)
        if (!candidate) return

        Object.assign(box.node.style, {
          left: `${candidate.left}px`,
          top: `${candidate.top}px`,
          width: `${candidate.width}px`,
          height: `${candidate.height}px`,
        })
        box.rect = candidate

        const variant = lockOn ? 'lock' : random(['plain', 'outline', 'scan'])
        box.node.dataset.variant = variant
        box.tag.textContent = lockOn || Math.random() < 0.6 ? pick(TAGS) : ''
        box.id.textContent = score()
        anchorLink(box, candidate, variant)
        box.busy = true

        setPhase(box, 'lock')
        const hold = lockOn ? random(1000, 1600) : random(800, 1400)
        later(() => {
          if (!box.busy) return
          setPhase(box, 'hold')
        }, LOCK_MS)
        later(() => release(box), LOCK_MS + hold)
      }

      const release = (box) => {
        if (!box.busy || box.node.dataset.phase === 'out') return
        setPhase(box, 'out')
        later(() => {
          box.node.dataset.phase = ''
          box.linkGroup.dataset.phase = ''
          box.hasLink = false
          box.busy = false
        }, OUT_MS)
      }

      const loop = () => {
        if (!present) return
        spawn()
        const moving = performance.now() - pointer.movedAt < 400
        spawnTimer = later(loop, moving ? random(160, 340) : random(480, 900))
      }

      const stop = () => {
        if (!present) return
        present = false
        window.clearTimeout(spawnTimer)
        boxes.forEach(release)
      }

      const moveTo = (clientX, clientY) => {
        const bounds = layer.getBoundingClientRect()
        if (!bounds.width || !bounds.height) return
        pointer.x = clientX - bounds.left
        pointer.y = clientY - bounds.top
        pointer.movedAt = performance.now()
        if (present) return
        present = true
        loop()
      }

      const follow = (event) => {
        if (event.pointerType === 'mouse' && !document.hidden) moveTo(event.clientX, event.clientY)
      }
      const resume = () => {
        if (present || document.hidden || !document.hasFocus()) return
        const hovered = Array.from(document.querySelectorAll(':hover')).at(-1)
        if (!hovered) return
        const bounds = hovered.getBoundingClientRect()
        moveTo(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
      }
      const updateVisibility = () => {
        if (document.hidden) stop()
        else resume()
      }

      viewport.addEventListener('pointerenter', follow, { passive: true })
      viewport.addEventListener('pointerleave', stop, { passive: true })
      window.addEventListener('pointermove', follow, { capture: true, passive: true })
      window.addEventListener('blur', stop)
      window.addEventListener('focus', resume)
      document.addEventListener('visibilitychange', updateVisibility)
      resume()
      return () => {
        present = false
        timers.forEach((id) => window.clearTimeout(id))
        boxes.forEach((box) => {
          box.busy = false
          box.hasLink = false
          box.node.dataset.phase = ''
          box.linkGroup.dataset.phase = ''
        })
        viewport.removeEventListener('pointerenter', follow)
        viewport.removeEventListener('pointerleave', stop)
        window.removeEventListener('pointermove', follow, true)
        window.removeEventListener('blur', stop)
        window.removeEventListener('focus', resume)
        document.removeEventListener('visibilitychange', updateVisibility)
      }
    })
    return () => media.revert()
  }, [active])

  return (
    <div className="home-scan-layer" aria-hidden="true" data-exit ref={layerRef}>
      <svg className="home-scan__links">
        {Array.from({ length: POOL }, (_, index) => (
          <g className="home-scan__link-group" key={index}>
            <line className="home-scan__link" />
            <circle className="home-scan__anchor" r="2.2" />
          </g>
        ))}
      </svg>
      {Array.from({ length: POOL }, (_, index) => (
        <div className="home-scan__box" key={index}>
          <span className="home-scan__beam" />
          <span className="home-scan__label"><span className="home-scan__tag" /><span className="home-scan__id" /></span>
        </div>
      ))}
    </div>
  )
}
