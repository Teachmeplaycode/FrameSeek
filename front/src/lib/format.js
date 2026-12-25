// Match the backend's CLOCK_BASE so [画面 527:08] seeks to 527 minutes, not 27.
export const CLOCK_STAMP = /(?<!\d)(\d{1,4}:\d{2}(?::\d{2})?(?:\.\d{1,3})?)/
export const toSeconds = (stamp) => stamp.split(':').reduce((acc, n) => acc * 60 + Number(n), 0)
export const fmtTime = (s, decimals = 1) => {
  if (s == null || Number.isNaN(s)) return '--:--.-'
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(decimals).padStart(3 + decimals, '0')}`
}
export const fmtClock = (s) => {
  const t = Math.max(0, Math.floor(s || 0))
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}
// Match fetchClip's hundredths. Round before splitting minutes to carry 59.999.
export const clipSeconds = s => Number(s.toFixed(2))
export const fmtClipSeconds = s => s.toFixed(2).replace(/0$/, '')
export function fmtClipTime(s) {
  if (!Number.isFinite(s)) return '--:--.-'
  const [seconds, fraction] = fmtClipSeconds(Math.max(0, s)).split('.')
  return `${fmtClock(Number(seconds))}.${fraction}`
}
export const fmtBytes = (n) => {
  if (!n && n !== 0) return '—'
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(2)} GB`
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}
export const fmtElapsed = (ms) => (ms >= 60000 ? `${(ms / 60000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`)
export const frameNo = (i) => `F${String(i + 1).padStart(3, '0')}`
export const makeRunId = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0')
  return `RUN-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
/** Unix seconds → 刚刚 / 5 分钟前 / 3 小时前 / 昨天 / 10-12 */
export const fmtAgo = (seconds, now = Date.now()) => {
  const diff = Math.max(0, now / 1000 - seconds)
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  if (diff < 2 * 86400) return '昨天'
  const d = new Date(seconds * 1000)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
