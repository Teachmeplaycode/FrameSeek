import React, { useLayoutEffect, useRef } from 'react'

const CHARACTERS = ' .:-=+*o#%@'
const COLUMN_WIDTH = 11
const ROW_HEIGHT = 16
const FRAME_INTERVAL = 1000 / 22
const RIPPLE_RADIUS = 176

function cornerFade(distance, radius) {
  const progress = Math.min(1, distance / radius)
  return 1 - progress * progress * (3 - 2 * progress)
}

export default function SettingsAsciiBackground() {
  const canvasRef = useRef(null)

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const context = canvas.getContext('2d')
    if (!context) return undefined

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const pointer = { x: 0, y: 0, energy: 0 }
    let width = 0
    let height = 0
    let frame = 0
    let lastDraw = 0
    let mounted = true
    let requestedFont = ''

    // The Recall project used corner-weighted ASCII and a slow field that ripples around the pointer.
    const draw = (time) => {
      context.clearRect(0, 0, width, height)
      const aspect = width / Math.max(height, 1)
      const strength = width < 720 ? 0.64 : 1
      const drift = time / 1000
      pointer.energy *= 0.89

      for (let y = 0; y < height; y += ROW_HEIGHT) {
        const row = y / height
        const wave = Math.sin(row * 6 - drift * 0.31) * 1.5
        for (let x = 0; x < width; x += COLUMN_WIDTH) {
          const column = x / width
          const bottomLeft = cornerFade(Math.hypot(column * aspect * 0.72, 1 - row), 0.65)
          const topRight = cornerFade(Math.hypot((1 - column) * aspect * 0.72, row), 0.55)
          const edge = Math.max(bottomLeft, topRight * 0.88)
          const localDistance = pointer.energy > 0.02 ? Math.hypot(x - pointer.x, y - pointer.y) : RIPPLE_RADIUS
          if (edge < 0.08 && localDistance >= RIPPLE_RADIUS) continue
          const density = 0.52 + 0.48 * Math.sin(column * 10 + drift * 0.39 + wave) * Math.cos(row * 7 - drift * 0.27 + column * 2)
          const ripple = localDistance < RIPPLE_RADIUS
            ? (1 - localDistance / RIPPLE_RADIUS) * pointer.energy * (0.24 + 0.21 * Math.sin(localDistance / 13 - drift * 4))
            : 0
          const value = edge * (0.36 + density * 0.7) + ripple
          const index = Math.min(CHARACTERS.length - 1, Math.floor(value * CHARACTERS.length))
          if (index === 0) continue
          context.globalAlpha = strength * Math.min(0.52, 0.09 + value * 0.45)
          context.fillText(CHARACTERS[index], x, y)
        }
      }
    }

    const resize = () => {
      width = canvas.clientWidth
      height = canvas.clientHeight
      if (!width || !height) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      context.setTransform(dpr, 0, 0, dpr, 0, 0)
      const style = getComputedStyle(canvas)
      const font = `500 11px ${style.fontFamily}`
      context.font = font
      context.textBaseline = 'top'
      context.fillStyle = style.color
      draw(0)
      if (font !== requestedFont) {
        requestedFont = font
        document.fonts.load(font).then(() => {
          if (mounted && (reducedMotion.matches || document.hidden)) draw(0)
        }, () => {})
      }
    }

    const animate = (time) => {
      if (time - lastDraw >= FRAME_INTERVAL) {
        lastDraw = time
        draw(time)
      }
      frame = requestAnimationFrame(animate)
    }

    const syncMotion = () => {
      cancelAnimationFrame(frame)
      pointer.energy = 0
      if (reducedMotion.matches || document.hidden) draw(0)
      else frame = requestAnimationFrame(animate)
    }

    const followPointer = (event) => {
      if (reducedMotion.matches || event.pointerType !== 'mouse') return
      pointer.x = event.clientX
      pointer.y = event.clientY
      pointer.energy = Math.min(1, pointer.energy + 0.22)
    }

    const theme = new MutationObserver(resize)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    // A canvas nested in a closed native dialog has no usable size until showModal().
    const surfaceSize = new ResizeObserver(resize)
    surfaceSize.observe(canvas)
    window.addEventListener('resize', resize)
    window.addEventListener('pointermove', followPointer, { passive: true })
    document.addEventListener('visibilitychange', syncMotion)
    reducedMotion.addEventListener('change', syncMotion)
    resize()
    syncMotion()

    return () => {
      mounted = false
      cancelAnimationFrame(frame)
      theme.disconnect()
      surfaceSize.disconnect()
      window.removeEventListener('resize', resize)
      window.removeEventListener('pointermove', followPointer)
      document.removeEventListener('visibilitychange', syncMotion)
      reducedMotion.removeEventListener('change', syncMotion)
    }
  }, [])

  return <canvas className="settings-ascii" ref={canvasRef} aria-hidden="true" />
}
