// Keep the lease scheduler off the home screen. An import may be cancelled
// before its code arrives, so callers always get a synchronous stop function.
export function createOcrStarter(load, unavailable) {
  let manager, loading
  return function start(jobId, options = {}) {
    if (!jobId || options.mode === 'server' || options.signal?.aborted) return () => {}
    if (manager) return manager.start(jobId, options)
    let stopped = false
    let stop
    const active = () => !stopped && !options.signal?.aborted
    loading ??= load().then(value => { manager = value }).finally(() => { loading = null })
    loading.then(() => {
      if (active()) stop = manager.start(jobId, options)
    }, () => {
      if (active()) unavailable(jobId, options)
    })
    return () => {
      if (stopped) return
      stopped = true
      stop?.()
    }
  }
}

async function loadManager() {
  const { createClientOcrManager } = await import('./clientOcrCore.js')
  return createClientOcrManager({
    apiBase: import.meta.env.VITE_API_BASE || '',
    assetBase: new URL(`${import.meta.env.BASE_URL}ocr/`, window.location.origin).href,
    workerFactory: () => new Worker(new URL('./ocr.worker.js', import.meta.url), { type: 'module', name: 'zhenxun-ocr' }),
  })
}

// Equivalent to a failed worker initialization before claiming the first frame.
// Let local mode surface its normal retry action. Hybrid can continue on the server.
function unavailable(jobId, { mode = 'hybrid', onStatus }) {
  const base = (import.meta.env.VITE_API_BASE || '').replace(/\/$/, '')
  const client = globalThis.crypto?.randomUUID?.() || `ocr-${Date.now()}-${Math.random().toString(16).slice(2)}`
  void fetch(`${base}/api/link-jobs/${encodeURIComponent(jobId)}/ocr/release`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
    body: JSON.stringify({ client_id: client, reason: 'model_error' }), keepalive: true,
  }).catch(() => {})
  onStatus?.({ phase: mode === 'local' ? 'error' : 'paused', mode, message: '本机文字识别模块加载失败' })
}

export const startClientOcr = createOcrStarter(loadManager, unavailable)
