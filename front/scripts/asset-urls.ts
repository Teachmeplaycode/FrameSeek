// Keep HTML and public URLs on the configured base. Resolve emitted assets and
// preload dependencies relative to the importing JS or CSS, even under /ZhenXun/.
import { posix } from 'node:path'

export function renderBuiltUrl(file: string, host: { type: string, hostType: string, hostId: string }) {
  if (host.type !== 'asset' || host.hostType === 'html') return
  if (host.hostType === 'js' && /\.worker-[\w-]+\.js$/.test(file)) {
    const relative = posix.relative(posix.dirname(host.hostId), file)
    const url = `new URL(${JSON.stringify(relative)},import.meta.url).href`
    // Only CDN HTML supplies the cross-origin module worker bridge.
    return { runtime: `(globalThis.__frameSeekWorkerURL?.(${url}) ?? ${url})` }
  }
  return { relative: true }
}
