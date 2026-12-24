// The choreography of the homepage ASCII field (lib/asciiField.js draws it,
// components/HomeBackdrop.jsx hosts it): continuous organic motion across 8 animated scenes,
// with smooth decode-wave transitions and a gentle ambient scan ribbon.
//
// Pointer interaction NEVER speeds up the animation: hovering only opens a calm optical
// spotlight lens, and clicking empty space smoothly morphs to the next scene from the click point.
import { PAGES, SCENES } from './asciiField.js'

const HOLD = 12.0      // seconds each animated scene plays before auto-morphing
const INTRO = 0.95     // initial sweep-in duration
const MORPH = 1.35     // scene-to-scene decode wave duration
const SCAN_PERIOD = 9.2

const clamp = (v) => Math.min(1, Math.max(0, v))
const ease = (v) => {
  const t = clamp(v)
  return t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2
}

export function createChoreography({ still = false } = {}) {
  const s = {
    count: PAGES,
    page: still ? 0 : -1,
    next: still ? 1 : 0,
    phase: still ? 'play' : 'morph',
    morphDur: still ? MORPH : INTRO,
    t: 0,
    morph: still ? 0 : 0,
    origin: [0.16, 0.28],
    time: still ? 3.2 : 0.6,
    scan: still ? 0.36 : 0.14,
    scanPhase: still ? 0.36 : 0.14,
    hand: [0.5, 0.5],
    handAlpha: 0,
    focus: still ? 0.36 : 0.14,
    progress: still ? 0.36 : 0,
    quietMix: 0,
  }

  const activeScene = () => {
    const idx = s.phase === 'morph' ? s.next : Math.max(0, s.page)
    return SCENES[idx % PAGES]
  }

  const turn = (origin = null) => {
    if (still) return
    if (s.phase === 'morph') {
      // Finish current morph cleanly if user clicks mid-transition.
      s.page = s.next
      s.next = (s.page + 1) % PAGES
    }
    s.phase = 'morph'
    s.morphDur = MORPH
    s.t = 0
    s.morph = 0
    s.origin = origin ? [clamp(origin[0]), clamp(origin[1])] : [0.18, 0.32]
  }

  return {
    state: s,
    turn,
    scene: activeScene,
    /** Ends a change of scene at once, for a pattern that stands still from here on. */
    settle() {
      if (s.phase !== 'morph') return
      if (s.page < 0) s.page = s.next
      Object.assign(s, { next: (s.page + 1) % PAGES, phase: 'play', t: 0, morph: 0, progress: 0 })
    },
    /** hand: normalized [x, y] under pointer, or null. quiet: user is typing, so soften calmly. */
    step(dt, { hand = null, quiet = false } = {}) {
      if (still) return s

      // Smoothly soften motion speed & emphasis while typing without jarring stops.
      const quietTarget = quiet ? 1 : 0
      s.quietMix += (quietTarget - s.quietMix) * Math.min(1, dt * 4.0)
      const pace = 1.0 - 0.55 * s.quietMix

      // Global animation clock: strictly unaffected by pointer movement.
      s.time += dt * pace

      // Smooth continuous ambient scan wave (gentle ping-pong across 0.06..0.94).
      s.scanPhase = (s.scanPhase + (dt * pace) / SCAN_PERIOD) % 1
      const tri = s.scanPhase < 0.5 ? s.scanPhase * 2.0 : 2.0 - s.scanPhase * 2.0
      s.scan = 0.06 + 0.88 * ease(tri)

      // Smooth damped pointer lens (never accelerates time).
      const alphaTarget = hand ? 1 : 0
      s.handAlpha += (alphaTarget - s.handAlpha) * Math.min(1, dt * 6.5)
      if (hand) {
        const follow = Math.min(1, dt * 11.0)
        s.hand[0] += (clamp(hand[0]) - s.hand[0]) * follow
        s.hand[1] += (clamp(hand[1]) - s.hand[1]) * follow
      }
      s.focus = s.scan * (1 - s.handAlpha) + s.hand[0] * s.handAlpha

      if (s.phase === 'morph') {
        s.t += dt
        const raw = clamp(s.t / s.morphDur)
        s.morph = ease(raw)
        s.progress = raw
        if (s.t >= s.morphDur) {
          s.phase = 'play'
          s.page = s.next
          s.next = (s.page + 1) % PAGES
          s.t = 0
          s.morph = 0
          s.progress = 0
        }
      } else {
        if (!quiet) s.t += dt
        s.progress = clamp(s.t / HOLD)
        if (s.t >= HOLD) turn([0.14, 0.24])
      }

      return s
    },
  }
}
