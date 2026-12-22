import React, { useLayoutEffect, useRef } from 'react'
import gsap from 'gsap'
import { heroStage, tapeClock } from '../lib/heroStage'
import { token } from '../lib/tokens'

const SCAN_MEDIA = '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)'
const POOL = 5
const FORMATS = [[16, 9], [20, 11], [9, 16], [12, 12], [14, 8]] // landscape, portrait and square frames, in cells
const LOCK_MS = 260
const OUT_MS = 240
const ANCHOR_GAP = 5

const { random } = gsap.utils

function overlaps(a, b, pad = 0) {
  return (
    a.left < b.left + b.width + pad
    && a.left + a.width + pad > b.left
    && a.top < b.top + b.height + pad
    && a.top + a.height + pad > b.top
  )
}

// Small frames found around the pointer, each tied to it by a line that is drawn once and holds
// still. Over the WebGL picture a frame sits on a slat of the ribbon, shows the sharp original
// (lib/rasterPass.js draws it) and is labelled with that slat's time on the tape.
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
          label: node.querySelector('.home-scan__label'),
          hasLink: false,
          busy: false,
        }
      })
      const pointer = { x: 0, y: 0, movedAt: 0 }
      let cell = 6
      const snap = (value) => Math.round(value / cell) * cell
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

      // The import box, the title and the viewfinder stay clear.
      const obstacles = (bounds) => [
        ...Array.from(document.querySelectorAll('.home-composer__box, .magazine-hero__title'), (el) => el.getBoundingClientRect()),
        heroStage.lens,
      ].filter((r) => r?.width && r.height)
        .map((r) => ({ left: r.left - bounds.left, top: r.top - bounds.top, width: r.width, height: r.height }))

      const findClearRect = (bounds, width, height) => {
        const blocked = obstacles(bounds)
        for (let attempt = 0; attempt < 8; attempt += 1) {
          let cx
          let cy
          let u = null
          if (heroStage.pick) {
            const slat = heroStage.pick(pointer.x + bounds.left, pointer.y + bounds.top, 120, 380)
            if (!slat) continue
            cx = slat.x - bounds.left
            cy = slat.y - bounds.top
            u = slat.u
          } else {
            const angle = random(0, Math.PI * 2)
            const reach = random(56, 220)
            cx = pointer.x + Math.cos(angle) * reach
            cy = pointer.y + Math.sin(angle) * reach * 0.72
          }
          const left = snap(gsap.utils.clamp(10, Math.max(10, bounds.width - width - 10), cx - width / 2))
          const top = snap(gsap.utils.clamp(24, Math.max(24, bounds.height - height - 10), cy - height / 2))
          let candidate = { left, top, width, height, u }
          if (heroStage.snap) {
            const at = heroStage.snap({ left: left + bounds.left, top: top + bounds.top, width, height })
            candidate = { ...candidate, left: at.left - bounds.left, top: at.top - bounds.top }
          }
          if (blocked.some((r) => overlaps(candidate, r, 24))) continue
          if (boxes.some((other) => other.busy && overlaps(candidate, other.rect, 20))) continue
          return candidate
        }
        return null
      }

      const anchorLink = (box, candidate, bounds) => {
        const ax = pointer.x
        const ay = pointer.y
        const lens = heroStage.lens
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
        // Start at the pointer, or where the line leaves the viewfinder that surrounds it.
        let from = ANCHOR_GAP
        if (lens) {
          const out = (at, u, low, size) => (u ? ((u > 0 ? low + size : low) - at) / u : Infinity)
          from = Math.max(from, 8 + Math.min(out(ax, ux, lens.left - bounds.left, lens.width), out(ay, uy, lens.top - bounds.top, lens.height)))
        }
        if (from > length - 8) {
          box.hasLink = false
          box.linkGroup.dataset.phase = ''
          return
        }
        box.link.setAttribute('x1', (ax + ux * from).toFixed(1))
        box.link.setAttribute('y1', (ay + uy * from).toFixed(1))
        box.link.setAttribute('x2', tx.toFixed(1))
        box.link.setAttribute('y2', ty.toFixed(1))
        box.link.style.setProperty('--link-len', `${Math.ceil(length)}px`)
        box.anchor.setAttribute('x', (tx - 2.5).toFixed(1))
        box.anchor.setAttribute('y', (ty - 2.5).toFixed(1))
        box.hasLink = true
      }

      const spawn = () => {
        const box = boxes.find((item) => !item.busy)
        if (!box) return
        const bounds = layer.getBoundingClientRect()
        if (!bounds.width || !bounds.height) return

        cell = parseFloat(token('--cell')) || cell
        const [cols, rows] = FORMATS[Math.floor(Math.random() * FORMATS.length)]
        const width = cols * cell
        const height = rows * cell
        const candidate = findClearRect(bounds, width, height)
        if (!candidate) return

        Object.assign(box.node.style, {
          left: `${candidate.left}px`,
          top: `${candidate.top}px`,
          width: `${candidate.width}px`,
          height: `${candidate.height}px`,
        })
        box.rect = candidate

        box.label.textContent = candidate.u == null ? '' : tapeClock(candidate.u)
        anchorLink(box, candidate, bounds)
        box.busy = true
        if (candidate.u != null) {
          heroStage.boxes.set(box.node, { left: candidate.left + bounds.left, top: candidate.top + bounds.top, width, height })
        }

        setPhase(box, 'lock')
        const hold = random(900, 1700)
        later(() => {
          if (!box.busy) return
          setPhase(box, 'hold')
        }, LOCK_MS)
        later(() => release(box), LOCK_MS + hold)
      }

      const release = (box) => {
        if (!box.busy || box.node.dataset.phase === 'out') return
        heroStage.boxes.delete(box.node)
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
        heroStage.boxes.clear()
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
            <rect className="home-scan__anchor" width="5" height="5" />
          </g>
        ))}
      </svg>
      {Array.from({ length: POOL }, (_, index) => (
        <div className="home-scan__box" key={index}>
          <span className="home-scan__label" />
        </div>
      ))}
    </div>
  )
}
