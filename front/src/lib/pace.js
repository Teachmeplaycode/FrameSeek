// How often and how finely the homepage pattern (components/HomeBackdrop.jsx) is drawn on this computer.
// It starts in full and gives way as soon as its frames come late: fewer pixels first, then fewer frames,
// and in the end one still picture. A page that answers at once matters more than a pattern that moves.
// What a computer managed is kept for its next visits, and tried one step higher again after a day.

export const PACES = [
  { dpr: 2, fps: 30 },
  { dpr: 1, fps: 30 },
  { dpr: 1, fps: 15 },
  { dpr: 1, fps: 0 }, // stands still
]
const LAST = PACES.length - 1
const WARM_UP = 1000  // ms after a start in which nothing is judged: the page itself is still settling
const LOOK = 800      // ms of frames behind one verdict, and at least FRAMES of them
const FRAMES = 5
const PAUSE = 1500    // a gap this long is a hidden tab or a laptop that slept, not a slow one
const LATE = 1.7      // times the planned gap: one step down
const VERY_LATE = 3.5 // two steps
const HOPELESS = 7    // stand still at once
const KEY = 'frameseek.pace'
const DAY = 86_400_000

const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

export function createPace(level = 0) {
  let at = Math.min(LAST, Math.max(0, level))
  let warm = WARM_UP
  let seen = 0
  let gaps = []
  const restart = () => { warm = WARM_UP; seen = 0; gaps = [] }
  return {
    get level() { return at },
    get dpr() { return PACES[at].dpr },
    get fps() { return PACES[at].fps },
    restart,
    /** Takes the time since the last frame and the time planned for it (ms). True when the pace changed. */
    frame(gap, planned) {
      if (gap > PAUSE) { restart(); return false }
      if (warm > 0) { warm -= gap; return false }
      gaps.push(gap / planned)
      seen += gap
      if (seen < LOOK || gaps.length < FRAMES) return false
      const late = middle(gaps)
      seen = 0
      gaps = []
      if (late < LATE || at === LAST) return false
      at = late > HOPELESS ? LAST : Math.min(LAST, at + (late > VERY_LATE ? 2 : 1))
      restart()
      return true
    },
  }
}

export function loadPace(now = Date.now(), store = globalThis.localStorage) {
  try {
    const { level, day } = JSON.parse(store.getItem(KEY) || '{}')
    if (!Number.isInteger(level)) return 0
    return now - day > DAY ? Math.max(0, level - 1) : level
  } catch {
    return 0
  }
}

export function savePace(level, now = Date.now(), store = globalThis.localStorage) {
  try {
    store.setItem(KEY, JSON.stringify({ level, day: now }))
  } catch { /* private browsing: it is found again next time */ }
}
