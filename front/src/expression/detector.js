import { SIZE } from './zoo.js'

// Follow-play and event search share the same device budget, even across tabs.
// Never begin a model download or allocate a decoder while queued.
export function reserveDetector(signal, start, queued, fail) {
  const started = performance.now()
  let waiting = false
  async function reserve() {
    if (signal.aborted) return
    if (!window.Worker || !window.WebAssembly) return fail('unsupported')
    if (!navigator.locks) return start()
    for (let i = 0; i < 2; i++) {
      if (signal.aborted) return
      let acquired = false
      await navigator.locks.request('frameseek-expression-' + i, { ifAvailable: true }, lock => {
        if (!lock || signal.aborted) return
        acquired = true
        const held = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        start()
        return held
      })
      if (acquired) return
    }
    if (signal.aborted) return
    if (performance.now() - started >= 30000) return fail('queue')
    if (!waiting) queued()
    waiting = true
    timer = setTimeout(retry, 300)
  }
  let timer
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  const retry = () => reserve().catch(() => fail('unsupported'))
  retry()
}

export function detectorWorker() {
  return new Worker(new URL('./analysis.worker.js', import.meta.url), { type: 'module', name: 'frameseek-expression' })
}

export function readFrame(video, ctx) {
  const scale = Math.min(1, SIZE / Math.max(video.videoWidth, video.videoHeight))
  const w = Math.max(1, Math.round(video.videoWidth * scale))
  const h = Math.max(1, Math.round(video.videoHeight * scale))
  const canvas = ctx.canvas
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
  ctx.drawImage(video, 0, 0, w, h)
  const frame = ctx.getImageData(0, 0, w, h)
  ctx.clearRect(0, 0, w, h)
  return frame
}
