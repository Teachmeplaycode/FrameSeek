export { clipIntent } from './clipRequest.js'

import { timesIn, INVALID } from './timeRange.js'
export { timesIn, queryRange } from './timeRange.js'

const LABELS = [['happy', /笑/], ['surprised', /惊讶|吃惊/], ['angry', /怒|生气/],
  ['sad', /悲伤|伤心/], ['disgust', /厌恶/], ['fearful', /惊恐|害怕/]]
const ORDINAL = /第([一二三四五六七八九十两]|[0-9]+)(?:个|次|处|段|幕|张)/
const number = raw => raw === '半' ? 0.5 : /^\d/.test(raw) ? Number(raw) : '零一二三四五六七八九十'.indexOf(raw.replace('两', '二'))
export const cueLabel = text => LABELS.find(([, pattern]) => pattern.test(text))?.[0]
export function cueRanges(cues, text) {
  const label = cueLabel(text)
  if (!label && /哭|皱眉/.test(text)) return []
  return cues.filter(c => !label || c.label === label).map(c => [c.time, c.end])
}

export function expressionFollowUp(text, last, jobId) {
  if (!jobId || last?.manual !== 'expression' || last.source?.id !== jobId || last.forClip) return null
  const target = last.eventLabel || cueLabel(last.request)
  if (!target) return null
  const follow = text.replace(/\s/g, '').replace(/[吗啊呢。？?！!]+$/, '')
  if (!/^(?:第一次|最早|首次|一共|总共|几次|总共几次|一共几次|多少次|全片(?:都没有|查找|一共几次|总共几次)?|继续(?:查|检索)?全片|补查(?:缺口)?)$/.test(follow)) return null
  const goal = /首次|第一次|最早/.test(follow) ? 'first' : /补查|继续/.test(follow) ? last.goal : 'count'
  const scanRange = follow.includes('全片') || last.goal === 'watch' || last.observation?.whole ? null : last.scanRange
  return { goal: goal === 'watch' ? 'scan' : goal, time: scanRange?.[0] || 0, scanRange, eventLabel: target, inferred: true }
}

// Only short, affirmative references can continue a turn. Never infer a range
// from a timestamp in assistant prose, a different source or a cancelled draft.
export function followUp(input) {
  const text = input.replace(/\s/g, '').replace(/[呢吗啊。？?！!]+$/, '').replace(/^(?:请|帮我|麻烦|改成|换成|选|回看|看下|看看)+/, '')
  const ordinal = text.match(ORDINAL)
  if (ordinal?.[0] === text) return { index: number(ordinal[1]) - 1 }
  const more = text.match(/^(?:这段|这一段|刚才那段)?(前后|开头|结尾|前面|后面)(?:再|都|各|多|往|向)*(?:留|延长|延伸|扩|加|补)(?:长|出|上|多|各)*([一二三四五六七八九十两半]|\d+(?:\.\d+)?)秒$/)
  if (more) {
    const by = number(more[2])
    return { before: /结尾|后面/.test(more[1]) ? 0 : by, after: /开头|前面/.test(more[1]) ? 0 : by }
  }
  return null
}

export function turnEvidence(messages, jobId, rootId) {
  const last = messages.findLast(m => m.role === 'assistant' && (m.source?.id || m.jobId || rootId) === jobId)
  if (!last || last.cancelled || last.status !== 'done') return {}
  if (last.investigation) {
    if (last.dismissed) return {}
    const { candidates, range, format, start, end } = last.investigation
    return { candidates: candidates.map(row => row.range), range: last.range || range, format: last.format || format || 'gif',
      bounds: [start, end] }
  }
  if (last.manual === 'expression') {
    const cues = last.cues || []
    const draft = last.forClip && messages.find(m => m.id === last.forClip && m.jobId === jobId && m.manual === 'clip')
    if (draft?.cancelled) return {}
    return { cues, eventLabel: last.eventLabel || cueLabel(last.request), candidates: cueRanges(cues, last.request),
      range: draft?.confirmed ? draft.range : last.selectedRange, format: draft?.format }
  }
  const range = last.manual === 'replay' || last.confirmed ? last.range : null
  return { candidates: last.references || last.prompt?.candidates || (range ? [range] : []), range, format: last.format,
    ...(last.bounds && { bounds: last.bounds }) }
}
const around = (time, duration) => [Math.max(0, time - 1), Math.min(duration, time + 2)]

// Bare "make a GIF" can open an editor. A request for a particular event must
// never fall through to a default range or an unrelated clock from a prior answer.
export function selectClip(input, { duration, format = 'gif', clip, frames = [], cues = [], candidates = [], observation, eventLabel } = {}) {
  const text = input.trim()
    .replace(/(\d+(?:\.\d+)?)\s*([到至~～–—-])\s*(\d+(?:\.\d+)?)\s*秒/g, '$1秒$2$3秒')
    .replace(/(\d秒|\d:\d\d(?:\.\d+)?)\s*-\s*(?=\d)/g, '$1到')
  const limit = duration || Infinity
  const max = format === 'mp4' ? 60 : 30
  const preview = ([a, b]) => {
    if (!(a >= 0 && b <= limit && b - a >= 0.3)) return { message: INVALID }
    if (b - a > max) return { message: '所选片段太长，请把范围缩短到 ' + max + ' 秒以内。' }
    return { range: [a, b] }
  }
  if (/[-−]\s*\d+(?:[.:]\d+)*\s*秒|[-−]\s*\d+:\d+|:[6-9]\d/.test(text)) return { message: INVALID }
  const times = timesIn(text)
  if (times.length > 2 || times.some(t => t > limit)) return { message: INVALID }
  if (times.length === 2) return preview(times)
  if (times.length === 1) return times[0] === limit ? { message: INVALID } : preview(around(times[0], limit))
  if (clip) return preview([clip.start, clip.end])
  const frameTimes = frames.map(f => f.time).filter(Number.isFinite).sort((a, b) => a - b)
  if (frameTimes.length) return preview(frameTimes.length === 1 ? around(frameTimes[0], limit) : [frameTimes[0], frameTimes.at(-1)])

  const ordinal = text.match(ORDINAL)?.[1]
  // "第一次" asks about the event. "第一个候选" explicitly selects a listed marker.
  const firstFollowUp = /^(?:请|帮我|麻烦|把|将|就用|用)*(?:第一次|第1次|首次)(?:的)?(?:那段|片段)?(?:做成|制成|生成|剪成|导出|截成|制作)(?:一个|个)?(?:gif|mp4|动图|视频|表情包)[。！!]?$/i
  const label = cueLabel(text) || (firstFollowUp.test(text.replace(/\s/g, '')) ? eventLabel : null)
  const observe = Boolean(label || /表情(?!包)|皱眉|哭/.test(text))
  if (label && (ordinal && number(ordinal) === 1 || /最早|首次/.test(text))) {
    // Never use a marker from follow-play or just a selection as the first
    // occurrence in the film. Revalidate the source before using its checkpoint.
    if (observation?.mode !== 'events' || !observation.whole || !observation.complete) {
      return { searchFirst: true, eventLabel: label, message: observation
        ? '还有未查时段。请补查后再预览，或手动指定起止时间。'
        : '先从片头核对最早的表情片段。你也可以直接指定起止时间。' }
    }
    if (observation.samples && observation.samples === observation.unknown) {
      return { message: '取样画面中无法判断表情。请先回看原片，或直接指定起止时间。' }
    }
    const found = cues.filter(c => c.label === label).map(c => [c.time, c.end])
    if (!found.length) return { message: '取样画面里未找到对应的稳定表情。请指定起止时间。' }
    if (observation.multiple) return { message: '画面中有多人，无法确认你指的是谁。请先回看再选段。', candidates: found }
    return preview(found[0])
  }
  // Reject a new visual target even when the user also uses a deictic word
  // ("把车开走的那段" must not silently resolve to an earlier smile).
  const residual = text.replace(ORDINAL, '').replace(/\s+|请|帮我|麻烦|给我|把|就|用|我要|我想|刚才|上面|上一[个段]|[这那]一?个?|它|片段|段|处|次|的|视频|候选|标记|有声|带声音|做成|制成|生成|做个|做一[个张]|导出|制作|剪成|剪出来|截取|截成|表情包|动图|gif|mp4|[，,。！!]/gi, '')
  const referring = /这段|这一段|那段|这一处|刚才|上面|把它|这个片段|上一个|这个|那个/.test(text)
  const options = label ? cueRanges(cues, text)
    : !observe && !residual && (ordinal || referring) ? candidates : []
  if (ordinal) {
    const index = number(ordinal) - 1
    if (options[index]) return preview(options[index])
    return { message: '当前视频没有对应的第' + ordinal + '个候选。请先标记片段，或指定开始和结束时间。', observe }
  }
  if (options.length === 1) return preview(options[0])
  if (options.length > 1) return { candidates: options, message: '找到多个时间标记。请回看后选一个片段预览。' }
  const bare = text.replace(/\s+|给我|帮忙|帮我|麻烦|请|我要|我想|来|一[个张段]|制作|做成|做个|做|生成|导出|剪辑|剪一段|截一段|截取|截个|带声音的?|有声|视频片段|视频|表情包|动图|GIF|MP4|[，,。！!]/gi, '')
  if (!bare && !observe && !referring) return { ...preview([0, Math.min(3, limit)]), blank: true }
  return {
    message: observe ? '还没有对应的表情标记。可以先播放原片定位，也可以直接指定时间范围。'
      : '还不能确定要剪的片段。请在时间轴上选一段，或指定开始和结束时间。',
    observe,
  }
}

/** [start, end] from the text (two times: between them; one: the few seconds around it), or null. */
export function rangeIn(text, duration = Infinity) {
  const t = timesIn(text).filter((x) => x <= duration + 1)
  if (t.length >= 2) return [Math.min(t[0], t[1]), Math.max(t[0], t[1])]
  if (t.length === 1) return [Math.max(0, t[0] - 1), Math.min(duration, t[0] + 2)]
  return null
}
