import { createTimeline } from './timeline.js'
import { detectorWorker, readFrame, reserveDetector } from './detector.js'

const PERIOD = 200 // cap CPU usage at five samples per wall-clock second

// At most one frame in flight. Wait for the reply, then sample the video as
// it is now, even if inference took longer than a sampling period.
export function watchExpressions(video, update, startAt = 0) {
  const timeline = createTimeline()
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const listeners = new AbortController()
  let worker, observer, timer, timeout, pending
  let ready = false, inView = true, version = 0
  let last = -1, samples = 0
  const started = performance.now()
  let firstFrame, firstCue, firstTime, lastTime, maxStep
  const report = fields => {
    const cues = timeline.cues()
    const elapsed = Math.round(performance.now() - started)
    if (samples) firstFrame ??= elapsed
    if (cues.length) firstCue ??= elapsed
    update({ ...fields, cues, samples, firstFrame, firstCue, firstTime, lastTime, maxStep, elapsed })
  }
  const visible = () => !document.hidden && inView
  const stop = () => {
    listeners.abort()
    observer?.disconnect()
    clearTimeout(timer)
    clearTimeout(timeout)
    worker?.terminate()
    canvas.width = 0
  }
  const fail = error => {
    if (listeners.signal.aborted) return
    stop()
    report({ error })
  }
  const schedule = (delay = 0) => {
    clearTimeout(timer)
    if (ready && visible() && !pending && !listeners.signal.aborted) timer = setTimeout(sample, delay)
  }
  function sample() {
    if (!visible() || video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
    const time = video.currentTime
    if (time === last) {
      if (!video.paused) schedule(PERIOD)
      return
    }
    last = time
    try {
      const frame = readFrame(video, ctx)
      pending = { time, version, still: video.paused, sent: performance.now() }
      worker.postMessage({ frame, time }, [frame.data.buffer])
      timeout = setTimeout(() => fail('timeout'), 10000)
    } catch { fail('frame') }
  }
  function invalidate(event) {
    clearTimeout(timer)
    version++
    timeline.reset()
    last = -1
    // Keep the last visible reading until the paused frame has been inspected.
    if (ready && event?.type !== 'pause') report({ status: !visible() ? 'hidden' : video.paused ? 'waiting' : 'pending' })
  }
  function refresh(event) {
    invalidate(event)
    schedule()
  }
  function receive({ data }) {
    if (listeners.signal.aborted) return
    clearTimeout(timeout)
    if (data.error) return fail(data.error)
    if (data.ready) {
      ready = true
      // A short clip can finish before the first model download. Respect any
      // manual play or seek made while the worker was loading.
      const begin = () => {
        if (!video.paused || video.played.length || video.currentTime) return
        if (startAt > 0) video.currentTime = startAt
        video.play().catch(() => {}) // Native controls remain available.
      }
      if (video.readyState >= 1) begin()
      else video.addEventListener('loadedmetadata', begin, { once: true, signal: listeners.signal })
      return refresh()
    }
    const job = pending
    pending = null
    if (!job || job.version !== version || video.seeking || !visible()) return schedule()
    const age = Math.abs(video.currentTime - job.time)
    if (age > 1.2) {
      invalidate()
    } else {
      const result = timeline.observe(data.result, job.time, job.still)
      samples++
      firstTime ??= job.time
      if (lastTime != null) maxStep = Math.max(maxStep || 0, Math.abs(job.time - lastTime))
      lastTime = job.time
      report({ ...result, time: job.time, paused: job.still })
    }
    if (!video.paused && !video.ended) schedule(Math.max(0, PERIOD - (performance.now() - job.sent)))
  }

  function start() {
    if (listeners.signal.aborted) return
    report({ status: 'loading' })
    try {
      worker = detectorWorker()
      worker.onmessage = receive
      worker.onerror = () => fail('model')
      worker.onmessageerror = () => fail('inference')
      worker.postMessage({ base: new URL(import.meta.env.BASE_URL, location.origin).href })
      timeout = setTimeout(() => fail('timeout'), 45000)
    } catch { fail('model') }
  }

  if (!ctx) return fail('unsupported')
  reserveDetector(listeners.signal, start, () => report({ status: 'queued' }), fail)

  const options = { signal: listeners.signal }
  video.addEventListener('ended', () => {
    stop()
    report({ status: 'ended', time: video.currentTime })
  }, options)
  for (const event of ['seeking', 'waiting', 'emptied']) video.addEventListener(event, invalidate, options)
  for (const event of ['pause', 'seeked', 'playing']) video.addEventListener(event, refresh, options)
  video.addEventListener('loadeddata', () => schedule(), options)
  document.addEventListener('visibilitychange', refresh, options)
  if (window.IntersectionObserver) {
    observer = new IntersectionObserver(([entry]) => {
      if (inView === entry.isIntersecting) return
      inView = entry.isIntersecting
      refresh()
    })
    observer.observe(video)
  }
  return stop
}
