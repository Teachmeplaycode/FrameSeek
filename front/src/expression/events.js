// A tick describes a discrete observation on the media clock. Cue ends are
// exclusive. Only stable runs can create cues, including after a brief flicker.
const FPS = 5
const BLOCK = 30 * FPS
function segments(label) {
  const cues = []
  let run, previous
  function observe(result, time, end) {
    if (result.cut || (!result.label && result.status !== 'uncertain')) {
      previous = run = null
    }
    if (!result.label) {
      run = null
      return
    }
    if (previous?.label !== result.label) previous = null
    if (label && label !== result.label) {
      run = null
      return
    }
    if (run?.label !== result.label) run = { label: result.label, time, count: 0 }
    if (++run.count < 3) return
    if (run.count === 3) {
      if (!previous || run.time - previous.end >= .5) {
        previous = { label: result.label, time: run.time }
        cues.push(previous)
      }
    }
    previous.end = end
  }
  return { observe, cues }
}

const round = n => Math.round(n * 1000) / 1000
const append = (ranges, time, end) => {
  if (ranges.at(-1)?.[1] === time) ranges.at(-1)[1] = end
  else ranges.push([time, end])
}

// A checkpoint belongs only to this open conversation and media revision.
// Store labels/abstentions and cut boundaries, never frames, vectors or landmarks.
// Reconstruct in time order: selecting the middle first must not change the answer.
export async function scanEvents({ duration, label, range, checkpoint = new Map(), signal, read, progress }) {
  const [start, stop] = range || [0, duration]
  const end = stop ?? duration
  if (!(Number.isFinite(duration) && start >= 0 && start < end && end <= duration)) throw new RangeError('range')
  const first = Math.floor(start * FPS)
  const total = Math.ceil(end * FPS) - first
  const timeAt = i => Math.max(start, Math.min(end, (first + i) / FPS))
  const scope = [start, end]
  const whole = !start && end === duration
  const blocks = Math.ceil((first + total) / BLOCK) - Math.floor(first / BLOCK)
  const nextBlock = i => Math.min(total, i + BLOCK - ((first + i) % BLOCK))
  let reused = 0, attempts = 0, lastUpdate = -Infinity
  const results = new Array(total)
  for (let i = 0; i < total; i++) {
    const result = checkpoint.get(timeAt(i))
    if (result) { results[i] = result; reused++ }
  }
  function publish(status) {
    const { observe, cues } = segments(label)
    const gaps = [], checked = []
    let multiple = 0, unknown = 0, samples = 0, maxStep, firstTime, lastTime
    let doneBlocks = 0, hasGap = false
    for (let i = 0; i < total; i++) {
      const time = timeAt(i), next = timeAt(i + 1)
      const result = results[i]
      if (!result) hasGap = true
      if (i + 1 === total || (first + i + 1) % BLOCK === 0) {
        if (!hasGap) doneBlocks++
        hasGap = false
      }
      if (!result) {
        append(gaps, time, next)
        observe({}, time, next)
        continue
      }
      append(checked, time, next)
      if (result.status === 'multiple') multiple++
      if (!result.label) unknown++
      samples++
      firstTime ??= time
      if (lastTime != null) maxStep = Math.max(maxStep || 0, round(time - lastTime))
      lastTime = time
      observe(result, time, next)
    }
    const checkedSeconds = round(checked.reduce((sum, [a, b]) => sum + b - a, 0))
    progress({ mode: 'events', status, complete: !gaps.length, samples, total, reused, attempts,
      multiple, unknown, scope, whole, firstTime, lastTime, maxStep, gaps, checked, checkedSeconds, cues, blocks, doneBlocks })
    lastUpdate = performance.now()
  }
  const interrupted = () => publish('stopped')
  signal.throwIfAborted()
  signal.addEventListener('abort', interrupted, { once: true })
  try {
    if (reused < total) publish('running')
    let failures = 0
    for (let block = 0; block < total; block = nextBlock(block)) {
      const limit = nextBlock(block)
      for (let i = block; i < limit; i++) {
        if (results[i]) continue
        signal.throwIfAborted()
        const time = timeAt(i)
        attempts++
        const result = await read(time)
        signal.throwIfAborted()
        if (result?.status === 'unreadable') {
          // A stalled decoder should not retry every frame of a broken region.
          // Bound consecutive recovery attempts if the whole stream goes away.
          failures++
          break
        }
        if (result) {
          failures = 0
          results[i] = { status: result.status, label: result.label, cut: Boolean(result.cut) }
          checkpoint.set(time, results[i])
        }
        if (attempts === 1 || performance.now() - lastUpdate >= 250) publish('running')
      }
      if (failures >= 3) break
    }
  } finally {
    signal.removeEventListener('abort', interrupted)
  }
  publish('ended')
}
