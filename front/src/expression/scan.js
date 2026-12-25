import { detectorWorker, readFrame, reserveDetector } from './detector.js'
import { scanEvents } from './events.js'
import { fetchSource, mediaUrl } from '../api/client.js'

const checkpoints = new WeakMap()

function waitForFrame(video, time, signal) {
  return new Promise((resolve, reject) => {
    const events = ['loadedmetadata', 'loadeddata', 'seeked', 'canplay', 'error']
    const finish = error => {
      clearTimeout(timer)
      for (const event of events) video.removeEventListener(event, check)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve()
    }
    function check() {
      if (video.error) return finish('frame')
      if (time == null && video.readyState >= 1) return finish()
      if (!video.seeking && video.readyState >= 2 && video.videoWidth &&
        Math.abs(video.currentTime - time) < .05) finish()
    }
    const abort = () => finish('aborted')
    const timer = setTimeout(() => finish('timeout'), 10000)
    signal.addEventListener('abort', abort, { once: true })
    for (const event of events) video.addEventListener(event, check)
    try {
      // At time zero Chromium can report readyState >= 2 before it has a
      // drawable frame. Seek explicitly, including when retrying the same tick.
      if (time != null) video.currentTime = time
      check()
    } catch { finish('frame') }
  })
}

function query(worker, data, signal) {
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      if (error) reject(error)
      else resolve(result)
    }
    const abort = () => finish('aborted')
    const timer = setTimeout(() => finish('timeout'), data.base ? 45000 : 10000)
    signal.addEventListener('abort', abort, { once: true })
    worker.onmessage = ({ data }) => finish(data.error, data.result)
    worker.onerror = () => finish('model')
    worker.onmessageerror = () => finish('inference')
    try { worker.postMessage(data, data.frame ? [data.frame.data.buffer] : []) }
    catch { finish('inference') }
  })
}

// Seek a separate, muted decoder. Neither a seek nor a pause on the visible
// player affects which frames we read or the times later used for clipping.
function pass(source, { label, range }, update) {
  const controller = new AbortController()
  const { signal } = controller
  const start = performance.now()
  let decoder, worker, ctx, firstFrame, firstCue
  let state = { status: 'loading', mode: 'events', cues: [] }
  const report = fields => {
    if (signal.aborted && fields.status !== 'stopped') return
    const elapsed = Math.round(performance.now() - start)
    if (fields.samples) firstFrame ??= elapsed
    if (fields.cues?.length) firstCue ??= elapsed
    state = { ...state, ...fields, firstFrame, firstCue, elapsed }
    update(state)
  }
  const stop = () => {
    if (signal.aborted) return
    controller.abort()
    worker?.terminate()
    if (ctx) ctx.canvas.width = 0
    if (decoder) {
      decoder.removeAttribute('src')
      decoder.load()
    }
  }
  const fail = error => {
    report({ error: error instanceof RangeError ? 'range' : typeof error === 'string' ? error : 'frame' })
    stop()
  }
  async function run() {
    report({ status: 'loading' })
    ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    if (!ctx) throw 'unsupported'
    decoder = document.createElement('video')
    decoder.muted = decoder.playsInline = true
    decoder.preload = 'metadata'
    const current = await fetchSource(source.id, { signal })
    signal.throwIfAborted()
    if (current?.state !== 'original') throw 'frame'
    decoder.src = mediaUrl(source.id)
    await waitForFrame(decoder, null, signal)
    signal.throwIfAborted()
    if (!Number.isFinite(decoder.duration) || decoder.duration <= 0) throw 'frame'
    const duration = decoder.duration
    const revision = current.revision
    const prior = checkpoints.get(source)
    const checkpoint = revision && prior?.revision === revision && prior.duration === duration
      ? prior.checkpoint : new Map()
    checkpoints.set(source, { revision, duration, checkpoint })
    if (prior && prior.checkpoint !== checkpoint) report({ changed: true, cues: [] })
    await scanEvents({ duration, checkpoint, label, range, signal, progress: report, read: async time => {
      if (!worker) {
        worker = detectorWorker()
        await query(worker, { base: new URL(import.meta.env.BASE_URL, location.origin).href }, signal)
        signal.throwIfAborted()
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (decoder.error) {
            decoder.load()
            await waitForFrame(decoder, null, signal)
            signal.throwIfAborted()
          }
          decoder.preload = 'auto'
          await waitForFrame(decoder, time, signal)
        } catch {
          signal.throwIfAborted()
          return { status: 'unreadable' }
        }
        signal.throwIfAborted()
        // drawImage can leave the cleared canvas untouched. A real black
        // video frame has alpha, an empty canvas must not enter the checkpoint.
        const frame = readFrame(decoder, ctx)
        if (frame.data.some(Boolean)) return query(worker, { frame, time }, signal)
      }
      return null
    } })
    stop()
  }
  reserveDetector(signal, () => run().catch(fail), () => report({ status: 'queued' }), fail)
  return stop
}

// Release the lock, decoder and inference memory on backgrounding. Only a
// visibility pause can resume automatically. A user stop or unmount is final.
export function searchExpressions(source, options, update) {
  let stop, disposed = false
  const dispose = reason => {
    if (reason === 'stopped') stop?.()
    disposed = true
    document.removeEventListener('visibilitychange', visibility)
    if (reason !== 'stopped') stop?.()
  }
  function visibility() {
    if (disposed) return
    if (document.hidden) {
      stop?.()
      stop = null
      update({ status: 'hidden' })
    } else if (!stop) {
      stop = pass(source, options, state => {
        if (disposed) return
        update(state)
        if (state.error || state.status === 'ended') dispose()
      })
    }
  }
  document.addEventListener('visibilitychange', visibility)
  visibility()
  return dispose
}
