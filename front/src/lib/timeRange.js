// 02:03 · 1:02:03 · 2:03.5 · 2分03秒 · 2分3 · 123秒 · 12.5 秒
const TIME = /(\d{1,4}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?|(\d+)\s*分\s*(\d+(?:\.\d+)?)?\s*秒?|(\d+(?:\.\d+)?)\s*秒/g

/** The times written in the text, in seconds, in order. */
export function timesIn(text) {
  const out = []
  for (const m of text.matchAll(TIME)) {
    if (m[1] !== undefined) {
      const [a, b, c] = [Number(m[1]), Number(m[2]), m[3] !== undefined ? Number(m[3]) : null]
      const frac = m[4] ? Number(`0.${m[4]}`) : 0
      out.push((c === null ? a * 60 + b : a * 3600 + b * 60 + c) + frac)
    } else if (m[5] !== undefined) {
      out.push(Number(m[5]) * 60 + (m[6] ? Number(m[6]) : 0))
    } else {
      out.push(Number(m[7]))
    }
  }
  return out
}

export function queryRange(question, clip, duration) {
  const text = question.replaceAll('：', ':')
    .replace(/(\d+(?:\.\d+)?)\s*([到至~～–—-])\s*(\d+(?:\.\d+)?)\s*秒/g, '$1秒$2$3秒')
    .replace(/(\d秒|\d:\d\d(?:\.\d+)?)\s*-\s*(?=\d)/g, '$1到')
  const times = timesIn(text)
  if (/\d:(?!\d{2}(?!\d))|\d+\s*(?:到|至)\s*秒/.test(text)) return { error: INVALID }
  if (times.length === 1 && /前\s*\d|(?:秒|分|:\d\d)\s*(?:以?内|之?前)/.test(text)) times.unshift(0)
  const [start, end] = times.length ? times : clip ? [clip.start, clip.end] : [0]
  if (/[-−]\s*\d+(?:[.:]\d+)*\s*秒|[-−]\s*\d+:\d+|:[6-9]\d/.test(text) || times.length > 2 ||
    (end != null && (end <= start || duration && end > duration))) return { error: INVALID }
  return { start, range: start || end != null ? [start, end] : null }
}
export const INVALID = '时间范围不合适。请在视频内选择一段，结束时间要晚于开始时间，例如 00:06 到 00:09。'
