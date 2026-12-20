import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import '../styles/liquid-switch.css'

const DEFAULT_SELECTOR = '[aria-current="page"], [aria-selected="true"], .is-active, .active'

export default function LiquidIndicator({
  containerRef,
  boundsRef,
  scopeSelector,
  boundsSelector,
  activeKey,
  selector = DEFAULT_SELECTOR,
  axis = 'auto',
  blur = 4.5,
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

    let frameId = 0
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

      let x = activeEl.offsetLeft
      let y = activeEl.offsetTop
      const w = activeEl.offsetWidth
      const h = activeEl.offsetHeight

      if (activeEl.offsetParent !== boxEl) {
        const cBox = boxEl.getBoundingClientRect()
        const aBox = activeEl.getBoundingClientRect()
        x = aBox.left - cBox.left + boxEl.scrollLeft
        y = aBox.top - cBox.top + boxEl.scrollTop
      }

      if (!w || !h) {
        mountedRef.current = false
        setReady(false)
        setRect((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        return
      }

      const resolvedAxis = detectAxis()
      setRect((prev) => (
        prev.visible && prev.x === x && prev.y === y && prev.w === w && prev.h === h && prev.axis === resolvedAxis
          ? prev
          : { x, y, w, h, visible: true, axis: resolvedAxis }
      ))

      if (!mountedRef.current) {
        mountedRef.current = true
        cancelAnimationFrame(frameId)
        frameId = requestAnimationFrame(() => setReady(true))
      }
    }

    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    observer?.observe(boxEl)
    if (scopeEl !== boxEl) observer?.observe(scopeEl)
    const activeEl = findActive()
    if (activeEl) observer?.observe(activeEl)
    window.addEventListener('resize', measure)

    return () => {
      cancelAnimationFrame(frameId)
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [containerRef, boundsRef, scopeSelector, boundsSelector, activeKey, selector, axis])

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
