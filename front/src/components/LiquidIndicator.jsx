import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import '../styles/liquid-switch.css'

const DEFAULT_SELECTOR = '[aria-current="page"], [aria-selected="true"], .is-active, .active'
const GROUP_MEMORY = new Map()

function readBox(el, boxEl) {
  let x = el.offsetLeft
  let y = el.offsetTop
  const w = el.offsetWidth
  const h = el.offsetHeight

  if (el.offsetParent !== boxEl) {
    const cBox = boxEl.getBoundingClientRect()
    const aBox = el.getBoundingClientRect()
    x = aBox.left - cBox.left + boxEl.scrollLeft
    y = aBox.top - cBox.top + boxEl.scrollTop
  }
  return { x, y, w, h }
}

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export default function LiquidIndicator({
  containerRef,
  boundsRef,
  scopeSelector,
  boundsSelector,
  group,
  activeKey,
  selector = DEFAULT_SELECTOR,
  axis = 'auto',
  blur = 4.8,
  radius,
  className = '',
}) {
  const rawId = useId()
  const filterId = `liquid-goo-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const svgRef = useRef(null)
  const mountedRef = useRef(false)
  const [rect, setRect] = useState({ x: 0, y: 0, w: 0, h: 0, visible: false, axis: axis === 'vertical' ? 'vertical' : 'horizontal' })
  const [ready, setReady] = useState(false)

  useLayoutEffect(() => {
    // Child layout effects run before parent refs are committed in React 18,
    // so fall back to svgRef.current.parentElement / closest() for immediate first-paint measurement.
    const parentEl = svgRef.current?.parentElement || null
    const scopeEl = (scopeSelector ? parentEl?.closest(scopeSelector) : null) || containerRef?.current || parentEl
    const boxEl = (boundsSelector ? parentEl?.closest(boundsSelector) : null) || boundsRef?.current || scopeEl
    if (!scopeEl || !boxEl) return undefined

    let raf1 = 0
    let raf2 = 0
    const findActive = () => scopeEl.querySelector(selector)

    const detectAxis = () => {
      if (axis === 'horizontal' || axis === 'vertical') return axis
      const items = scopeEl.querySelectorAll('button, a, [role="tab"]')
      if (items.length >= 2) {
        const a = items[0].getBoundingClientRect()
        const b = items[1].getBoundingClientRect()
        if (Math.abs(b.top - a.top) > Math.abs(b.left - a.left)) return 'vertical'
        return 'horizontal'
      }
      return boxEl.offsetHeight > boxEl.offsetWidth * 1.4 ? 'vertical' : 'horizontal'
    }

    const measure = () => {
      const activeEl = findActive()
      if (!activeEl) {
        mountedRef.current = false
        setReady(false)
        setRect((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        return
      }

      const target = readBox(activeEl, boxEl)
      if (!target.w || !target.h) {
        mountedRef.current = false
        setReady(false)
        setRect((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        return
      }

      const resolvedAxis = detectAxis()
      const targetState = { ...target, visible: true, axis: resolvedAxis }

      if (!mountedRef.current) {
        mountedRef.current = true
        const prevGroup = group ? GROUP_MEMORY.get(group) : null
        if (group) GROUP_MEMORY.set(group, { key: activeKey, ...target, axis: resolvedAxis })

        if (prevGroup && prevGroup.key !== activeKey && !prefersReducedMotion()) {
          const prevEl = prevGroup.key != null
            ? scopeEl.querySelector(`[data-liquid-key="${CSS.escape(String(prevGroup.key))}"]`)
            : null
          const from = prevEl ? readBox(prevEl, boxEl) : prevGroup
          if (from.w && from.h) {
            setReady(false)
            setRect({ x: from.x, y: from.y, w: from.w, h: from.h, visible: true, axis: resolvedAxis })
            cancelAnimationFrame(raf1)
            cancelAnimationFrame(raf2)
            raf1 = requestAnimationFrame(() => {
              setReady(true)
              raf2 = requestAnimationFrame(() => {
                setRect(targetState)
              })
            })
            return
          }
        }

        setRect(targetState)
        cancelAnimationFrame(raf1)
        raf1 = requestAnimationFrame(() => setReady(true))
        return
      }

      if (group) GROUP_MEMORY.set(group, { key: activeKey, ...target, axis: resolvedAxis })
      setRect((prev) => (
        prev.visible
        && prev.x === target.x
        && prev.y === target.y
        && prev.w === target.w
        && prev.h === target.h
        && prev.axis === resolvedAxis
          ? prev
          : targetState
      ))
    }

    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    observer?.observe(boxEl)
    if (scopeEl !== boxEl) observer?.observe(scopeEl)
    const activeEl = findActive()
    if (activeEl) observer?.observe(activeEl)
    window.addEventListener('resize', measure)

    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [containerRef, boundsRef, scopeSelector, boundsSelector, group, activeKey, selector, axis])

  const style = {
    '--liq-x': `${rect.x}px`,
    '--liq-y': `${rect.y}px`,
    '--liq-w': `${rect.w}px`,
    '--liq-h': `${rect.h}px`,
    filter: `url(#${filterId})`,
  }
  if (radius) style['--liquid-radius'] = radius

  return (
    <>
      <svg ref={svgRef} className="liquid-goo__defs" aria-hidden="true" focusable="false">
        <defs>
          <filter id={filterId} x="-35%" y="-65%" width="170%" height="230%">
            <feGaussianBlur in="SourceGraphic" stdDeviation={blur} result="blur" />
            <feColorMatrix
              in="blur"
              mode="matrix"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9"
              result="goo"
            />
          </filter>
        </defs>
      </svg>
      {rect.visible ? (
        <div
          className={`liquid-goo__layer${className ? ` ${className}` : ''}`}
          aria-hidden="true"
          data-axis={rect.axis}
          data-ready={ready || undefined}
          style={style}
        >
          <span className="liquid-goo__blob liquid-goo__blob--trail" />
          <span className="liquid-goo__blob liquid-goo__blob--mid" />
          <span className="liquid-goo__blob liquid-goo__blob--lead" />
        </div>
      ) : null}
    </>
  )
}
