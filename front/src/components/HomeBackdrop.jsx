import React, { useEffect, useRef } from 'react'
import { createField, rgb } from '../lib/asciiField'
import { createChoreography } from '../lib/backdrop'
import { prefersReducedMotion } from '../lib/motion'
import { token } from '../lib/tokens'
import '../styles/fonts-pixel.css'
import '../styles/home-backdrop.css'

/** Paints where words, signs and filled surfaces stand, so that the pattern can make room for them. */
function drawMask(canvas, root, host, size, room) {
  canvas.width = size.width
  canvas.height = size.height
  const ctx = canvas.getContext('2d')
  const origin = host.getBoundingClientRect()
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, size.width, size.height)
  ctx.scale(size.x, size.y)
  ctx.translate(-origin.left, -origin.top)
  ctx.fillStyle = ctx.strokeStyle = '#fff'
  ctx.lineJoin = 'round'
  const box = (r, x = room, y = room * 0.6) => { if (r.width > 0) ctx.fillRect(r.left - x, r.top - y, r.width + 2 * x, r.height + 2 * y) }
  const range = document.createRange()
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement
    if (!node.data.trim() || parent.closest('[data-backdrop], textarea, select, script, [hidden]')) continue
    const style = getComputedStyle(parent)
    if (style.visibility === 'hidden') continue
    if (parseFloat(style.fontSize) < 40) {
      range.selectNodeContents(node)
      for (const r of range.getClientRects()) box(r)
      continue
    }
    // Large type: the pattern runs around the letters themselves.
    ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    ctx.lineWidth = room * 2
    const up = ctx.measureText('永').fontBoundingBoxAscent
    for (let i = 0; i < node.length; i += 1) {
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const r = range.getBoundingClientRect()
      ctx.strokeText(node.data[i], r.left, r.top + up)
      ctx.fillText(node.data[i], r.left, r.top + up)
    }
  }
  for (const el of root.querySelectorAll('svg, img')) if (!el.closest('[data-backdrop]')) box(el.getBoundingClientRect())
  for (const el of root.querySelectorAll('.term, [data-solid]')) box(el.getBoundingClientRect(), room, room)
}

/** The bottom layer of the homepage (lib/backdrop.js says what happens in it), and, calmer and without
    its count, of the page of a new conversation. */
export default function HomeBackdrop({ active = true, quiet = false, calm = false }) {
  const hostRef = useRef(null)
  const canvasRef = useRef(null)
  const countRef = useRef(null)
  const ofRef = useRef(null)
  const input = useRef({ active, quiet })
  input.current.active = active
  input.current.quiet = quiet

  useEffect(() => {
    const host = hostRef.current
    const canvas = canvasRef.current
    const root = host.closest('.app')
    const still = prefersReducedMotion()
    let scene = null
    try {
      scene = createField(canvas, { font: token('--font-mono') })
    } catch (error) {
      if (import.meta.env.DEV) console.error(error)
    }
    if (!scene) return undefined
    const play = createChoreography({ still })
    const stage = { ready: false, dpr: 1, cell: [8, 14], centre: [0.62, 0.42], unit: 400, wide: 13 }
    const maskCanvas = document.createElement('canvas')
    let look = null
    let hand = null
    let raf = 0
    let last = 0
    let maskAt = 0
    let drawn = ''
    let gone = false

    const readTheme = () => {
      const paper = document.documentElement.dataset.theme !== 'dark'
      look = {
        ink: rgb(token('--text-primary')),
        hot: [1, 2, 3].map((i) => rgb(token(paper ? `--signal-deep-${i}` : `--signal-${i}`))),
        strength: (paper ? 0.27 : 0.25) * (calm ? 0.72 : 1),
        fill: 0,
      }
      drawn = ''
    }
    const remask = () => {
      maskAt = 0
      if (gone || !stage.ready) return
      drawMask(maskCanvas, root, host, scene.maskSize(stage), stage.cell[1] * 0.8)
      scene.setMask(maskCanvas)
      drawn = ''
      wake()
    }
    const later = () => { if (!maskAt) maskAt = window.setTimeout(remask, 60) }
    const measure = () => {
      const { width, height } = host.getBoundingClientRect()
      stage.ready = width > 0 && height > 0
      if (!stage.ready) return
      const phone = width < 640
      stage.dpr = Math.min(window.devicePixelRatio || 1, 2)
      const w = Math.min(13, Math.max(phone ? 6.5 : 7.5, width / 170))
      stage.cell = [Math.round(w * stage.dpr) / stage.dpr, Math.round(w * 1.75 * stage.dpr) / stage.dpr]
      stage.wide = phone ? 10 : 13
      stage.unit = Math.min(height * 0.44, width * (phone ? 0.62 : 0.36))
      stage.centre = phone ? [0.62, 0.3] : [0.62, 0.42]
      canvas.width = Math.round(width * stage.dpr)
      canvas.height = Math.round(height * stage.dpr)
      play.resize(Math.round(width / (stage.cell[0] * stage.wide)))
      host.style.setProperty('--slice', `${stage.cell[0] * stage.wide}px`)
      told = -1
      remask()
    }
    // The slice that is being read, for what lies on the page itself: the title, the count, the ruler.
    let told = -1
    const tell = (head) => {
      if (head === told) return
      told = head
      const wide = stage.cell[0] * stage.wide
      const title = root.querySelector('.magazine-hero__title')
      if (title) {
        const x = head * wide + host.getBoundingClientRect().left - title.getBoundingClientRect().left
        title.style.setProperty('--lit-from', `${x}px`)
        title.style.setProperty('--lit-to', `${x + wide - stage.cell[0]}px`)
      }
      host.style.setProperty('--head', head)
      if (countRef.current) countRef.current.textContent = String(head + 1).padStart(2, '0')
      if (ofRef.current) ofRef.current.textContent = `/${play.state.count}`
    }
    const draw = (dt) => {
      const s = play.step(dt, { hand: input.current.active && !still ? hand : null, quiet: input.current.quiet })
      const now = `${s.page}/${s.head}/${s.tick}/${s.slices.reduce((sum, v, i) => sum + v * (i + 1), 0).toFixed(2)}`
      if (now === drawn) return
      drawn = now
      tell(s.head)
      scene.render({ ...stage, ...look, from: s.page, to: s.next, slices: s.slices, tick: s.tick })
    }
    const tick = (now) => {
      raf = 0
      if (gone || stage.frozen) return
      draw(Math.min(0.05, Math.max(0, (now - last) / 1000)))
      last = now
      if (!still && !document.hidden && stage.ready && input.current.active) raf = requestAnimationFrame(tick)
    }
    function wake() {
      if (raf || gone || !stage.ready || document.hidden || !look) return
      last = performance.now()
      raf = requestAnimationFrame(tick)
    }

    // The slice under the pointer is read. A click on the empty page turns it.
    const slice = (event) => Math.floor((event.clientX - host.getBoundingClientRect().left) / (stage.cell[0] * stage.wide))
    const busy = 'a, button, input, textarea, .import-entry, [role="dialog"], dialog'
    const onMove = (event) => { hand = event.pointerType === 'mouse' && !event.target?.closest?.(busy) ? Math.max(0, slice(event)) : null }
    const onLeave = () => { hand = null }
    const onClick = (event) => { if (!event.target?.closest?.(busy)) play.turn(Math.max(0, slice(event))) }

    readTheme()
    measure()
    const resize = new ResizeObserver(measure)
    resize.observe(host)
    const words = new MutationObserver(later)
    words.observe(root, { childList: true, subtree: true, characterData: true })
    const theme = new MutationObserver(() => { readTheme(); wake() })
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    root.addEventListener('pointermove', onMove, { passive: true })
    root.addEventListener('scroll', later, { capture: true, passive: true })
    root.addEventListener('click', onClick)
    document.documentElement.addEventListener('pointerleave', onLeave)
    document.addEventListener('visibilitychange', wake)
    document.fonts.load(`500 16px ${token('--font-mono')}`, '#').then(() => { if (!gone) { scene.resetGlyphs(); drawn = ''; wake() } })
    document.fonts.ready.then(later)
    host.wake = wake
    if (import.meta.env.DEV) window.__backdrop = { play, stage, step: draw, remask, seek: (fn) => { play.state.slices.fill(0); fn(play.state, look); drawn = ''; draw(0) } }
    return () => {
      gone = true
      cancelAnimationFrame(raf)
      clearTimeout(maskAt)
      resize.disconnect()
      words.disconnect()
      theme.disconnect()
      root.removeEventListener('pointermove', onMove)
      root.removeEventListener('scroll', later, { capture: true })
      root.removeEventListener('click', onClick)
      document.documentElement.removeEventListener('pointerleave', onLeave)
      document.removeEventListener('visibilitychange', wake)
      scene.dispose()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (active) hostRef.current?.wake?.() }, [active, quiet])

  return (
    <div ref={hostRef} className={`backdrop${calm ? ' backdrop--calm' : ''}`} data-backdrop="" aria-hidden="true">
      <canvas ref={canvasRef} />
      {calm ? null : <p className="backdrop__count" data-solid=""><b ref={countRef}>01</b><span ref={ofRef}>/14</span><i>切片</i></p>}
      <div className="backdrop__ruler"><i /></div>
    </div>
  )
}
