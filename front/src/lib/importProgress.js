import { mergeTranscriptEvent } from './transcriptStream.js'

export const speechRetryable = (item) => ['failed', 'unavailable'].includes(item?.status)

export const VIDEO_IMPORT_OVERVIEW = '请按时间顺序观看视频，分段记录重要发现，最后总结主要内容。'

export function videoImportOverview(sources = [], switches = {}) {
  if (switches?.autoOverview === false) return null
  const ready = sources.filter(({ id, appended }) => id && !appended)
  if (!ready.length || ready.some(({ kind }) => kind !== 'video')) return null
  // Short links retain their existing summary. Only opt uploaded files into
  // the backend's local, model-free long-video path (overview_updates.automatic).
  if (ready.some(({ platform, duration }) => platform === 'local'
    && (!Number.isFinite(duration) || duration < 3600))) return null
  return {
    question: VIDEO_IMPORT_OVERVIEW,
    options: {
      autoOverview: true,
      sourceIds: ready.map(({ id }) => id),
      web: false,
      papers: false,
      ...(typeof switches?.swarm === 'boolean' ? { swarm: switches.swarm } : {}),
    },
  }
}

/** What is said about a file on its way: 「92.0 / 205.3 MB · 约剩 3 分钟」. */
export function uploadDetail({ size, upload = 0, left, waiting }) {
  if (!size) return ''
  const mb = (bytes) => (bytes / (1 << 20)).toFixed(1)
  const time = waiting || left == null || upload >= 1 ? '' : left < 60 ? '不到 1 分钟' : `约剩 ${Math.round(left / 60)} 分钟`
  return [`${mb(size * upload)} / ${mb(size)} MB`, time].filter(Boolean).join(' · ')
}

export const hasSourceIssue = (source) => Boolean(source.error || source.retryError || source.missing
  || speechRetryable(source.transcript) || source.screentext?.status === 'failed')

export function retryLabel(source) {
  if (source.status === 'failed') {
    if (source.resend) return source.resend === 'go-on' ? '继续上传' : '重新上传'
    if (source.id) return '恢复解析'
    if (source.url && source.retryable !== false) return '重试链接'
    return ''
  }
  const labels = [
    source.missing > (source.reasons?.trial || 0) && '补抓缺失画面',
    speechRetryable(source.transcript) && '重试语音转写',
    source.screentext?.status === 'failed' && '重试画面文字',
  ].filter(Boolean)
  return labels.length > 1 ? '重试未完成内容' : labels[0] || ''
}

export function importProgressPatch(source, event) {
  switch (event.type) {
    case 'slots':
      return { total: source.total + event.slots.length, framesDone: false }
    case 'frame':
      return { ok: source.ok + 1 }
    case 'missing':
      return { missing: source.missing + 1 }
    case 'status':
      return { detail: event.message }
    case 'transcript':
      return { transcript: mergeTranscriptEvent(source.transcript, event, source.id) }
    case 'screentext':
      return { screentext: event }
    case 'done':
      return { ...event.coverage, detail: '', framesDone: true }
    default:
      return {}
  }
}
