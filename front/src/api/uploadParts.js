// A large file in parts (backend/modules/routes/upload_routes.py): a few at a time, each one tried again
// until the line is back, so that a break costs a part and not the whole file. There are no browser APIs in
// here: the requests come in as functions (client.js), and test/uploadParts.test.mjs puts its own in place.

export const PARTS_FROM = 4 << 20 // a smaller file goes in one request
const LANES = 3
const WAITS = [1, 2, 4, 8, 15, 20, 20, 20] // seconds before each new try, a minute and a half in all

/**
 * Do `step` until it works. An error marked `final` (the server said no) is thrown at once, any other one
 * after the last try. `pause(seconds)` may end early, e.g. when the browser is online again.
 */
export async function persist(step, { pause, signal, onWait }) {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted()
    try {
      return await step()
    } catch (error) {
      if (signal?.aborted || error.final || attempt === WAITS.length) throw error
      onWait?.()
      await pause(WAITS[attempt])
    }
  }
}

/**
 * Send the parts that are missing. `upload` is what the server says: { part_size, parts, have }.
 * `send(index, from, to, { onProgress, signal })` sends the bytes [from, to) of the file as one part.
 */
export async function sendParts(upload, size, { send, pause, onProgress, onWait, signal }) {
  const { part_size: partSize, parts } = upload
  const done = new Set(upload.have)
  const underWay = new Map()
  const from = (index) => index * partSize
  const to = (index) => Math.min(size, from(index) + partSize)
  let shown = 0
  const report = () => {
    let sent = 0
    for (const index of done) sent += to(index) - from(index)
    for (const bytes of underWay.values()) sent += bytes
    shown = Math.max(shown, sent / size) // a part that starts again does not take the bar back
    onProgress?.(shown)
  }
  // The first part that cannot be sent at all ends the others too.
  const stop = new AbortController()
  const cancel = () => stop.abort(signal.reason)
  if (signal?.aborted) cancel()
  signal?.addEventListener('abort', cancel, { once: true })

  const todo = Array.from({ length: parts }, (_, index) => index).filter((index) => !done.has(index))
  const lane = async () => {
    for (let index = todo.shift(); index !== undefined; index = todo.shift()) {
      const part = index
      await persist(async () => {
        try {
          await send(part, from(part), to(part), {
            signal: stop.signal,
            onProgress: (bytes) => { underWay.set(part, Math.min(bytes, to(part) - from(part))); report() },
          })
        } finally {
          underWay.delete(part)
        }
      }, { pause, onWait, signal: stop.signal })
      done.add(part)
      report()
    }
  }
  report()
  try {
    await Promise.all(Array.from({ length: Math.min(LANES, todo.length) }, lane))
  } catch (error) {
    stop.abort()
    throw error
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

/** How many seconds are left, judged by the last quarter of a minute; null while that cannot be said. */
export function timeLeft({ window = 15_000, now = Date.now } = {}) {
  const marks = []
  return (share) => {
    const time = now()
    marks.push([time, share])
    while (marks.length > 2 && time - marks[1][0] > window) marks.shift()
    const [since, before] = marks[0]
    if (time - since < 2000 || share <= before) return null
    return ((1 - share) * (time - since)) / (share - before) / 1000
  }
}
