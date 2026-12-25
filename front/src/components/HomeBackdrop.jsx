import React, { useEffect, useRef } from 'react'
import { SCENES, createField, rgb } from '../lib/asciiField'
import { createChoreography } from '../lib/backdrop'
import { createPace, loadPace, savePace } from '../lib/pace'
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
  const box = (r, x = room, y = room * 0.6) => {
    if (r.width > 0) ctx.fillRect(r.left - x, r.top - y, r.width + 2 * x, r.height + 2 * y)
  }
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

/** The living ASCII bottom layer of the homepage (lib/backdrop.js + lib/asciiField.js).
    The conversation lobby (calm=true) stays clean without this animated background.
    It must never cost the page its quickness: nothing here touches the layout while it runs (what moves
    is moved with transforms), it rests under dialogs and in hidden tabs, and it is drawn as often and as
    finely as the computer keeps up with (lib/pace.js). */
export default function HomeBackdrop({ active = true, quiet = false, calm = false }) {
  const hostRef = useRef(null)
  const canvasRef = useRef(null)
  const countRef = useRef(null)
  const labelRef = useRef(null)
  const ofRef = useRef(null)
  const thumbRef = useRef(null)
  const progressRef = useRef(null)
  const input = useRef({ active, quiet })
  input.current.active = active
  input.current.quiet = quiet

  useEffect(() => {
    if (calm) return undefined
    const host = hostRef.current
    const canvas = canvasRef.current
    if (!host || !canvas) return undefined
    const root = host.closest('.app')
    if (!root) return undefined
    const still = prefersReducedMotion()
    let scene = null
    try {
      scene = createField(canvas, { font: token('--font-mono') })
    } catch (error) {
      if (import.meta.env.DEV) console.error(error)
    }
    if (!scene) return undefined
    const play = createChoreography({ still })
    const pace = createPace(loadPace())
    const stage = { ready: false, width: 0, dpr: 1, cell: [8, 14], centre: [0.51, 0.31], unit: 400 }
    const title = root.querySelector('.magazine-hero__title')
    const lit = title?.querySelector('.magazine-hero__lit')
    const maskCanvas = document.createElement('canvas')
    let look = null
    let hand = null
    let raf = 0
    let timer = 0
    let last = 0
    let maskAt = 0
    let gone = false
    let shownIndex = -1

    const readTheme = () => {
      const paper = document.documentElement.dataset.theme !== 'dark'
      look = {
        ink: rgb(token('--text-primary')),
        hot: [1, 2, 3].map((i) => rgb(token(paper ? `--signal-deep-${i}` : `--signal-${i}`))),
        strength: paper ? 0.25 : 0.24,
      }
    }
    const remask = () => {
      maskAt = 0
      if (gone || !stage.ready) return
      drawMask(maskCanvas, root, host, scene.maskSize(stage), stage.cell[1] * 0.78)
      scene.setMask(maskCanvas)
      if (title && lit) {
        // Where the lit slice runs: a window as wide as the slice, over a copy of the title.
        const { left, top, width } = title.getBoundingClientRect()
        stage.titleLeft = left - host.getBoundingClientRect().left
        lit.style.width = `${stage.band}px`
        lit.firstElementChild.style.width = `${width}px`
        lit.style.setProperty('--lit-at', `${-left}px ${-top}px`) // its colours run across the whole page
      }
      wake()
    }
    const later = () => { if (!gone && !maskAt) maskAt = window.setTimeout(remask, 120) }
    const measure = () => {
      const { width, height } = host.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, pace.dpr)
      if (stage.ready && width === stage.width && height === stage.height && dpr === stage.dpr) {
        remask()
        return
      }
      stage.ready = width > 0 && height > 0
      if (!stage.ready) return
      stage.width = width
      stage.height = height
      stage.dpr = dpr
      stage.band = Math.round(Math.max(88, width * 0.12))
      const phone = width < 640
      const w = Math.min(12.5, Math.max(phone ? 6.5 : 7.5, width / 172))
      stage.cell = [Math.round(w * stage.dpr) / stage.dpr, Math.round(w * 1.72 * stage.dpr) / stage.dpr]
      stage.unit = Math.min(height * 0.45, width * (phone ? 0.62 : 0.37))
      stage.centre = phone ? [0.5, 0.3] : [0.51, 0.31]
      canvas.width = Math.round(width * stage.dpr)
      canvas.height = Math.round(height * stage.dpr)
      remask()
    }

    // Smoothly sweep the green highlight band across the hero title and bottom ruler.
    const tell = (s) => {
      const idx = s.phase === 'morph' ? s.next : Math.max(0, s.page)
      if (idx !== shownIndex) {
        shownIndex = idx
        const meta = SCENES[idx % SCENES.length]
        if (countRef.current) countRef.current.textContent = String(idx + 1).padStart(2, '0')
        if (ofRef.current) ofRef.current.textContent = `/${String(SCENES.length).padStart(2, '0')}`
        if (labelRef.current) labelRef.current.textContent = meta.label
      }
      const x = s.focus * stage.width
      if (lit) {
        const from = x - (stage.titleLeft || 0) - stage.band / 2
        lit.style.transform = `translate3d(${from.toFixed(1)}px, 0, 0)`
        lit.firstElementChild.style.transform = `translate3d(${(-from).toFixed(1)}px, 0, 0)`
      }
      if (thumbRef.current) thumbRef.current.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0) translateX(-50%)`
      if (progressRef.current) progressRef.current.style.transform = `scaleX(${s.progress.toFixed(4)})`
    }

    const draw = (dt) => {
      // The next scene may still be on its way from the compiler: time waits for it, the page does not.
      const { phase, next } = play.state
      const s = play.step(phase === 'morph' && !scene.ready(next) ? 0 : dt,
        { hand: input.current.active && !still ? hand : null, quiet: input.current.quiet })
      tell(s)
      const quietDamp = 1 - 0.24 * s.quietMix
      return scene.render({
        ...stage,
        ...look,
        strength: look.strength * quietDamp,
        from: s.page,
        to: s.next,
        morph: s.morph,
        origin: s.origin,
        time: s.time,
        scan: s.scan,
        hand: s.hand,
        handAlpha: s.handAlpha,
      })
    }

    const planned = () => 1000 / Math.min(pace.fps, input.current.quiet ? 20 : 60)
    const tick = (now) => {
      raf = 0
      if (gone || stage.frozen) return
      const gap = now - last
      last = now
      if (!pace.fps) play.settle()
      const drawn = draw(Math.min(0.1, Math.max(0, gap / 1000)))
      if (still || !pace.fps) {
        if (!drawn) raf = requestAnimationFrame(tick) // one picture, as soon as it can be drawn
        return
      }
      if (drawn && pace.frame(gap, planned())) {
        savePace(pace.level)
        measure() // and on from there, at the new pace
        return
      }
      if (play.state.phase === 'play' && drawn) scene.prepare(play.state.next)
      if (document.hidden || !stage.ready || !input.current.active) return
      // Asking for a frame only when one is due leaves the main thread alone in between.
      clearTimeout(timer)
      timer = setTimeout(() => { timer = 0; if (!raf) raf = requestAnimationFrame(tick) }, planned() - 5)
    }

    function wake() {
      if (raf || timer || gone || !stage.ready || document.hidden || !look) return
      last = performance.now()
      pace.restart()
      raf = requestAnimationFrame(tick)
    }

    // Hovering empty space opens a calm spotlight lens (never accelerates animation).
    // Clicking empty space smoothly morphs to the next animated ASCII scene from the click point.
    const point = (event) => {
      const r = host.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      return [(event.clientX - r.left) / r.width, (event.clientY - r.top) / r.height]
    }
    const busy = 'a, button, input, textarea, .import-entry, [role="dialog"], dialog'
    const onMove = (event) => {
      hand = event.pointerType === 'mouse' && !event.target?.closest?.(busy) ? point(event) : null
    }
    const onLeave = () => { hand = null }
    const onClick = (event) => {
      if (!event.target?.closest?.(busy)) play.turn(point(event))
    }
    // The page itself scrolls with its pattern; only what moves on its own over it needs new room.
    const onScroll = (event) => { if (event.target !== document && !event.target?.matches?.('textarea')) later() }
    const onWords = (changes) => {
      if (changes.some(({ target }) => !(target.nodeType === 1 ? target : target.parentElement)?.closest('[data-backdrop]'))) later()
    }

    readTheme()
    measure()
    let sized = false // the observer reports once as it starts: that size is known already
    const resize = new ResizeObserver(() => { if (sized) measure(); sized = true })
    resize.observe(host)
    const words = new MutationObserver(onWords)
    words.observe(root, { childList: true, subtree: true, characterData: true })
    const theme = new MutationObserver(() => { readTheme(); wake() })
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    root.addEventListener('pointermove', onMove, { passive: true })
    root.addEventListener('scroll', onScroll, { capture: true, passive: true })
    root.addEventListener('click', onClick)
    document.documentElement.addEventListener('pointerleave', onLeave)
    document.addEventListener('visibilitychange', wake)
    document.fonts.load(`500 16px ${token('--font-mono')}`, '#').then(() => {
      if (!gone) { scene.resetGlyphs(); wake() }
    }, () => { /* The atlas already uses the system monospace fallback. */ })
    document.fonts.ready.then(later)
    host.wake = wake
    if (import.meta.env.DEV) {
      window.__backdrop = {
        play,
        pace,
        stage,
        step: draw,
        remask,
        next: (origin) => { play.turn(origin); wake() },
        seek: (fn) => { fn(play.state, look); draw(0) },
      }
    }
    return () => {
      gone = true
      cancelAnimationFrame(raf)
      clearTimeout(timer)
      clearTimeout(maskAt)
      resize.disconnect()
      words.disconnect()
      theme.disconnect()
      root.removeEventListener('pointermove', onMove)
      root.removeEventListener('scroll', onScroll, { capture: true })
      root.removeEventListener('click', onClick)
      document.documentElement.removeEventListener('pointerleave', onLeave)
      document.removeEventListener('visibilitychange', wake)
      scene.dispose()
    }
  }, [calm])

  useEffect(() => { if (!calm && active) hostRef.current?.wake?.() }, [calm, active, quiet])

  if (calm) return null

  return (
    <div ref={hostRef} className="backdrop" data-backdrop="" aria-hidden="true">
      <canvas ref={canvasRef} />
      <p className="backdrop__count" data-solid="">
        <b ref={countRef}>01</b>
        <i ref={labelRef}>{SCENES[0].label}</i>
        <span ref={ofRef}>{`/${String(SCENES.length).padStart(2, '0')}`}</span>
      </p>
      <div className="backdrop__ruler">
        <span ref={progressRef} className="backdrop__progress" />
        <i ref={thumbRef} />
      </div>
    </div>
  )
}
