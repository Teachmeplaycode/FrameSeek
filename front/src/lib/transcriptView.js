import { fmtClock } from './format.js'

const ASR_ENGINES = {
  'qwen-cloud': '千问云端', 'qwen-local': '本地千问', mlx: 'Whisper (MLX)',
  'faster-whisper': 'Faster Whisper', groq: 'Groq', paraformer: 'Paraformer',
}
const ASR_ERRORS = {
  timeout: '请求超时', network: '网络异常', auth: '鉴权失败', rate_limit: '请求受限', server: '服务异常',
  invalid_response: '响应无效', invalid_timestamp: '时间戳无效', empty: '未返回有效语句',
  unavailable: '引擎不可用', interrupted: '转写中断', forbidden: '音轨访问受限', read: '音轨读取失败',
}
const lookup = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : '未知'

export const engineName = (id) => lookup(ASR_ENGINES, id)
export const engineNames = (info) => Object.keys(info?.engines || {}).map(engineName).join('、')
export const asrReason = ({ error, http_status: http, blocked }) => [
  blocked && '本块未发送，前序请求受限', error && lookup(ASR_ERRORS, error),
  Number.isInteger(http) && http >= 100 && http < 600 && `HTTP ${http}`,
].filter(Boolean).join(' · ')

// On a hosted instance only the operator can change the server's ASR configuration.
export function asrMessage(transcript, hosted) {
  const message = transcript?.message || ''
  if (hosted && (transcript?.status === 'unavailable' ||
      (transcript?.status === 'failed' && /API Key|模型|密钥|本机|离线模式|设置/.test(message)))) {
    return '站点语音服务暂不可用，请稍后重试或联系站点管理员。'
  }
  return message
}

export function asrAdvice(info, hosted) {
  const failed = info?.chunks?.filter((row) => row.status === 'failed') || []
  const errors = failed.flatMap((row) => [row.error, ...(row.events || []).map((step) => step.error)])
  if (hosted && (errors.includes('auth') || errors.includes('unavailable'))) return '请联系站点管理员检查语音服务。'
  if (errors.includes('auth')) return '请先检查语音服务的 API Key 和模型权限，再重试。'
  if (errors.includes('rate_limit')) return '请等待语音服务解除限流后再试。'
  if (errors.includes('unavailable')) return '请检查设置中的语音引擎和本地模型。'
  if (errors.includes('network') || errors.includes('timeout')) return hosted ? '语音服务连接异常，请稍后再试。' : '请检查网络，连接恢复后再试。'
  return ''
}

// A transcript line as the panel shows it: the corrected text, its clock, and — when the tutorial
// glossary replaced a word (#168) — the original phrase and the from→to replacements, so a user can
// see exactly where a line was corrected. Segments without a time or text are skipped.
export function transcriptLines(transcript) {
  const segments = Array.isArray(transcript?.segments) ? transcript.segments : []
  return segments
    .filter((segment) => Number.isFinite(segment?.start) && segment.start >= 0
      && typeof segment.text === 'string' && segment.text.trim())
    .map((segment) => {
      const corrections = Array.isArray(segment.corrections)
        ? segment.corrections.filter((item) => item && typeof item.from === 'string' && typeof item.to === 'string')
        : []
      const original = typeof segment.original_text === 'string' && segment.original_text.trim() ? segment.original_text : ''
      return { start: segment.start, clock: fmtClock(segment.start), text: segment.text, original, corrections }
    })
}

// The replacements on one line, e.g. "boolean modifier → BooleanModifier"; empty when nothing changed.
export function correctionSummary(line) {
  if (!line?.corrections?.length) return ''
  return line.corrections.map((item) => `${item.from} → ${item.to}`).join('，')
}
