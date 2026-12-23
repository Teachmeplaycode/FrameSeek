// The choreography of the ground of the homepage (lib/asciiField.js draws it, components/HomeBackdrop.jsx
// hosts it): a page of film lies in slices, and a head reads it slice by slice. After the last one the
// next page is written over it, each slice a moment after the one beside it.
//
// Plain arithmetic, without a page or a clock. Nothing here ever runs faster because somebody touches it:
// a pointer only says which slice is read.
import { MOST, PAGES } from './asciiField.js'

export const DWELL = 0.62 // seconds on each slice
const STRIDE = 0.045 // on the way to the pointer
const WRITE = 0.95 // one slice of the next page
const LAG = 0.07 // between two slices
const REST = 1.6 // before the first slice of a new page
const AWAY = 2.4 // the head stays where the pointer left it
const TICK = 0.16

const clamp = (v) => Math.min(1, Math.max(0, v))
const ease = (v) => { const t = clamp(v); return t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2 }

export function createChoreography({ count = 14, still = false } = {}) {
  const slices = new Float32Array(MOST * 4)
  // It starts as an empty page (-1) that is written at once.
  const s = { count, page: still ? 0 : -1, next: still ? 1 : 0, phase: still ? 'read' : 'turn', t: 0, head: 0, origin: 0, wait: 0, time: 0, tick: 0, slices }

  const turn = (origin = s.head) => {
    if (s.phase === 'turn' || still) return
    s.phase = 'turn'
    s.t = 0
    s.origin = origin
  }
  const far = () => Math.max(s.origin, s.count - 1 - s.origin)
  const light = (dt) => {
    for (let i = 0; i < MOST; i += 1) {
      const read = i === s.head
      const lit = slices[i * 4 + 1]
      slices[i * 4] = s.phase === 'turn' ? ease((s.t - Math.abs(i - s.origin) * LAG) / WRITE) : 0
      slices[i * 4 + 1] = read ? 1 : clamp(lit - dt * 3.4)
      slices[i * 4 + 2] = read ? 1 : clamp(slices[i * 4 + 2] - dt * 0.45)
    }
  }
  if (still) s.head = Math.floor(count * 0.36)
  light(0)

  return {
    state: s,
    turn,
    resize(next) {
      s.count = Math.max(1, Math.min(MOST, next))
      s.head = still ? Math.floor(s.count * 0.36) : Math.min(s.head, s.count - 1)
      slices.fill(0)
      light(0)
    },
    /** hand: the slice under the pointer, or null. quiet: someone is writing, so nothing moves. */
    step(dt, { hand = null, quiet = false } = {}) {
      if (still) return s
      s.time += dt
      s.tick = Math.floor(s.time / TICK) % 24
      if (s.phase === 'turn') {
        s.t += dt
        if (s.t >= WRITE + far() * LAG) {
          s.phase = 'read'
          s.page = s.next
          s.next = (s.page + 1) % PAGES
          s.t = -REST
          if (hand == null) s.head = 0
        }
      }
      if (hand != null) {
        s.wait += dt
        while (s.wait >= STRIDE && s.head !== hand) { s.head += Math.sign(hand - s.head); s.wait -= STRIDE }
        if (s.head === hand) s.wait = 0
        if (s.phase === 'read') s.t = -AWAY
      } else if (s.phase === 'read' && !quiet) {
        s.t += dt
        if (s.t >= DWELL) {
          s.t -= DWELL
          if (s.head >= s.count - 1) turn(0)
          else s.head += 1
        }
      }
      light(dt)
      return s
    },
  }
}
